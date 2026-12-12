import {
  AdminToolError,
  expectOk,
  objectSchema,
  validateArguments,
} from '../../../src/services/adminMcp/toolKit.js';

describe('validateArguments', () => {
  const schema = objectSchema(
    {
      name: { type: 'string', minLength: 1 },
      enabled: { type: 'boolean' },
      level: { type: 'string', enum: ['info', 'error'] },
      headers: {
        type: 'object',
        additionalProperties: { type: ['string', 'null'] },
      },
      tools: {
        oneOf: [
          { type: 'string', enum: ['all'] },
          { type: 'array', items: { type: 'string' } },
        ],
      },
    },
    ['name'],
  );

  it('accepts valid arguments', () => {
    const args = {
      name: 'a',
      enabled: true,
      level: 'info',
      headers: { 'X-A': 'b', 'X-Remove': null },
      tools: ['t1'],
    };
    expect(validateArguments(schema, args)).toEqual(args);
    expect(validateArguments(schema, { name: 'a', tools: 'all' })).toEqual({
      name: 'a',
      tools: 'all',
    });
  });

  it.each([
    [{}, /name/],
    [{ name: '' }, /name/],
    [{ name: 'a', bogus: 1 }, /bogus is not a supported argument/],
    [{ name: 'a', enabled: 'yes' }, /enabled/],
    [{ name: 'a', level: 'debug' }, /level must be one of/],
    [{ name: 'a', headers: { 'X-A': 1 } }, /headers\.X-A must be a string or null/],
    [{ name: null }, /name must be a string$/],
    [{ name: 'a', tools: 'some' }, /tools/],
    [{ name: 'a', tools: [1] }, /tools/],
  ])('refuses %j', (args, message) => {
    expect(() => validateArguments(schema, args)).toThrow(AdminToolError);
    expect(() => validateArguments(schema, args)).toThrow(message);
  });
});

describe('expectOk', () => {
  it('returns the data of a successful call', () => {
    expect(expectOk({ status: 200, body: { success: true, data: { a: 1 } } })).toEqual({ a: 1 });
    expect(expectOk({ status: 200, body: [1, 2] })).toEqual([1, 2]);
  });

  it('turns failures into tool errors with the controller message', () => {
    expect(() => expectOk({ status: 400, body: { success: false, message: 'Bad name' } })).toThrow(
      'Bad name',
    );
    expect(() => expectOk({ status: 403, body: { success: false, message: 'Forbidden' } })).toThrow(
      /Forbidden: the principal may not perform this action/,
    );
    expect(() => expectOk({ status: 200, body: { success: false, message: 'Nope' } })).toThrow(
      'Nope',
    );
    expect(() => expectOk({ status: 500, body: undefined })).toThrow(/status 500/);
  });
});
