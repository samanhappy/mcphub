import { runInNewContext } from 'node:vm';
import { describe, expect, it } from '@jest/globals';

import { ResilientJsonSchemaValidator } from '../jsonSchemaValidator.js';

describe('ResilientJsonSchemaValidator', () => {
  const validator = new ResilientJsonSchemaValidator();

  it('validates well-formed output schemas strictly', () => {
    const validate = validator.getValidator<{ count: number }>({
      type: 'object',
      properties: { count: { type: 'number' } },
      required: ['count'],
    });

    expect(validate({ count: 42 })).toEqual({
      valid: true,
      data: { count: 42 },
      errorMessage: undefined,
    });
    expect(validate({ count: 'not-a-number' }).valid).toBe(false);
    expect(validate({}).valid).toBe(false);
  });

  it('validates recursive $ref schemas when the $defs are in scope', () => {
    const validate = validator.getValidator<Record<string, unknown>>({
      type: 'object',
      properties: { screenInstance: { $ref: '#/$defs/ScreenInstance' } },
      $defs: {
        ScreenInstance: {
          type: 'object',
          properties: {
            variantScreenInstance: { $ref: '#/$defs/ScreenInstance' },
          },
        },
      },
    });

    expect(
      validate({ screenInstance: { variantScreenInstance: { variantScreenInstance: {} } } }).valid,
    ).toBe(true);
  });

  it('does not throw on an unresolvable $ref and falls back to passthrough', () => {
    // Mirrors the Stitch server schema that failed tool discovery (issue #1024).
    const validate = validator.getValidator<Record<string, unknown>>({
      type: 'object',
      properties: { screenInstance: { $ref: '#/$defs/ScreenInstance' } },
    });

    expect(validate({ anything: 'goes' })).toEqual({
      valid: true,
      data: { anything: 'goes' },
      errorMessage: undefined,
    });
    expect(validate(null)).toEqual({
      valid: true,
      data: null,
      errorMessage: undefined,
    });
  });

  it('keeps validating after a schema failed to compile', () => {
    const broken = validator.getValidator({
      type: 'object',
      properties: { screenInstance: { $ref: '#/$defs/Missing' } },
    });
    const healthy = validator.getValidator<{ ok: boolean }>({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
    });

    expect(broken({ x: 1 }).valid).toBe(true);
    expect(healthy({ ok: true }).valid).toBe(true);
    expect(healthy({ ok: 'nope' }).valid).toBe(false);
  });

  it('reuses cached validators for structurally identical schemas without growing AJV cache', () => {
    const fresh = new ResilientJsonSchemaValidator();
    const baseSchema = {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'date-time' },
        items: {
          type: 'array',
          items: { type: 'object', properties: { title: { type: 'string' } } },
        },
      },
      required: ['id'],
    };

    const first = fresh.getValidator(JSON.parse(JSON.stringify(baseSchema)));
    const ajvCache = (
      fresh as unknown as { delegate: { ajv: { _cache: Map<unknown, unknown> } } }
    ).delegate.ajv._cache;
    const sizeAfterFirst = ajvCache.size;

    for (let i = 0; i < 50; i++) {
      const next = fresh.getValidator(JSON.parse(JSON.stringify(baseSchema)));
      expect(next).toBe(first);
    }

    // Reordered keys in a structurally identical schema should also hit the cache.
    const reordered = fresh.getValidator({
      required: ['id'],
      properties: {
        items: {
          items: { properties: { title: { type: 'string' } }, type: 'object' },
          type: 'array',
        },
        id: { format: 'date-time', type: 'string' },
      },
      type: 'object',
    });
    expect(reordered).toBe(first);
    expect(ajvCache.size).toBe(sizeAfterFirst);
  });

  it('reuses validators for JSON parsed in another JavaScript realm', () => {
    const fresh = new ResilientJsonSchemaValidator();
    const parse = runInNewContext('JSON.parse') as typeof JSON.parse;
    const schema = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
    const validate = fresh.getValidator(schema);
    const foreign = parse(JSON.stringify(schema));
    expect(Object.getPrototypeOf(foreign)).not.toBe(Object.prototype);
    expect(fresh.getValidator(foreign)).toBe(validate);
    expect(validate({ id: 42 }).valid).toBe(false);
  });

  it('bounds cached schemas and evicts oldest entries from AJV cache when full', () => {
    const bounded = new ResilientJsonSchemaValidator(3);
    const first = bounded.getValidator({
      type: 'object',
      properties: { field0: { type: 'string' } },
      required: ['field0'],
    });
    const ajvCache = (
      bounded as unknown as { delegate: { ajv: { _cache: Map<unknown, unknown> } } }
    ).delegate.ajv._cache;
    const baseMetaCount = ajvCache.size - 1;

    for (let i = 1; i < 20; i++) {
      const validate = bounded.getValidator({
        type: 'object',
        properties: { [`field${i}`]: { type: 'number' } },
        required: [`field${i}`],
      });
      expect(validate({ [`field${i}`]: i }).valid).toBe(true);
      expect(validate({ [`field${i}`]: 'wrong' }).valid).toBe(false);
    }

    expect(first({ field0: 'ok' }).valid).toBe(true);
    expect(ajvCache.size).toBeLessThanOrEqual(baseMetaCount + 3);
  });

  it('preserves $id registrations in AJV when evicted so cross-schema $ref stays strict', () => {
    const bounded = new ResilientJsonSchemaValidator(2);
    bounded.getValidator({
      $id: 'https://ex.com/root',
      type: 'object',
      properties: { a: { type: 'string' } },
      required: ['a'],
    });
    // Evict the $id schema from the LRU cache with two distinct plain schemas.
    bounded.getValidator({ type: 'object', properties: { b: { type: 'number' } } });
    bounded.getValidator({ type: 'object', properties: { c: { type: 'boolean' } } });

    const byRef = bounded.getValidator<{ a: string }>({ $ref: 'https://ex.com/root' });
    expect(byRef({ a: 'ok' }).valid).toBe(true);
    expect(byRef({ a: 1 }).valid).toBe(false);
  });

  it('skips caching for schemas containing non-plain objects instead of collapsing them to {}', () => {
    const fresh = new ResilientJsonSchemaValidator();
    const a = fresh.getValidator({
      type: 'object',
      properties: { when: new Date('2020-01-01') as unknown as Record<string, unknown> },
    });
    const b = fresh.getValidator({
      type: 'object',
      properties: { when: new Date('2021-06-06') as unknown as Record<string, unknown> },
    });
    expect(a).not.toBe(b);
  });
});
