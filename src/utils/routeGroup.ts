import { getGroupDao } from '../dao/index.js';
import type { IGroup } from '../types/index.js';

export const isGroupRouteId = (value: string): boolean =>
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);

// Authorization and dispatch must resolve the same group, including legacy name collisions.
export const findRouteGroup = async (value: string): Promise<IGroup | null> => {
  const dao = getGroupDao();
  return (isGroupRouteId(value) ? await dao.findById(value) : null) ?? dao.findByName(value);
};
