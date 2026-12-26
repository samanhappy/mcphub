// Generated plugins have no pre-registered client or registration credentials.
export function usesMarketplaceOAuth(
  header: string,
  oauth: {
    enabled?: boolean;
    dynamicRegistration?: { enabled?: boolean; requiresAuthentication?: boolean };
  },
) {
  const registration = oauth.dynamicRegistration;
  return (
    header.trim().toLowerCase() === 'authorization' &&
    oauth.enabled === true &&
    registration?.enabled === true &&
    !registration.requiresAuthentication
  );
}

export function marketplaceBase(raw?: string) {
  if (!raw || /[?#$]/.test(raw)) return;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    /^(?:127\.|169\.254\.|localhost\.?$|\[::1\]$|\[fe[89ab]|metadata\.google\.internal\.?$)/i.test(
      url.hostname,
    )
  )
    return;
  return url.href.replace(/\/+$/, '');
}

type MarketplaceGroup = { name: string; pluginName?: string };

export function validPluginName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 48 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value)
  );
}

export function marketplacePluginName(group: MarketplaceGroup) {
  const name =
    group.pluginName ??
    group.name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-/, '')
      .slice(0, 48)
      .replace(/-$/, '');
  return validPluginName(name) ? name : '';
}

export function conflictingPluginNames(groups: readonly MarketplaceGroup[]) {
  const seen = new Set<string>();
  const conflicts = new Set<string>();
  for (const group of groups) {
    const name = marketplacePluginName(group);
    if (seen.has(name)) conflicts.add(name);
    seen.add(name);
  }
  return conflicts;
}
