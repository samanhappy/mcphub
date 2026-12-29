import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import {
  collectDefinitions,
  fromOpenApiSchema,
  toOpenApiSchema,
} from '../../src/utils/openApiSchema.js';

// Ajv implements the OpenAPI 3.0 `nullable` keyword, so it shows what a converted schema accepts
const accepts = (schema: unknown, value: unknown): boolean =>
  new Ajv({ strict: false }).compile(schema as object)(value) as boolean;

describe('OpenAPI input schema conversion', () => {
  it.each([
    { type: 'string', nullable: true },
    { type: 'integer', nullable: false },
    { type: 'string', nullable: true, enum: ['a'] },
    { type: 'string', nullable: true, enum: ['a', null] },
    { allOf: [{ type: 'string', nullable: true }, { enum: ['a'] }] },
    { anyOf: [{ type: 'string', nullable: true }, { type: 'integer' }] },
    { oneOf: [{ type: 'string', nullable: true }, { type: 'integer' }] },
    { not: { type: 'string', nullable: true } },
    { type: 'array', nullable: true, items: { type: 'string', nullable: true } },
    {
      type: 'object',
      properties: { value: { type: 'integer', nullable: true } },
      required: ['value'],
      additionalProperties: false,
    },
    { type: 'object', additionalProperties: { type: 'string', nullable: true } },
  ])('preserves allowed values for %j', (schema) => {
    const converted = fromOpenApiSchema(schema);
    expect(JSON.stringify(converted)).not.toContain('"nullable"');
    for (const value of [
      'a',
      'b',
      1,
      1.5,
      null,
      true,
      [],
      [null],
      ['a'],
      [1],
      {},
      { value: null },
      { value: 'a' },
    ]) {
      expect(accepts(converted, value)).toBe(accepts(schema, value));
    }
  });

  it('does not infer a type or rewrite schema-shaped data and property names', () => {
    const data = { type: 'string', nullable: true };
    expect(fromOpenApiSchema({ nullable: true, enum: ['a'] })).toEqual({ enum: ['a'] });
    expect(
      fromOpenApiSchema({
        type: 'object',
        properties: { nullable: data },
        example: data,
        default: data,
        enum: [data],
      }),
    ).toEqual({
      type: 'object',
      properties: { nullable: { type: ['string', 'null'] } },
      example: data,
      default: data,
      enum: [data],
    });
    expect(fromOpenApiSchema({ type: ['string', 'null'] })).toEqual({ type: ['string', 'null'] });
  });

  it('turns boolean exclusive bounds into the JSON Schema number form', () => {
    const converted = fromOpenApiSchema({
      type: 'object',
      properties: {
        amount: { type: 'number', minimum: 0, exclusiveMinimum: true },
        ratio: { type: 'number', maximum: 1, exclusiveMaximum: true },
        limit: { type: 'integer', minimum: 1, exclusiveMinimum: false },
      },
    });

    expect(converted.properties).toEqual({
      amount: { type: 'number', exclusiveMinimum: 0 },
      ratio: { type: 'number', exclusiveMaximum: 1 },
      limit: { type: 'integer', minimum: 1 },
    });
    expect(accepts(converted, { amount: 0.5, ratio: 0.5, limit: 1 })).toBe(true);
    expect(accepts(converted, { amount: 0 })).toBe(false);
    expect(accepts(converted, { ratio: 1 })).toBe(false);
    expect(fromOpenApiSchema({ type: 'number', exclusiveMinimum: 0 })).toEqual({
      type: 'number',
      exclusiveMinimum: 0,
    });
  });
});

