import type { Request, Response } from 'express';
import { readFileSync } from 'node:fs';
import { getUserDao, getSystemConfigDao } from '../dao/index.js';
import { getBetterAuthRuntimeConfig } from '../services/betterAuthConfig.js';
import { isRegistrationUsernameReserved } from '../services/registrationService.js';
import { isDatabaseModeEnabled } from '../utils/systemConfigCache.js';
import { overleafOrigins } from '../services/overleafBoundary.js';
import { makeOverleafVerifier } from '../services/overleafAssertion.js';

let verifier: ReturnType<typeof makeOverleafVerifier> | undefined;
let queue: Promise<unknown> = Promise.resolve();

export const provisionOverleafIdentity = async (req: Request, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  // Deliberately disabled by default; database/replica support needs a shared
  // replay store and transaction design. Do not trust forwarded peer headers.
  const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!overleafOrigins() || isDatabaseModeEnabled() ||
      !process.env.OVERLEAF_PROVISION_PEER || peer !== process.env.OVERLEAF_PROVISION_PEER) {
    res.status(403).json({ success: false });
    return;
  }
  try {
    if (!verifier) {
      const key = readFileSync(process.env.OVERLEAF_PROVISION_KEY_FILE || '/run/secrets/overleaf-provision.key');
      if (key.length !== 32) throw new Error('Invalid assertion key');
      verifier = makeOverleafVerifier(key);
    }
    const assertion = verifier(req.body, req.header('x-overleaf-assertion'));
    if (!assertion) {
      res.status(403).json({ success: false });
      return;
    }
    const work = queue.then(async () => {
      const cfg = await getSystemConfigDao().get();
      if (cfg?.routing?.skipAuth || (await getBetterAuthRuntimeConfig(cfg)).disablePasswordLogin)
        return 403;
      const name = 'ol_' + assertion.id;
      const dao = getUserDao();
      if (await dao.findByUsername(name) || await isRegistrationUsernameReserved(name, true))
        return 409;
      const result = await dao.createWithHashedPassword(
        name, assertion.password, false, undefined, undefined, false,
      );
      return result?.username === name && !result.isAdmin && !result.allowStdioInstall ? 201 : 503;
    });
    queue = work.catch(() => undefined);
    const status = await work;
    res.status(status).json({ success: status === 201 });
  } catch {
    res.status(503).json({ success: false });
  }
};
