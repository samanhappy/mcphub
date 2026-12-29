// Shared by the dashboard preview and the server. Keep the routing matcher's length bounds.
const MAX_TEMPLATE_LENGTH = 512;
const MAX_URI_LENGTH = 4096;
const operators = '+#./;?&';
const varspec =
  /^((?:[A-Za-z0-9_]|%[\da-f]{2})+(?:\.(?:[A-Za-z0-9_]|%[\da-f]{2})+)*)(\*|:[1-9]\d{0,3})?$/i;
const reserved = ":/?#[]@!$&'()*+,;=";

export class TemplateInputError extends Error {
  constructor(
    readonly code: 'invalid' | 'missing' | 'value' | 'length',
    readonly variable?: string,
  ) {
    super(code);
  }
}

interface Variable {
  name: string;
  required: boolean;
  explode: boolean;
}

const encode = (value: string, allowReserved: boolean): string =>
  value.replace(/%[\da-f]{2}|./gisu, (char) => {
    if (allowReserved && (char.length === 3 || reserved.includes(char))) return char;
    return encodeURIComponent(char).replace(
      /[!'()*]/g,
      (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
    );
  });

// Count Unicode code points, keeping percent-encoded UTF-8 sequences together.
const prefix = (value: string, length: number) =>
  value
    .match(
      /%f[0-4](?:%[89ab][\da-f]){3}|%e[\da-f](?:%[89ab][\da-f]){2}|%[cd][\da-f]%[89ab][\da-f]|%[\da-f]{2}|./gisu,
    )
    ?.slice(0, length)
    .join('') ?? '';

const expandValue = (operator: string, name: string, modifier: string, input: string): string[] => {
  const escape = (value: string) => encode(value, operator === '+' || operator === '#');
  const named = operator === '?' || operator === '&' || operator === ';';
  const pair = (key: string, value: string) =>
    operator === ';' && !value ? key : key + '=' + value;

  // An exploded field accepts a JSON list or map in addition to a scalar.
  if (modifier === '*' && (input.startsWith('[') || input.startsWith('{'))) {
    const data = JSON.parse(input);
    const list = Array.isArray(data);
    return Object.entries(data).map(([key, value]) => {
      if (typeof value !== 'string') throw new TemplateInputError('value', name);
      if (!list) return pair(escape(key), escape(value));
      return named ? pair(name, escape(value)) : escape(value);
    });
  }
  const value = escape(modifier.startsWith(':') ? prefix(input, Number(modifier.slice(1))) : input);
  return [named ? pair(name, value) : value];
};

/** RFC 6570 expressions with form semantics: empty query fields are undefined. */
export function parseResourceTemplate(template: string) {
  if (
    !template ||
    template.length > MAX_TEMPLATE_LENGTH ||
    /[\s\p{Cc}\p{Cs}"<>\x60\\^|]|%(?![\da-f]{2})/iu.test(template)
  ) {
    throw new TemplateInputError('invalid');
  }
  const fields = new Map<string, Variable>();
  const parts = template.split(/(\{[^{}]*\})/).map((part, index) => {
    if (index % 2 === 0) {
      if (/[{}]/.test(part)) throw new TemplateInputError('invalid');
      return encode(part, true);
    }
    const operator = operators.includes(part[1]) ? part[1] : '';
    const required = operator !== '?' && operator !== '&';
    const specs = part
      .slice(1 + operator.length, -1)
      .split(',')
      .map((spec) => {
        const match = varspec.exec(spec);
        if (!match) throw new TemplateInputError('invalid');
        const [, name, modifier = ''] = match;
        const field = fields.get(name) ?? { name, required: false, explode: false };
        field.required ||= required;
        field.explode ||= modifier === '*';
        fields.set(name, field);
        return { name, modifier };
      });
    return { operator, specs };
  });

  function expand(values: unknown): string {
    if (
      !values ||
      typeof values !== 'object' ||
      Array.isArray(values) ||
      Object.keys(values).some((key) => !fields.has(key))
    )
      throw new TemplateInputError('invalid');
    let uri = '';
    for (const part of parts) {
      if (typeof part === 'string') {
        uri += part;
        continue;
      }
      const { operator, specs } = part;
      const items = specs.flatMap(({ name, modifier }) => {
        const input = Object.prototype.hasOwnProperty.call(values, name)
          ? (values as Record<string, unknown>)[name]
          : '';
        if (typeof input !== 'string' || /[\p{Cc}\p{Cs}]/u.test(input))
          throw new TemplateInputError('value', name);
        if (input.length > MAX_URI_LENGTH) throw new TemplateInputError('length');
        let expanded;
        try {
          expanded = input ? expandValue(operator, name, modifier, input) : [];
        } catch {
          throw new TemplateInputError('value', name);
        }
        if (!expanded.length && fields.get(name)?.required)
          throw new TemplateInputError('missing', name);
        return expanded;
      });
      if (items.length) {
        const separator =
          operator === '?'
            ? '&'
            : operator === '+' || operator === '#' || !operator
              ? ','
              : operator;
        uri += (operator === '+' ? '' : operator) + items.join(separator);
      }
      if (uri.length > MAX_URI_LENGTH) throw new TemplateInputError('length');
    }
    if (uri.length > MAX_URI_LENGTH) throw new TemplateInputError('length');
    if (!/^[a-z][a-z0-9+.-]*:/i.test(uri) || !URL.canParse(uri))
      throw new TemplateInputError('invalid');
    return uri;
  }
  return { variables: [...fields.values()], expand };
}
