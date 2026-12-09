import fs from 'node:fs';
import { CliUsageError } from './errors.js';

// Parse `key=value` pairs into a plain object. Type coercion:
//   42, 1.5            → number (unless the number would change, see below)
//   true, false        → boolean
//   null               → null
//   @path              → JSON loaded from a file
//   {...} or [...]     → parsed as JSON literal
//   anything else      → string
//
// Quoted strings keep their text verbatim: key="42" stays as "42". The shell
// strips outer quotes before they reach argv, so we look for an explicit
// JSON-string form key=\"42\" (i.e. argv contains `key="42"`).

export interface ParsedCallArgs {
  args: Record<string, unknown>;
  extra: string[]; // positional args left over (none in normal use)
}

export interface CoerceOptions {
  fs?: Pick<typeof fs, 'readFileSync'>;
  noCoerce?: boolean;
}

export function parseCallArguments(argv: string[], options: CoerceOptions = {}): ParsedCallArgs {
  const args: Record<string, unknown> = {};
  const extra: string[] = [];
  const reader = options.fs ?? fs;

  for (const token of argv) {
    const eq = token.indexOf('=');
    if (eq <= 0) {
      extra.push(token);
      continue;
    }
    const key = token.slice(0, eq);
    const raw = token.slice(eq + 1);

    if (options.noCoerce) {
      args[key] = raw;
      continue;
    }

    args[key] = coerce(raw, reader);
  }

  return { args, extra };
}

function coerce(raw: string, reader: Pick<typeof fs, 'readFileSync'>): unknown {
  if (raw === 'null') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;

  if (raw.startsWith('@')) {
    const path = raw.slice(1);
    if (!path) throw new CliUsageError('@ prefix requires a file path');
    let content: string;
    try {
      content = reader.readFileSync(path, 'utf8');
    } catch (e) {
      throw new CliUsageError(`Failed to read file ${path}: ${(e as Error).message}`);
    }
    try {
      return JSON.parse(content);
    } catch (e) {
      throw new CliUsageError(`Failed to parse JSON from ${path}: ${(e as Error).message}`);
    }
  }

  if (
    raw.length > 1 &&
    ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']')))
  ) {
    try {
      return JSON.parse(raw);
    } catch {
      // fall through and keep as string — a value that happens to start with
      // a brace but isn't valid JSON is more likely meant literally.
    }
  }

  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    // Explicit JSON string form — preserve the inner text without coercion.
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }

  if (isNumeric(raw)) {
    const n = Number(raw);
    if (isFaithfulNumber(raw, n)) return n;
  }

  return raw;
}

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
function isFaithfulNumber(raw: string, n: number): boolean {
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
  const trailing = digits.length - digits.replace(/0+$/, '').length;
  digits = digits.slice(0, digits.length - trailing);
  exponent += trailing;
  return { negative: sign === '-', digits, exponent };
}

function isNumeric(s: string): boolean {
  if (s === '' || s === '-' || s === '.') return false;
  // Preserve identifier-like strings such as zip codes and phone numbers:
  // a leading zero on a multi-digit integer keeps the value as a string.
  if (/^-?0\d/.test(s)) return false;
  return /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(s);
}