describe('OpenAPI schema conversion', () => {
  describe('accepts the same values as the JSON Schema it replaces', () => {
    it.each([
      ['a single type', { type: ['string', 'null'] }, ['a', null, 1, true]],
      ['several types', { type: ['string', 'integer', 'null'] }, ['a', 1, null, true, 1.5, {}]],
      ['several types without null', { type: ['string', 'integer'] }, ['a', 1, null, true]],
      [
        'an anyOf member with an enum',
        { anyOf: [{ type: 'string', enum: ['a'] }, { type: 'null' }] },
        ['a', null, 'b', 1],
      ],
      [
        'an anyOf member with a const',
        { anyOf: [{ const: 'a' }, { type: 'null' }] },
        ['a', null, 'b', 1],
      ],
      [
        'an anyOf with several members',
        { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] },
        ['a', 1, null, true],
      ],
      [
        'a oneOf with several members',
        { oneOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] },
        ['a', 1, null, true],
      ],
      [
        'a type list with an enum that excludes null',
        { type: ['string', 'null'], enum: ['a', 'b'] },
        ['a', 'b', null, 'c'],
      ],
      [
        'a type list with an enum that includes null',
        { type: ['string', 'null'], enum: ['a', null] },
        ['a', null, 'b'],
      ],
      ['a const', { const: 'a' }, ['a', null, 'b']],
      [
        'nullable properties',
        {
          type: 'object',
          properties: {
            x: { type: ['string', 'integer', 'null'] },
            y: { anyOf: [{ type: 'boolean' }, { type: 'null' }] },
          },
        },
        [{ x: null, y: null }, { x: 'a', y: true }, { x: true }, { y: 'no' }, {}],
      ],
      [
        'nullable array items',
        { type: 'array', items: { type: ['integer', 'null'] } },
        [[1, null, 2], ['a'], []],
      ],
      ['only null', { type: 'null' }, [null, 'a', 0]],
      ['a type list with only null', { type: ['null'] }, [null, 'a', 0]],
      ['an anyOf with only null', { not: { anyOf: [{ type: 'null' }] } }, [null, 'a', 0]],
      [
        'null next to a combined schema',
        { anyOf: [{ allOf: [{ type: 'string' }, { minLength: 2 }] }, { type: 'null' }] },
        ['ab', 'a', null, 1],
      ],
      [
        'null next to several combined schemas',
        {
          oneOf: [
            { anyOf: [{ type: 'string' }, { type: 'boolean' }] },
            { not: { type: ['string', 'boolean', 'null'] } },
            { type: 'null' },
          ],
        },
        ['a', true, null, 1],
      ],
      ['a const with an enum', { const: 'a', enum: ['a', 'b'] }, ['a', 'b', null]],
    ])('%s', (_name, original, probes) => {
      const converted = toOpenApiSchema(original);

      for (const value of probes) {
        expect({ value, accepted: accepts(converted, value) }).toEqual({
          value,
          accepted: accepts(original, value),
        });
      }
    });

    it('still accepts null where the original did', () => {
      for (const original of [
        { type: ['string', 'integer', 'null'] },
        { anyOf: [{ type: 'string', enum: ['a'] }, { type: 'null' }] },
        { anyOf: [{ const: 'a' }, { type: 'null' }] },
      ]) {
        expect(accepts(toOpenApiSchema(original), null)).toBe(true);
      }
    });

    it('does not make a non-nullable enum accept null', () => {
      const converted = toOpenApiSchema({ type: 'string', enum: ['a'] });

      expect(accepts(converted, 'a')).toBe(true);
      expect(accepts(converted, null)).toBe(false);
    });
  });

  describe('keywords that OpenAPI 3.0 does not have', () => {
    it.each([
      ['an exclusive minimum', { type: 'number', exclusiveMinimum: 0 }, [0, 0.1, -1]],
      ['an exclusive maximum', { type: 'number', exclusiveMaximum: 5 }, [5, 4.9, 6]],
      ['a lower inclusive minimum', { minimum: 1, exclusiveMinimum: 2 }, [1, 2, 3]],
      ['a higher inclusive minimum', { minimum: 3, exclusiveMinimum: 2 }, [2, 3]],
      ['a lower inclusive maximum', { maximum: 3, exclusiveMaximum: 4 }, [3, 3.5, 4]],
      [
        'a tuple in prefixItems without further items',
        { type: 'array', prefixItems: [{ type: 'number' }], items: false },
        [[1], ['a'], [1, 2], []],
      ],
      [
        'a tuple in items with further items',
        { type: 'array', items: [{ type: 'number' }], additionalItems: { type: 'number' } },
        [[1], [1, 2], ['a'], [1, 'a']],
      ],
      ['boolean schemas', { properties: { a: true, b: false } }, [{ a: 1 }, { b: 1 }, {}]],
      ['an empty required list', { type: 'object', required: [] }, [{}, 1]],
    ])('converts %s', (_name, original, probes) => {
      // Ajv only knows numeric exclusive bounds, so convert the result back
      const converted = fromOpenApiSchema(toOpenApiSchema(original));
      const DraftAjv = 'prefixItems' in original ? Ajv2020 : Ajv;
      const acceptsOriginal = new DraftAjv({ strict: false }).compile(original);

      for (const value of probes) {
        expect({ value, accepted: accepts(converted, value) }).toEqual({
          value,
          accepted: acceptsOriginal(value),
        });
      }
    });

    it('allows any of the schemas for each item of a tuple', () => {
      const pair = { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] };

      expect(toOpenApiSchema({ ...pair, maxItems: 2 })).toEqual({
        type: 'array',
        items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        maxItems: 2,
      });
      expect(accepts(toOpenApiSchema(pair), ['a', 1, true])).toBe(true);
    });

    it('does not reject values when a schema in oneOf or not is loosened', () => {
      const oneOf = [
        { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] },
        { type: 'array', prefixItems: [{ type: 'number' }, { type: 'string' }] },
      ];
      const converted = toOpenApiSchema({ oneOf });
      expect(converted.oneOf).toBeUndefined();
      expect(accepts(converted, ['a', 1])).toBe(true);
      expect(accepts(converted, 'a')).toBe(false);

      const both = toOpenApiSchema({ oneOf, anyOf: [{ minItems: 1 }] });
      expect(accepts(both, ['a', 1])).toBe(true);
      expect(accepts(both, [])).toBe(false);
      expect(accepts(both, 'a')).toBe(false);

      expect(toOpenApiSchema({ type: 'array', not: { contains: { type: 'null' } } })).toEqual({
        type: 'array',
        items: {},
      });
      // The oneOf inside is loosened, so the not has to go as well
      expect(toOpenApiSchema({ not: { properties: { a: { oneOf } } } })).toEqual({});
    });

    it('keeps oneOf and not when their schemas are converted exactly', () => {
      const schema = {
        oneOf: [{ type: 'string' }, { type: 'number', exclusiveMinimum: 0 }],
        not: { const: 'a' },
        properties: { a: { propertyNames: { maxLength: 1 } } },
      };

      expect(toOpenApiSchema(schema)).toEqual({
        oneOf: [{ type: 'string' }, { type: 'number', minimum: 0, exclusiveMinimum: true }],
        not: { enum: ['a'] },
        properties: { a: {} },
      });
    });

    it('adds the items that OpenAPI 3.0 requires for arrays', () => {
      expect(toOpenApiSchema({ type: ['array', 'null'] })).toEqual({
        type: 'array',
        nullable: true,
        items: {},
      });
      expect(toOpenApiSchema({ type: ['string', 'array'] })).toEqual({
        anyOf: [{ type: 'string' }, { type: 'array', items: {} }],
      });
      expect(toOpenApiSchema({ type: 'array', prefixItems: [], items: false })).toEqual({
        type: 'array',
        items: {},
        maxItems: 0,
      });
    });

    it('leaves out other keywords and keeps the first example', () => {
      expect(
        toOpenApiSchema({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          propertyNames: { pattern: '^[A-Z]+$' },
          patternProperties: { '^X': { type: 'string' } },
          additionalProperties: false,
          examples: [{ A: 1 }, { B: 2 }],
          'x-order': 1,
        }),
      ).toEqual({ type: 'object', example: { A: 1 }, 'x-order': 1 });
    });
  });

  describe('local definitions', () => {
    it('collects definitions from $defs and definitions', () => {
      expect(
        collectDefinitions({
          $defs: { A: { type: 'string' } },
          definitions: { B: { type: 'number' } },
        }),
      ).toEqual({ '#/$defs/A': { type: 'string' }, '#/definitions/B': { type: 'number' } });
    });

    it('collects schemas that are referenced where they were first used', () => {
      const root = {
        properties: {
          from: { type: 'object', properties: { 'a/b': { type: 'string' } } },
          to: { $ref: '#/properties/from' },
          name: { $ref: '#/properties/from/properties/a~1b' },
          missing: { $ref: '#/properties/other' },
        },
      };

      expect(toOpenApiSchema(root, collectDefinitions(root)).properties).toEqual({
        ...root.properties,
        to: root.properties.from,
        name: { type: 'string' },
      });
    });

    it.each([
      [true, {}, true],
      [false, { not: {} }, false],
    ])('resolves a reference to a property whose schema is %s', (target, expected, accepted) => {
      const root = {
        type: 'object',
        properties: { a: target, b: { $ref: '#/properties/a' } },
      };
      const converted = toOpenApiSchema(root, collectDefinitions(root));

      expect(converted.properties).toEqual({ a: expected, b: expected });
      expect(accepts(root, { b: 1 })).toBe(accepted);
      expect(accepts(converted, { b: 1 })).toBe(accepted);
    });

    it('resolves a reference to the root schema, but not to an anchor', () => {
      const root = {
        type: 'object',
        properties: { self: { $ref: '#' }, node: { $ref: '#node' } },
        $defs: { Node: { $anchor: 'node', type: 'string' } },
      };

      expect(Object.keys(collectDefinitions(root))).toEqual(['#/$defs/Node', '#']);
      expect(toOpenApiSchema(root, collectDefinitions(root)).properties).toEqual({
        self: { type: 'object', properties: { self: {}, node: { $ref: '#node' } } },
        node: { $ref: '#node' },
      });
    });

    it.each([
      [{ exclusiveMinimum: 0 }, { minimum: 5 }, { minimum: 5 }],
      [{ minimum: 5 }, { exclusiveMinimum: 0 }, { minimum: 5 }],
      [{ minimum: 5 }, { exclusiveMinimum: 5 }, { minimum: 5, exclusiveMinimum: true }],
      [{ exclusiveMinimum: 5 }, { minimum: 5 }, { minimum: 5, exclusiveMinimum: true }],
      [{ exclusiveMaximum: 9 }, { maximum: 5 }, { maximum: 5 }],
      [{ maximum: 9 }, { exclusiveMaximum: 5 }, { maximum: 5, exclusiveMaximum: true }],
      [{ exclusiveMinimum: 0 }, { maximum: 5 }, { minimum: 0, exclusiveMinimum: true, maximum: 5 }],
    ])('combines the bounds of a definition %j with %j', (target, own, expected) => {
      const definitions = { '#/$defs/Limit': { type: 'number', ...target } };
      const converted = { type: 'number', ...expected };

      expect(toOpenApiSchema({ $ref: '#/$defs/Limit', ...own }, definitions)).toEqual(converted);
      expect(
        toOpenApiSchema({ ...own, anyOf: [definitions['#/$defs/Limit'], { type: 'null' }] }),
      ).toEqual({ ...converted, nullable: true });
    });

    it('accepts a value that matches one of two recursive schemas in oneOf', () => {
      const root = {
        $defs: {
          Tree: { oneOf: [{ type: 'string' }, { type: 'array', items: { $ref: '#/$defs/Tree' } }] },
        },
      };
      const converted = toOpenApiSchema({ $ref: '#/$defs/Tree' }, collectDefinitions(root));

      expect(accepts(converted, ['a', ['b']])).toBe(true);
      expect(accepts(converted, 1)).toBe(false);
    });

    it('keeps a reference it cannot resolve', () => {
      expect(toOpenApiSchema({ $ref: '#/$defs/Missing' })).toEqual({ $ref: '#/$defs/Missing' });
    });

    it('keeps a reference outside the tool schema', () => {
      expect(toOpenApiSchema({ $ref: 'https://example.com/schema.json' })).toEqual({
        $ref: 'https://example.com/schema.json',
      });
    });

    it('accepts the same values after inlining a nullable definition', () => {
      const definitions = collectDefinitions({
        $defs: { Limit: { type: ['integer', 'null'], minimum: 1 } },
      });
      const converted = toOpenApiSchema({ $ref: '#/$defs/Limit' }, definitions);

      expect(accepts(converted, 5)).toBe(true);
      expect(accepts(converted, null)).toBe(true);
      expect(accepts(converted, 0)).toBe(false);
      expect(accepts(converted, 'x')).toBe(false);
    });
  });
});
