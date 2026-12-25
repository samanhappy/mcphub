import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { VerifiedActor } from '../services/authorization/types.js';

type SessionRequest = Pick<Request, 'headers'> & {
  user?: { username?: string; id?: string };
  bearerKey?: { id?: string };
  verifiedActor?: VerifiedActor;
};

export const temporaryRestPrefix = 'rest-once-';

// Client session labels are meaningful only within an authenticated principal.
export const restToolSession = (req: SessionRequest, route: 'api' | 'openapi'): string => {
  const { user, bearerKey, verifiedActor: actor } = req;
  if (!user?.username && !bearerKey?.id && !actor?.id) return temporaryRestPrefix + randomUUID();
  const label = req.headers['x-session-id'];
  if (typeof label !== 'string' || !label) return temporaryRestPrefix + randomUUID();
  const identity = [
    route,
    user?.id,
    user?.username,
    bearerKey?.id,
    actor?.type,
    actor?.issuer,
    actor?.id,
    label,
  ];
  return 'rest-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
};
