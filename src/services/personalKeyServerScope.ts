import { getServerDao } from '../dao/index.js';
import { ServerDaoImpl, type ServerConfigWithName } from '../dao/ServerDao.js';
import type { IUser } from '../types/index.js';
import { isLegacyServerId } from '../utils/serverIdentity.js';
import { getDataService } from './services.js';

export const listVisiblePersonalKeyServers = async (
  user: IUser | null,
): Promise<(ServerConfigWithName & { id: string })[]> => {
  if (!user || user.disabled) return [];
  const servers = await getServerDao().findAll();
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of servers) {
    if (!id) continue;
    if (ids.has(id)) duplicates.add(id);
    ids.add(id);
  }
  const visible: ServerConfigWithName[] = getDataService().filterData(servers, user);
  return visible.filter(
    (server): server is ServerConfigWithName & { id: string } =>
      Boolean(server.id && !duplicates.has(server.id)),
  );
};

export const pinPersonalKeyServerId = async (
  server: { id: string; name: string },
): Promise<string | undefined> => {
  const dao = getServerDao();
  if (!(dao instanceof ServerDaoImpl) || !isLegacyServerId(server.id, server.name)) {
    return server.id;
  }
  return dao.pinLegacyId(server.name, server.id);
};
