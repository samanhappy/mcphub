import type { Tool } from '../types/index.js';
import { getCredentialBindingDao, getServerDao, getUserDao } from '../dao/DaoFactory.js';
import { runOutsideDatabaseTransaction } from '../db/transactionContext.js';
import { hasPersonalAuthentication } from '../utils/credentialTemplate.js';
import { logger } from '../utils/logger.js';
import { summarizeErrorForLogging } from '../utils/serialization.js';
import { getSmartRoutingConfig } from '../utils/smartRouting.js';
import { getServerToolsForPrincipal, syncCredentialServerToolEmbeddings } from './mcpService.js';
import { RequestContextService } from './requestContextService.js';

export interface BoundUserTools {
  /** Users holding a binding, the server owner first. */
  usernames: string[];
  /** Union of the tools those users can see. */
  tools: Tool[];
  /** Users whose tools were read. */
  principals: string[];
  errors: string[];
  /** Whether `tools` covers every bound user, so other tools may be pruned. */
  complete: boolean;
}

/**
 * Usernames holding a personal credential binding for a server, ordered with
 * the server owner first so indexing favours the account that defines it.
 */
const listBindingUsernames = async (serverName: string, owner?: string): Promise<string[]> => {
  try {
    const usernames = await getCredentialBindingDao().listUsernames(serverName);
    const unique = [
      ...new Set(usernames.filter((name) => typeof name === 'string' && name.trim().length > 0)),
    ];
    unique.sort((a, b) => {
      if (a === owner) return -1;
      if (b === owner) return 1;
      return a.localeCompare(b);
    });
    return unique;
  } catch (error) {
    logger.warn(`Failed to list credential bindings for server "${serverName}":`, error);
    return [];
  }
};

/**
 * Collect the union of tools that the users bound to a personal-credential
 * server can see. Users are resolved sequentially because each one may spawn
 * its own upstream connection; an index pass should not fan out across all of
 * them.
 */
export const collectBoundUserTools = async (
  serverName: string,
  owner?: string,
): Promise<BoundUserTools> => {
  const usernames = await listBindingUsernames(serverName, owner);
  const merged = new Map<string, Tool>();
  const principals: string[] = [];
  const errors: string[] = [];

  for (const username of usernames) {
    try {
      const user = await getUserDao().findByUsername(username);
      if (!user) {
        errors.push(`${username}: user not found`);
        continue;
      }
      // Headers of the request behind this pass must not be passed through to an
      // upstream connection made as another user.
      const tools = await RequestContextService.getInstance().runWithoutRequestContext(() =>
        getServerToolsForPrincipal(serverName, {
          username,
          isAdmin: Boolean(user.isAdmin),
          credentialEligible: true,
        }),
      );
      for (const tool of tools) {
        if (tool?.name && !merged.has(tool.name)) {
          merged.set(tool.name, tool);
        }
      }
      principals.push(username);
    } catch (error: any) {
      errors.push(`${username}: ${error?.message ? String(error.message) : 'unknown error'}`);
    }
  }

  // Someone may have bound credentials, and indexed their own tools, meanwhile.
  const known = new Set(usernames);
  const current = await listBindingUsernames(serverName, owner);
  const complete =
    errors.length === 0 && current.length > 0 && current.every((username) => known.has(username));

  return { usernames, tools: [...merged.values()], principals, errors, complete };
};

const resyncOnce = async (superseded: () => boolean): Promise<void> => {
  if (!(await getSmartRoutingConfig()).enabled) return;
  for (const server of await getServerDao().findAll()) {
    if (superseded()) return;
    if (server.enabled === false || !hasPersonalAuthentication(server)) continue;
    try {
      const { tools, errors, complete } = await collectBoundUserTools(server.name, server.owner);
      if (errors.length > 0) {
        logger.warn('Could not read the tools of every user of a personal-credential server', {
          serverName: server.name,
          failedUsers: errors.length,
        });
      }
      if (tools.length === 0) continue;
      // Without every user's tools, only add and refresh rows: the missing ones may
      // belong to a user who could not be reached.
      await syncCredentialServerToolEmbeddings(
        server.name,
        tools,
        complete ? undefined : { partial: true },
      );
    } catch (error) {
      logger.warn('[EMBED_SYNC_ERROR] Failed to resync a personal-credential server', {
        serverName: server.name,
        error: summarizeErrorForLogging(error),
      });
    }
  }
};

let running: Promise<void> | undefined;
let requestedAgain = false;

/**
 * Re-embed every personal-credential server after a full resync, which cannot
 * see their tools. Must not be awaited from an embedding sync job: the writes
 * are queued behind it.
 *
 * One pass runs at a time. A request made meanwhile restarts it, because the
 * configuration change behind that request drops the writes still queued.
 */
export const resyncCredentialServers = (): Promise<void> => {
  if (running) {
    requestedAgain = true;
    return running;
  }
  running = runOutsideDatabaseTransaction(async () => {
    try {
      do {
        requestedAgain = false;
        await resyncOnce(() => requestedAgain);
      } while (requestedAgain);
    } finally {
      running = undefined;
    }
  });
  return running;
};
