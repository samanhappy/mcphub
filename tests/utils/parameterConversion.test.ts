import { convertParametersToTypes } from '../../src/utils/parameterConversion.js';

describe('Parameter Conversion Utilities', () => {
  describe('convertParametersToTypes', () => {
    it('should convert string to number when schema type is number', () => {
      const params = { count: '42' };
      const schema = {
        type: 'object',
        properties: {
          count: { type: 'number' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.count).toBe(42);
      expect(typeof result.count).toBe('number');
    });

    it('should convert string to integer when schema type is integer', () => {
      const params = { age: '25' };
      const schema = {
        type: 'object',
        properties: {
          age: { type: 'integer' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.age).toBe(25);
      expect(typeof result.age).toBe('number');
      expect(Number.isInteger(result.age)).toBe(true);
    });

    it('should convert string to boolean when schema type is boolean', () => {
      const params = { enabled: 'true', disabled: 'false', flag: '1' };
      const schema = {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          disabled: { type: 'boolean' },
          flag: { type: 'boolean' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.enabled).toBe(true);
      expect(result.disabled).toBe(false);
      expect(result.flag).toBe(true);
    });

    it('should convert boolean strings regardless of case and surrounding spaces', () => {
      const schema = { properties: { flag: { type: 'boolean' } } };
      const convert = (flag: string) => convertParametersToTypes({ flag }, schema).flag;

      expect(['TRUE', ' true ', 'True', ' 1'].map(convert)).toEqual([true, true, true, true]);
      expect(['FALSE', ' false', '0 ', ''].map(convert)).toEqual([false, false, false, false]);
    });

    it('should leave unrecognized boolean strings unchanged for schema validation', () => {
      // `dryRun=yes` must not reach the tool as `dryRun: false`.
      const schema = {
        properties: {
          dryRun: { type: 'boolean' },
          flags: { type: 'array', items: { type: 'boolean' } },
        },
      };

      expect(convertParametersToTypes({ dryRun: 'yes', flags: 'true,on' }, schema)).toEqual({
        dryRun: 'yes',
        flags: [true, 'on'],
      });
    });

    it('should convert comma-separated string to array when schema type is array', () => {
      const params = { tags: 'one,two,three' };
      const schema = {
        type: 'object',
        properties: {
          tags: { type: 'array' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(Array.isArray(result.tags)).toBe(true);
      expect(result.tags).toEqual(['one', 'two', 'three']);
    });

    it('should parse JSON string to object when schema type is object', () => {
      const params = { config: '{"key": "value", "nested": {"prop": 123}}' };
      const schema = {
        type: 'object',
        properties: {
          config: { type: 'object' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(typeof result.config).toBe('object');
      expect(result.config).toEqual({ key: 'value', nested: { prop: 123 } });
    });

    it('should leave non-object JSON strings unchanged for object schema parameters', () => {
      const schema = {
        type: 'object',
        properties: {
          num: { type: 'object' },
          arr: { type: 'object' },
          nul: { type: 'object' },
          bool: { type: 'object' },
          str: { type: 'object' },
        },
      };

      expect(
        convertParametersToTypes(
          { num: '123', arr: '[1, 2]', nul: 'null', bool: 'true', str: '"hello"' },
          schema,
        ),
      ).toEqual({
        num: '123',
        arr: '[1, 2]',
        nul: 'null',
        bool: 'true',
        str: '"hello"',
      });
    });

    it('should keep parsed null when the object schema explicitly allows null', () => {
      const schema = {
        type: 'object',
        properties: {
          typed: { type: ['object', 'null'] },
          any: { anyOf: [{ type: 'object' }, { type: 'null' }] },
          one: { oneOf: [{ type: 'null' }, { type: 'object' }] },
        },
      };

      expect(convertParametersToTypes({ typed: 'null', any: 'null', one: 'null' }, schema)).toEqual(
        {
          typed: null,
          any: null,
          one: null,
        },
      );
    });

    it.each([
      ['integer', ['0', '-2', '42'], [0, -2, 42]],
      ['number', ['0', '-2.5', '19.99'], [0, -2.5, 19.99]],
      ['boolean', ['true', 'false', '1'], [true, false, true]],
    ])('should convert form array items with type %s', (type, values, expected) => {
      const schema = { properties: { values: { type: 'array', items: { type } } } };

      expect(convertParametersToTypes({ values }, schema).values).toEqual(expected);
    });

    it('should convert comma-separated values using the array item schema', () => {
      const schema = { properties: { ids: { type: 'array', items: { type: 'integer' } } } };

      expect(convertParametersToTypes({ ids: '1, 2, 3' }, schema).ids).toEqual([1, 2, 3]);
    });

    it('should preserve typed array items and invalid numeric strings', () => {
      const schema = { properties: { values: { type: 'array', items: { type: 'number' } } } };

      expect(convertParametersToTypes({ values: [0, 2.5, 'invalid', ''] }, schema).values).toEqual([
        0,
        2.5,
        'invalid',
        '',
      ]);
    });

    it('should keep string array items as strings', () => {
      const schema = { properties: { values: { type: 'array', items: { type: 'string' } } } };

      expect(convertParametersToTypes({ values: ['1', 'false'] }, schema).values).toEqual([
        '1',
        'false',
      ]);
    });

    it('should keep values unchanged when they already have the correct type', () => {
      const params = { count: 42, enabled: true, tags: ['a', 'b'] };
      const schema = {
        type: 'object',
        properties: {
          count: { type: 'number' },
          enabled: { type: 'boolean' },
          tags: { type: 'array' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.count).toBe(42);
      expect(result.enabled).toBe(true);
      expect(result.tags).toEqual(['a', 'b']);
    });

    it('should keep string values unchanged when schema type is string', () => {
      const params = { name: 'John Doe' };
      const schema = {
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.name).toBe('John Doe');
      expect(typeof result.name).toBe('string');
    });

    it('should handle parameters without schema definition', () => {
      const params = { unknown: 'value' };
      const schema = {
        type: 'object',
        properties: {
          known: { type: 'string' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.unknown).toBe('value');
    });

    it('should return original params when schema has no properties', () => {
      const params = { key: 'value' };
      const schema = { type: 'object' };

      const result = convertParametersToTypes(params, schema);

      expect(result).toEqual(params);
    });

    it('should return original params when schema is null or undefined', () => {
      const params = { key: 'value' };

      const resultNull = convertParametersToTypes(params, null as any);
      const resultUndefined = convertParametersToTypes(params, undefined as any);

      expect(resultNull).toEqual(params);
      expect(resultUndefined).toEqual(params);
    });

    it('should handle invalid number conversion gracefully', () => {
      const params = { count: 'not-a-number' };
      const schema = {
        type: 'object',
        properties: {
          count: { type: 'number' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      // When conversion fails, it should keep original value
      expect(result.count).toBe('not-a-number');
    });

    it('should handle invalid JSON string for object gracefully', () => {
      const params = { config: '{invalid json}' };
      const schema = {
        type: 'object',
        properties: {
          config: { type: 'object' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      // When JSON parsing fails, it should keep original value
      expect(result.config).toBe('{invalid json}');
    });

    it('should handle mixed parameter types correctly', () => {
      const params = {
        name: 'Test',
        count: '10',
        price: '19.99',
        enabled: 'true',
        tags: 'tag1,tag2',
        config: '{"nested": true}',
      };
      const schema = {
        type: 'object',
        properties: {
          name: { type: 'string' },
          count: { type: 'integer' },
          price: { type: 'number' },
          enabled: { type: 'boolean' },
          tags: { type: 'array' },
          config: { type: 'object' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.name).toBe('Test');
      expect(result.count).toBe(10);
      expect(result.price).toBe(19.99);
      expect(result.enabled).toBe(true);
      expect(result.tags).toEqual(['tag1', 'tag2']);
      expect(result.config).toEqual({ nested: true });
    });

    it('should handle empty string values', () => {
      const params = { name: '', count: '', enabled: '' };
      const schema = {
        type: 'object',
        properties: {
          name: { type: 'string' },
          count: { type: 'number' },
          enabled: { type: 'boolean' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.name).toBe('');
      // Empty string should remain as empty string for number (NaN check keeps original)
      expect(result.count).toBe('');
      // Empty string converts to false for boolean
      expect(result.enabled).toBe(false);
    });

    it('should handle array that is already an array', () => {
      const params = { tags: ['existing', 'array'] };
      const schema = {
        type: 'object',
        properties: {
          tags: { type: 'array' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.tags).toEqual(['existing', 'array']);
    });

    it('should handle object that is already an object', () => {
      const params = { config: { key: 'value' } };
      const schema = {
        type: 'object',
        properties: {
          config: { type: 'object' },
        },
      };

      const result = convertParametersToTypes(params, schema);

      expect(result.config).toEqual({ key: 'value' });
    });

    it('should wrap a single value in an array when schema type is array', () => {
      const schema = {
        properties: {
          ids: { type: 'array', items: { type: 'integer' } },
          tags: { type: 'array', items: { type: 'string' } },
          anything: { type: 'array' },
        },
      };

      expect(convertParametersToTypes({ ids: '5', tags: 'solo', anything: 7 }, schema)).toEqual({
        ids: [5],
        tags: ['solo'],
        anything: [7],
      });
    });

    it('should parse a JSON array string instead of splitting it on commas', () => {
      const schema = {
        properties: {
          tags: { type: 'array', items: { type: 'string' } },
          ids: { type: 'array', items: { type: 'integer' } },
          single: { type: 'array', items: { type: 'string' } },
          filters: { type: 'array', items: { type: 'object' } },
        },
      };

      expect(
        convertParametersToTypes(
          {
            tags: '["a, b", "c"]',
            ids: '["1", 2]',
            single: '["solo"]',
            filters: '[{"field":"x","op":"eq"}]',
          },
          schema,
        ),
      ).toEqual({
        tags: ['a, b', 'c'],
        ids: [1, 2],
        single: ['solo'],
        filters: [{ field: 'x', op: 'eq' }],
      });
    });

    it('should still split bracketed text that is not a JSON array', () => {
      const schema = { properties: { tags: { type: 'array', items: { type: 'string' } } } };

      expect(convertParametersToTypes({ tags: '[draft], final' }, schema)).toEqual({
        tags: ['[draft]', 'final'],
      });
    });

    it('should treat a type list with one non-null member as that type', () => {
      const schema = {
        properties: {
          limit: { type: ['integer', 'null'] },
          ids: { type: ['array', 'null'], items: { type: ['integer', 'null'] } },
        },
      };

      expect(convertParametersToTypes({ limit: '10', ids: '5,6' }, schema)).toEqual({
        limit: 10,
        ids: [5, 6],
      });
      expect(convertParametersToTypes({ limit: null, ids: null }, schema)).toEqual({
        limit: null,
        ids: null,
      });
    });

    it('should treat anyOf and oneOf with one non-null member as that member', () => {
      const schema = {
        properties: {
          opt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          flag: { oneOf: [{ type: 'null' }, { type: 'boolean' }] },
          ids: { anyOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'null' }] },
        },
      };

      expect(convertParametersToTypes({ opt: '3', flag: 'true', ids: '8' }, schema)).toEqual({
        opt: 3,
        flag: true,
        ids: [8],
      });
    });

    it('preserves strings when anyOf includes an unrestricted schema', () => {
      const schema = { properties: { code: { anyOf: [{ type: 'integer' }, true] } } };
      expect(convertParametersToTypes({ code: '007' }, schema).code).toBe('007');
    });

    it('should keep values unchanged when more than one non-null type is allowed', () => {
      const schema = {
        properties: {
          either: { type: ['integer', 'string'] },
          mixed: { anyOf: [{ type: 'integer' }, { type: 'string' }] },
        },
      };

      expect(convertParametersToTypes({ either: '5', mixed: '5' }, schema)).toEqual({
        either: '5',
        mixed: '5',
      });
    });

    it('should convert "null" strings to null for nullable non-string schemas', () => {
      const schema = {
        properties: {
          limit: { type: ['integer', 'null'] },
          optInt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          ratio: { type: 'number', nullable: true },
          flag: { oneOf: [{ type: 'null' }, { type: 'boolean' }] },
          tags: { type: ['array', 'null'] },
          ids: { anyOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'null' }] },
          config: { type: 'object', nullable: true },
        },
      };

      expect(
        convertParametersToTypes(
          {
            limit: 'null',
            optInt: 'null',
            ratio: ' null ',
            flag: 'null',
            tags: 'null',
            ids: 'null',
            config: ' null ',
          },
          schema,
        ),
      ).toEqual({
        limit: null,
        optInt: null,
        ratio: null,
        flag: null,
        tags: null,
        ids: null,
        config: null,
      });
    });

    it('should leave "null" strings unchanged for non-nullable and nullable string schemas', () => {
      const schema = {
        properties: {
          count: { type: 'integer' },
          price: { type: 'number' },
          enabled: { type: 'boolean' },
          tags: { type: 'array' },
          nullableStr: { type: ['string', 'null'] },
          anyOfStr: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          flagStr: { type: 'string', nullable: true },
          mixed: { type: ['integer', 'string', 'null'] },
        },
      };

      expect(
        convertParametersToTypes(
          {
            count: 'null',
            price: 'null',
            enabled: 'null',
            tags: 'null',
            nullableStr: 'null',
            anyOfStr: 'null',
            flagStr: 'null',
            mixed: 'null',
          },
          schema,
        ),
      ).toEqual({
        count: 'null',
        price: 'null',
        enabled: 'null',
        tags: ['null'],
        nullableStr: 'null',
        anyOfStr: 'null',
        flagStr: 'null',
        mixed: 'null',
      });
    });

    it('should preserve item nullability when converting array elements', () => {
      const schema = {
        properties: {
          ids: { type: 'array', items: { type: ['integer', 'null'] } },
          scores: { type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'null' }] } },
          flags: { type: 'array', items: { type: 'boolean', nullable: true } },
          strictIds: { type: 'array', items: { type: 'integer' } },
          nullableLabels: { type: 'array', items: { type: ['string', 'null'] } },
        },
      };

      expect(
        convertParametersToTypes(
          {
            ids: '1, null, 2',
            scores: ['1.5', 'null', '3'],
            flags: 'true, null, false',
            strictIds: '1, null, 2',
            nullableLabels: 'a, null, b',
          },
          schema,
        ),
      ).toEqual({
        ids: [1, null, 2],
        scores: [1.5, null, 3],
        flags: [true, null, false],
        strictIds: [1, 'null', 2],
        nullableLabels: ['a', 'null', 'b'],
      });
    });

    it('should convert array items when items schema type is object', () => {
      const schema = {
        properties: {
          filters: { type: 'array', items: { type: 'object' } },
          nullableFilters: { type: 'array', items: { type: ['object', 'null'] } },
          anyOfFilters: { type: 'array', items: { anyOf: [{ type: 'object' }, { type: 'null' }] } },
          strictFilters: { type: 'array', items: { type: 'object' } },
        },
      };

      expect(
        convertParametersToTypes(
          {
            filters: ['{"a":1}', '{"b":2}'],
            nullableFilters: ['{"a":1}', 'null'],
            anyOfFilters: ['{"a":1}', 'null'],
            strictFilters: ['{"a":1}', 'null', '{bad}'],
          },
          schema,
        ),
      ).toEqual({
        filters: [{ a: 1 }, { b: 2 }],
        nullableFilters: [{ a: 1 }, null],
        anyOfFilters: [{ a: 1 }, null],
        strictFilters: [{ a: 1 }, 'null', '{bad}'],
      });
    });

    it('should parse a single JSON object string without splitting on inner commas when items type is object', () => {
      const schema = {
        properties: {
          filters: { type: 'array', items: { type: 'object' } },
          nullableFilters: { type: 'array', items: { type: ['object', 'null'] } },
          multipleFilters: { type: 'array', items: { type: 'object' } },
          invalidFilter: { type: 'array', items: { type: 'object' } },
        },
      };

      expect(
        convertParametersToTypes(
          {
            filters: '{"a":1,"b":2}',
            nullableFilters: '{"a":1,"b":2}',
            multipleFilters: '[{"a":1,"b":2},{"c":3}]',
            invalidFilter: '{invalid, json}',
          },
          schema,
        ),
      ).toEqual({
        filters: [{ a: 1, b: 2 }],
        nullableFilters: [{ a: 1, b: 2 }],
        multipleFilters: [{ a: 1, b: 2 }, { c: 3 }],
        invalidFilter: ['{invalid, json}'],
      });
    });

    it('should leave prefixItems elements untouched and only apply items to trailing elements', () => {
      const schema = {
        properties: {
          tuple: {
            type: 'array',
            prefixItems: [{ type: 'string' }],
            items: { type: 'object' },
          },
          nullableTuple: {
            type: 'array',
            prefixItems: [{ type: 'string' }],
            items: { type: ['object', 'null'] },
          },
          numericTail: {
            type: 'array',
            prefixItems: [{ type: 'string' }, { type: 'string' }],
            items: { type: 'integer' },
          },
        },
      };

      expect(
        convertParametersToTypes(
          {
            tuple: ['{}', {}, '{"a":1}'],
            nullableTuple: ['null', 'null', '{"a":1}'],
            numericTail: ['1', '2', '3', '4'],
          },
          schema,
        ),
      ).toEqual({
        tuple: ['{}', {}, { a: 1 }],
        nullableTuple: ['null', null, { a: 1 }],
        numericTail: ['1', '2', 3, 4],
      });
    });
  });

  describe('numbers a double would change', () => {
    const convert = (type: string, value: string) =>
      convertParametersToTypes({ value }, { properties: { value: { type } } }).value;

    it.each([
      ['integer', '9007199254740993'],
      ['number', '9007199254740993'],
      ['integer', '-1152921504606846976'],
      ['number', '0.1000000000000000000001'],
    ])('keeps a %s parameter %s as the string', (type, value) => {
      expect(convert(type, value)).toBe(value);
    });

    it.each([
      ['integer', '+5', 5],
      ['integer', '1e3', 1000],
      ['integer', '1.0', 1],
      ['integer', '007', 7],
      ['integer', '-42', -42],
      ['integer', '9007199254740992', 9007199254740992],
      ['number', '19.99', 19.99],
      ['number', '.5', 0.5],
      ['number', '5.', 5],
      ['number', '1.50', 1.5],
      ['number', '-2.5e-3', -0.0025],
    ])('still converts a %s parameter %s', (type, value, expected) => {
      expect(convert(type, value)).toBe(expected);
    });

    it('compares decimals with a long run of zeros', () => {
      const zeros = '0'.repeat(16000);
      expect(convert('number', `1.${zeros}1`)).toBe(`1.${zeros}1`);
      expect(convert('number', `1.5${zeros}`)).toBe(1.5);
      expect(convert('integer', `7${zeros}e-16000`)).toBe(7);
    });

    it('keeps an array item a double would change as the string', () => {
      const schema = { properties: { ids: { type: 'array', items: { type: 'integer' } } } };
      expect(convertParametersToTypes({ ids: '9007199254740993,42' }, schema).ids).toEqual([
        '9007199254740993',
        42,
      ]);
    });

    it('keeps JSON object and object-array strings when a number would lose precision', () => {
      const schema = {
        properties: {
          filter: { type: 'object' },
          filters: { type: 'array', items: { type: 'object' } },
          exactFilters: { type: 'array', items: { type: 'object' } },
          jsonArrayFilters: { type: 'array', items: { type: 'object' } },
        },
      };

      expect(
        convertParametersToTypes(
          {
            filter: '{"id":9007199254740993}',
            filters: ['{"id":9007199254740993}', '{"id":9007199254740992}'],
            exactFilters: ['{"id":"9007199254740993"}', '{"nested":{"id":9007199254740993}}'],
            jsonArrayFilters: '[{"id":9007199254740993}]',
          },
          schema,
        ),
      ).toEqual({
        filter: '{"id":9007199254740993}',
        filters: ['{"id":9007199254740993}', { id: 9007199254740992 }],
        exactFilters: [{ id: '9007199254740993' }, '{"nested":{"id":9007199254740993}}'],
        jsonArrayFilters: '[{"id":9007199254740993}]',
      });
    });
  });

  it('follows local $refs to find the type of a parameter', () => {
    const schema = {
      $defs: {
        Filter: { type: 'object', properties: { status: { type: 'string' } } },
        Priority: { type: 'integer', enum: [1, 2, 3] },
      },
      properties: {
        filter: { $ref: '#/$defs/Filter' },
        priority: { $ref: '#/$defs/Priority' },
        optional: { anyOf: [{ $ref: '#/$defs/Priority' }, { type: 'null' }] },
        cleared: { anyOf: [{ $ref: '#/$defs/Filter' }, { type: 'null' }] },
        priorities: { type: 'array', items: { $ref: '#/$defs/Priority' } },
      },
    };

    expect(
      convertParametersToTypes(
        {
          filter: '{"status":"open"}',
          priority: '2',
          optional: '3',
          cleared: 'null',
          priorities: '1,2',
        },
        schema,
      ),
    ).toEqual({
      filter: { status: 'open' },
      priority: 2,
      optional: 3,
      cleared: null,
      priorities: [1, 2],
    });
  });
});
