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
