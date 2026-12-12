import type { Request } from 'express';
import type { BearerKey } from '../types/index.js';
import { mapAuthViaToAuthMethod } from '../services/authorization/subjectResolver.js';
import type { VerifiedActor } from '../services/authorization/types.js';
import { RequestContextService } from '../services/requestContextService.js';

/** Use middleware-verified identity, never dashboard body/header identity claims. */
export const withDashboardContentContext = <T>(
  req: Request,
  callback: () => Promise<T>,
): Promise<T> => {
  const { bearerKey, user, authVia, verifiedActor } = req as Request & {
    bearerKey?: BearerKey;
    user?: { username?: string };
    authVia?: string;
    verifiedActor?: VerifiedActor;
  };
  const context = RequestContextService.getInstance();
  return context.runWithRequestContext(req, async () => {
    if (bearerKey) {
      context.setBearerKeyContext(bearerKey.id, bearerKey.name);
      context.setKeyKindContext(bearerKey.kind ?? 'system');
    }
    context.setUsernameContext(user?.username);
    context.setAuthMethod(mapAuthViaToAuthMethod(authVia, bearerKey));
    context.setVerifiedActor(verifiedActor);
    context.setRouteKind('dashboard_api');
    return callback();
  });
};
