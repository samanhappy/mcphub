import { getGroupDao, getServerDao, getSystemConfigDao } from '../dao/index.js';
import type { IGroup, SystemConfig } from '../types/index.js';

export const isGroupRouteId = (value: string): boolean =>
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);

// Authorization and dispatch must resolve the same group, including legacy name collisions.
export const findRouteGroup = async (value: string): Promise<IGroup | null> => {
  const dao = getGroupDao();
  return (isGroupRouteId(value) ? await dao.findById(value) : null) ?? dao.findByName(value);
};

// Apply URL policy only to incoming routes. Stored group grants and exclusions
// must still resolve by name regardless of the current routing configuration.
export const isGroupRouteEnabled = async (
  group: IGroup,
  key: string,
  routing?: SystemConfig['routing'],
): Promise<boolean> => {
  if (group.id === key) return true;
  const settings = routing ?? (await getSystemConfigDao().get())?.routing;
  if (settings?.enableGroupNameRoute === false) return false;
  return (
    settings?.groupServerNameConflict === 'prefer-group' || !(await getServerDao().findById(key))
  );
};
