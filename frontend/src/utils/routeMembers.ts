import type { RouteValidationStatus } from '../types';

// A route key travels in the X-MCP-Route header, which browsers limit to Latin-1 and
// clients decode differently beyond ASCII. Mirrors the backend's normalizeRoute check.
export const isValidRouteKey = (key: string): boolean => /^[\x20-\x7e]+$/.test(key);

/** The member a dashboard test run uses until the user picks another one. */
export const getInitialRouteKey = (routeStatus?: RouteValidationStatus): string => {
  const callable = (routeStatus?.members ?? []).filter((member) => member.status === 'ok');
  const preferred =
    callable.find((member) => member.synonym === routeStatus?.defaultRoute) ??
    callable.find((member) => member.isPrimary) ??
    callable[0];
  return preferred?.synonym ?? '';
};
