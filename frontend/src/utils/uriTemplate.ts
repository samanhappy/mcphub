export interface UriTemplateVariable {
  name: string;
  operator: '' | '+' | '#' | '.' | '/' | ';' | '?' | '&';
  explode: boolean;
}

const EXPRESSION_RE = /\{([+#./;?&]?)([^}]+)\}/g;

const encodeUnreserved = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const encodeReserved = (value: string): string =>
  encodeURI(value).replace(/%5B/g, '[').replace(/%5D/g, ']');

export function extractTemplateVariables(template: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const match of template.matchAll(EXPRESSION_RE)) {
    const varspec = match[2];
    for (const part of varspec.split(',')) {
      const cleaned = part.trim().replace(/\*$/, '').split(':')[0];
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        result.push(cleaned);
      }
    }
  }
  return result;
}

export function expandUriTemplate(
  template: string,
  values: Record<string, string | undefined>,
): string {
  return template.replace(EXPRESSION_RE, (_full, op: string, varspec: string) => {
    const isReserved = op === '+' || op === '#';
    const isNamed = op === ';' || op === '?' || op === '&';
    const encoder = isReserved ? encodeReserved : encodeUnreserved;
    const prefix = op === '+' ? '' : op;
    const sep =
      op === '.' ? '.' : op === '/' ? '/' : op === ';' ? ';' : op === '?' || op === '&' ? '&' : ',';

    const expandedParts: string[] = [];
    for (const rawPart of varspec.split(',')) {
      const part = rawPart.trim();
      const [nameWithLimit] = part.replace(/\*$/, '').split(':');
      const name = nameWithLimit.trim();
      const maxLenMatch = part.match(/:(\d+)$/);
      const maxLen = maxLenMatch ? Number(maxLenMatch[1]) : undefined;

      const rawValue = values[name];
      if (rawValue === undefined || rawValue === '') {
        continue;
      }

      const trimmed = maxLen !== undefined ? rawValue.slice(0, maxLen) : rawValue;
      const encoded = encoder(trimmed);

      if (isNamed) {
        if (op === ';' && encoded === '') {
          expandedParts.push(name);
        } else {
          expandedParts.push(`${name}=${encoded}`);
        }
      } else {
        expandedParts.push(encoded);
      }
    }

    if (expandedParts.length === 0) {
      return '';
    }
    return `${prefix}${expandedParts.join(sep)}`;
  });
}
