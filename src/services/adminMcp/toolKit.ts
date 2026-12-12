import type { AuthorizationAction } from '../authorization/types.js';
import type { ManagementCall, ManagementCallResult } from './dispatch.js';

type ArgType = 'string' | 'boolean' | 'number' | 'integer' | 'array' | 'object' | 'null';

/**
 * JSON Schema subset the admin tools use for their arguments. It is published
 * as is in tools/list, so it must stay plain JSON Schema that any client-side
 * validator accepts: a nullable value is a type union with 'null', never the
 * OpenAPI `nullable` keyword.
 */
export interface ArgSchema {
  /** Omitted only together with `oneOf`. */
  type?: ArgType | readonly ArgType[];
  description?: string;
  enum?: readonly (string | number | boolean)[];
  items?: ArgSchema;
  properties?: Record<string, ArgSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | ArgSchema;
  minLength?: number;
  oneOf?: readonly ArgSchema[];
}

export interface ObjectArgSchema extends ArgSchema {
  type: 'object';
  properties: Record<string, ArgSchema>;
}

export interface AdminToolContext {
  call: (call: ManagementCall) => Promise<ManagementCallResult>;
}

export interface AdminToolDefinition {
  name: string;
  description: string;
  inputSchema: ObjectArgSchema;
  /** Write tools are hidden and refused while the endpoint is read-only. */
  write: boolean;
  /**
   * The management action gating the tool in listings. Each management call
   * the tool makes is still gated by its REST route's own action.
   */
  action: AuthorizationAction;
  /** REST routes (`METHOD /path`) the tool dispatches to, checked against the route table in tests. */
  routes: readonly string[];
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  handler: (context: AdminToolContext, args: Record<string, any>) => Promise<unknown>;
}

/** A failure to report to the agent as a tool error, with a message safe to show. */
export class AdminToolError extends Error {}

const typeOf = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

const describeType = (type: ArgType): string =>
  type === 'null' ? 'null' : type === 'array' || type === 'object' ? `an ${type}` : `a ${type}`;

const matches = (schema: ArgSchema, value: unknown, path: string): string | undefined => {
  if (schema.oneOf) {
    return schema.oneOf.some((option) => matches(option, value, path) === undefined)
      ? undefined
      : `${path} has an unsupported value`;
  }
  if (!schema.type) return undefined;
  const actual = typeOf(value);
  const allowed: readonly ArgType[] = Array.isArray(schema.type) ? schema.type : [schema.type];
  const expected = allowed.find(
    (type) =>
      type === actual || (type === 'integer' && actual === 'number' && Number.isInteger(value)),
  );
  if (!expected) return `${path} must be ${allowed.map(describeType).join(' or ')}`;
  if (expected === 'null') return undefined;
  if (schema.enum && !schema.enum.includes(value as never)) {
    return `${path} must be one of: ${schema.enum.join(', ')}`;
  }
  if (expected === 'string' && schema.minLength && (value as string).length < schema.minLength) {
    return `${path} must not be empty`;
  }
  if (expected === 'array' && schema.items) {
    for (const [index, item] of (value as unknown[]).entries()) {
      const error = matches(schema.items, item, `${path}[${index}]`);
      if (error) return error;
    }
  }
  if (expected === 'object') {
    const record = value as Record<string, unknown>;
    for (const name of schema.required ?? []) {
      if (record[name] === undefined) return `${path}.${name} is required`;
    }
    for (const [name, entry] of Object.entries(record)) {
      if (entry === undefined) continue;
      const property = schema.properties?.[name];
      if (property) {
        const error = matches(property, entry, `${path}.${name}`);
        if (error) return error;
      } else if (
        schema.additionalProperties === false ||
        schema.additionalProperties === undefined
      ) {
        return `${path}.${name} is not a supported argument`;
      } else if (typeof schema.additionalProperties === 'object') {
        const error = matches(schema.additionalProperties, entry, `${path}.${name}`);
        if (error) return error;
      }
    }
  }
  return undefined;
};

/** Validate tool arguments; unknown arguments are refused, not ignored. */
export const validateArguments = (schema: ObjectArgSchema, args: unknown): Record<string, any> => {
  const value = args ?? {};
  const error = matches(schema, value, 'arguments');
  if (error) throw new AdminToolError(error);
  return value as Record<string, any>;
};

const messageOf = (result: ManagementCallResult): string => {
  const body = result.body;
  const message =
    body && typeof body === 'object'
      ? typeof body.message === 'string'
        ? body.message
        : typeof body.error === 'string'
          ? body.error
          : undefined
      : undefined;
  if (result.status === 403)
    return message && message !== 'Forbidden'
      ? message
      : 'Forbidden: the principal may not perform this action';
  if (result.status === 404) return message ?? 'Not found';
  return message ?? `Management call failed with status ${result.status}`;
};

/** The response data of a successful management call, or a tool error. */
export const expectOk = (result: ManagementCallResult): any => {
  if (result.status >= 400 || (result.body && result.body.success === false)) {
    throw new AdminToolError(messageOf(result));
  }
  return result.body && typeof result.body === 'object' && 'data' in result.body
    ? result.body.data
    : result.body;
};

export const segment = (value: string): string => encodeURIComponent(value);

export const objectSchema = (
  properties: Record<string, ArgSchema>,
  required: readonly string[] = [],
): ObjectArgSchema => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

export const CONFIRM_ARG: ArgSchema = {
  type: 'boolean',
  description:
    'Set to true to apply the change. Without it the tool only returns a preview of what would change.',
};

/** The preview returned instead of applying a change that needs `confirm: true`. */
export const preview = (summary: string, details: Record<string, unknown>) => ({
  applied: false,
  confirmationRequired: true,
  summary,
  ...details,
  next: 'Call the tool again with confirm: true to apply this change.',
});
