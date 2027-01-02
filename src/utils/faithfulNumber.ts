// A number is only sent when the tool receives the value the user typed, so
// anything a double would change stays a string: rounded integers past
// Number.MAX_SAFE_INTEGER (snowflake IDs), overflow to Infinity (which
// JSON.stringify sends as null), underflow to 0, and extra digits that are
// dropped (`1.0000000000000000001`). The check runs on the decimal that
// JSON.stringify puts on the wire, not on the double, because a value the
// double holds exactly can still be serialized with different digits:
// -1152921504606846976 (-2^60) is sent as -1152921504606847000, which a
// parser with arbitrary-precision integers (Python, for one) reads as a
// different number. A value is kept as a number when it has the same sign,
// significant digits and power of ten as that decimal, so `1e3` → 1000,
// `1.50` → 1.5 and 9007199254740992 still coerce.
export function isFaithfulNumber(raw: string, n: number): boolean {
  if (!Number.isFinite(n)) return false;
  const typed = decimalParts(raw);
  const sent = decimalParts(JSON.stringify(n));
  return (
    typed.negative === sent.negative &&
    typed.digits === sent.digits &&
    typed.exponent === sent.exponent
  );
}

// Sign, significant digits and power of ten of a decimal such as `-1.50e3` or
// `1e+21` (the form JSON.stringify(n) uses), so equal values compare equal
// however they are written. Zero has no sign, as JSON.stringify(-0) is `0`.
function decimalParts(s: string): { negative: boolean; digits: string; exponent: number } {
  const match = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([-+]?\d+))?$/.exec(s);
  if (!match) return { negative: false, digits: s, exponent: 0 };
  const [, sign, whole, fraction = '', exp = '0'] = match;
  let digits = (whole + fraction).replace(/^0+/, '');
  let exponent = Number(exp) - fraction.length;
  if (!digits) return { negative: false, digits: '0', exponent: 0 };
  // One walk back from the end: `/0+$/` would rescan the suffix from every zero
  // of a long internal run. The loop stops at the nonzero first digit.
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  exponent += digits.length - end;
  digits = digits.slice(0, end);
  return { negative: sign === '-', digits, exponent };
}

// JSON.parse rounds integers past Number.MAX_SAFE_INTEGER (snowflake and
// other 64-bit IDs) and turns overflowing numbers into Infinity, which
// JSON.stringify then writes as null. Such numbers keep their source text as
// JSON.rawJSON, so a tool result carries the digits the API sent.
type JsonReviverContext = { source?: string };
const rawJSON = (JSON as unknown as { rawJSON?: (text: string) => unknown }).rawJSON;

export function parseJsonKeepingNumbers(text: string): unknown {
  return rawJSON ? parseJsonReplacingUnfaithful(text, rawJSON) : JSON.parse(text);
}

// The same for JSON typed as an argument: a number that would change becomes a
// string with the digits as typed, at any depth, as a plain `key=value` one does.
// The hub reads the request body with JSON.parse, which would round a raw number.
export function parseJsonNumbersAsText(text: string): unknown {
  return parseJsonReplacingUnfaithful(text, (source) => source);
}

function parseJsonReplacingUnfaithful(text: string, replace: (source: string) => unknown): unknown {
  // A double holds any decimal of up to 15 digits, so only a longer one or an
  // exponent can change; skip the slower reviver pass for everything else.
  if (!/\d(?:\.?\d){15}|\d[eE]/.test(text)) {
    return JSON.parse(text);
  }
  return JSON.parse(text, (_key: string, value: unknown, ...rest: unknown[]) => {
    const context = rest[0] as JsonReviverContext | undefined;
    if (
      typeof value === 'number' &&
      typeof context?.source === 'string' &&
      !isFaithfulNumber(context.source, value)
    ) {
      return replace(context.source);
    }
    return value;
  });
}
