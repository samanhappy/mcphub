import { parseCallArguments } from '../../src/cli/call-arguments.js';

describe('parseCallArguments', () => {
  it('coerces numbers, booleans, and null by default', () => {
    const { args } = parseCallArguments(['n=42', 'f=3.14', 'b=true', 'no=false', 'z=null']);
    expect(args).toEqual({ n: 42, f: 3.14, b: true, no: false, z: null });
  });

  it('keeps plain strings as strings', () => {
    const { args } = parseCallArguments(['name=alice', 'city=New York']);
    expect(args).toEqual({ name: 'alice', city: 'New York' });
  });

  it('parses JSON literals for objects and arrays', () => {
    const { args } = parseCallArguments(['obj={"a":1}', 'arr=[1,2,3]']);
    expect(args).toEqual({ obj: { a: 1 }, arr: [1, 2, 3] });
  });

  it('falls back to string when brace content is not valid JSON', () => {
    const { args } = parseCallArguments(['raw={not-json}']);
    expect(args).toEqual({ raw: '{not-json}' });
  });

  it('@<missing-file> raises a friendly CliUsageError', () => {
    const fakeFs = {
      readFileSync: () => {
        const err = new Error('ENOENT: no such file or directory');
        throw err;
      },
    } as any;
    expect(() =>
      parseCallArguments(['payload=@/no/such.json'], { fs: fakeFs }),
    ).toThrow(/Failed to read file \/no\/such\.json/);
  });

  it('@path loads JSON from a file', () => {
    const fakeFs = {
      readFileSync: (p: any) => {
        expect(String(p)).toBe('/tmp/p.json');
        return JSON.stringify({ deep: { v: 1 } });
      },
    } as any;
    const { args } = parseCallArguments(['payload=@/tmp/p.json'], { fs: fakeFs });
    expect(args).toEqual({ payload: { deep: { v: 1 } } });
  });

  it('--no-coerce disables type coercion', () => {
    const { args } = parseCallArguments(['n=42', 'b=true'], { noCoerce: true });
    expect(args).toEqual({ n: '42', b: 'true' });
  });

  it('tokens without "=" are returned as extras', () => {
    const { args, extra } = parseCallArguments(['k=v', 'leftover']);
    expect(args).toEqual({ k: 'v' });
    expect(extra).toEqual(['leftover']);
  });

  it('preserves leading-zero strings (phone numbers, zip codes)', () => {
    const { args } = parseCallArguments(['phone=0123']);
    expect(args).toEqual({ phone: '0123' });
  });

  it('preserves explicit JSON-string form key="42"', () => {
    const { args } = parseCallArguments(['v="42"']);
    expect(args).toEqual({ v: '42' });
  });

  it('keeps integers beyond Number.MAX_SAFE_INTEGER as strings instead of rounding them', () => {
    const { args } = parseCallArguments([
      'id=12345678901234567890',
      'neg=-9007199254740993',
      'max=9007199254740991',
    ]);
    expect(args).toEqual({
      id: '12345678901234567890',
      neg: '-9007199254740993',
      max: 9007199254740991,
    });
  });

  it('sends integers past Number.MAX_SAFE_INTEGER that a double holds exactly as numbers', () => {
    const { args } = parseCallArguments([
      'a=9007199254740992',
      'b=18014398509481984',
      'c=10000000000000000000',
      'd=-1152921504606846976',
      'e=1e21',
    ]);
    expect(args).toEqual({
      a: 9007199254740992,
      b: 18014398509481984,
      c: 1e19,
      d: -(2 ** 60),
      e: 1e21,
    });
  });

  it('keeps values a double would change as strings', () => {
    const { args } = parseCallArguments([
      'under=1e-400',
      'neg_under=-1e-400',
      'trailing=9007199254740993.0',
      'exp=12345678901234567890e0',
      'frac=1.0000000000000000001',
    ]);
    expect(args).toEqual({
      under: '1e-400',
      neg_under: '-1e-400',
      trailing: '9007199254740993.0',
      exp: '12345678901234567890e0',
      frac: '1.0000000000000000001',
    });
  });

  it('still coerces other spellings of the same number', () => {
    const { args } = parseCallArguments([
      'a=1.50',
      'b=1e3',
      'c=.5',
      'd=5.',
      'e=0.0',
      'f=-0',
      'g=1.5e-7',
      'h=0.1',
      'i=1E+3',
      'j=9007199254740992.0',
    ]);
    expect(args).toEqual({
      a: 1.5,
      b: 1000,
      c: 0.5,
      d: 5,
      e: 0,
      f: -0,
      g: 1.5e-7,
      h: 0.1,
      i: 1000,
      j: 9007199254740992,
    });
  });

  it('keeps values that overflow to Infinity as strings instead of sending null', () => {
    const { args } = parseCallArguments(['big=1e400', 'small=-1e400', 'sci=1e3']);
    expect(args).toEqual({ big: '1e400', small: '-1e400', sci: 1000 });
    expect(JSON.parse(JSON.stringify(args))).toEqual(args);
  });
});
