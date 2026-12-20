import express from 'express';
import request from 'supertest';
import {
  DEFAULT_JSON_BODY_LIMIT,
  getBearerAuthHeaderValue,
  getBearerTokenFromHeaders,
  getForwardAuthTokenFromHeaders,
  isValidJsonBodyLimit,
  parseExpressBodyLimit,
  parseJsonBodyLimit,
  resolveForwardAuthTokenHeaderName,
  resolveJsonBodyLimit,
} from '../../src/utils/bearerAuth.js';
import { logger } from '../../src/utils/logger.js';

describe('getBearerTokenFromHeaders', () => {
  it('extracts the token from a Bearer header', () => {
    expect(getBearerTokenFromHeaders({ authorization: 'Bearer abc123' })).toBe('abc123');
  });

  // RFC 7235 section 2.1: the auth-scheme is case-insensitive.
  it.each(['bearer abc123', 'BEARER abc123', 'bEaReR abc123'])(
    'accepts a case-insensitive scheme: %s',
    (value) => {
      expect(getBearerTokenFromHeaders({ authorization: value })).toBe('abc123');
    },
  );

  it.each(['Bearer', 'Bearer ', 'Bearerabc123', 'Basic abc123', ''])(
    'returns null for %j',
    (value) => {
      expect(getBearerTokenFromHeaders({ authorization: value })).toBeNull();
    },
  );

  it('ignores inherited Object.prototype properties when reading a custom bearer header', () => {
    expect(
      getBearerAuthHeaderValue({}, { routing: { bearerAuthHeaderName: 'constructor' } }),
    ).toBeUndefined();
    expect(
      getBearerTokenFromHeaders({}, { routing: { bearerAuthHeaderName: 'toString' } }),
    ).toBeNull();
  });
});

describe('getForwardAuthTokenFromHeaders', () => {
  const withTokenHeader = (tokenHeader: string) => ({
    auth: { forwardAuth: { jwks: { tokenHeader } } },
  });

  afterEach(() => {
    delete process.env.FORWARD_AUTH_TOKEN_HEADER;
  });

  it('reads the bearer header when no token header is configured', () => {
    expect(getForwardAuthTokenFromHeaders({ authorization: 'Bearer a.b.c' })).toBe('a.b.c');
  });

  it.each(['a.b.c', 'Bearer a.b.c', ' a.b.c '])(
    'reads a configured token header sent as %j',
    (value) => {
      expect(
        getForwardAuthTokenFromHeaders(
          { 'cf-access-jwt-assertion': value },
          withTokenHeader('Cf-Access-Jwt-Assertion'),
        ),
      ).toBe('a.b.c');
    },
  );

  it('ignores the bearer header once a token header is configured', () => {
    expect(
      getForwardAuthTokenFromHeaders(
        { authorization: 'Bearer a.b.c' },
        withTokenHeader('Cf-Access-Jwt-Assertion'),
      ),
    ).toBeNull();
  });

  it('lets FORWARD_AUTH_TOKEN_HEADER override settings', () => {
    process.env.FORWARD_AUTH_TOKEN_HEADER = 'X-Env-Jwt';
    expect(resolveForwardAuthTokenHeaderName(withTokenHeader('X-Settings-Jwt'))).toBe('X-Env-Jwt');
    expect(
      getForwardAuthTokenFromHeaders({ 'x-env-jwt': 'a.b.c' }, withTokenHeader('X-Settings-Jwt')),
    ).toBe('a.b.c');
  });

  it('does not crash when the configured token header matches an Object.prototype property', () => {
    expect(getForwardAuthTokenFromHeaders({}, withTokenHeader('toString'))).toBeNull();
    expect(getForwardAuthTokenFromHeaders({}, withTokenHeader('constructor'))).toBeNull();
  });
});

describe('parseJsonBodyLimit', () => {
  it.each([
    ['1mb', 1024 * 1024],
    ['512kb', 512 * 1024],
    ['5 MB', 5 * 1024 * 1024],
    ['1.5kb', 1536],
    ['2048', 2048],
    ['2048b', 2048],
    ['1gb', 1024 ** 3],
  ])('parses %j', (value, bytes) => {
    expect(parseJsonBodyLimit(value)).toBe(bytes);
  });

  it.each(['', 'abc', '10 mega', '-5mb', '+5mb', '5\tmb', '1e3', 'mb', `${'9'.repeat(300)}gb`])(
    'returns null for %j',
    (value) => {
      expect(parseJsonBodyLimit(value)).toBeNull();
    },
  );
});

describe('isValidJsonBodyLimit', () => {
  it.each(['1kb', '1mb', '5mb', '100mb', ' 2mb '])('accepts %j', (value) => {
    expect(isValidJsonBodyLimit(value)).toBe(true);
  });

  it.each(['abc', '10 mega', '-5mb', '0', '100', '1023b', '101mb', '200mb', '1gb'])(
    'rejects %j',
    (value) => {
      expect(isValidJsonBodyLimit(value)).toBe(false);
    },
  );
});

describe('parseExpressBodyLimit', () => {
  // Same results as bytes@3.1.2, which express.json uses to read `limit`.
  it.each([
    ['1mb', 1024 * 1024],
    ['+5mb', 5 * 1024 * 1024],
    ['5 MB', 5 * 1024 * 1024],
    ['1.5kb', 1536],
    ['2tb', 2 * 1024 ** 4],
    ['1pb', 1024 ** 5],
    ['2048', 2048],
    ['2048b', 2048],
    ['10 mega', 10],
    ['-5mb', -5 * 1024 * 1024],
  ])('reads %j as Express does', (value, bytes) => {
    expect(parseExpressBodyLimit(value)).toBe(bytes);
  });

  it.each(['', 'abc', 'mb', `${'9'.repeat(300)}gb`, `${'9'.repeat(310)}`])(
    'returns null for %j',
    (value) => {
      expect(parseExpressBodyLimit(value)).toBeNull();
    },
  );
});

describe('resolveJsonBodyLimit', () => {
  const withLimit = (jsonBodyLimit: string) => ({ routing: { jsonBodyLimit } });

  let warn: jest.SpiedFunction<typeof logger.warn>;
  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('uses the default when nothing is set', () => {
    expect(resolveJsonBodyLimit()).toBe(DEFAULT_JSON_BODY_LIMIT);
    expect(resolveJsonBodyLimit(withLimit('  '))).toBe(DEFAULT_JSON_BODY_LIMIT);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps a valid stored value, large ones included', () => {
    expect(resolveJsonBodyLimit(withLimit(' 5mb '))).toBe('5mb');
    expect(resolveJsonBodyLimit(withLimit('200mb'))).toBe('200mb');
    expect(warn).not.toHaveBeenCalled();
  });

  // Values saved before validation existed that Express read as a working
  // size must keep that size after an upgrade, not drop to the 1mb default.
  it.each(['+5mb', '2tb', '5000kb '])('keeps a stored %j that Express reads', (value) => {
    expect(resolveJsonBodyLimit(withLimit(value))).toBe(value.trim());
    expect(warn).not.toHaveBeenCalled();
  });

  it('still accepts a 2 MiB body when +5mb is stored', async () => {
    const app = express();
    app.use(express.json({ limit: resolveJsonBodyLimit(withLimit('+5mb')) }));
    app.post('/upload', (req, res) => {
      res.json({ length: req.body.content.length });
    });

    const content = 'a'.repeat(2 * 1024 * 1024);
    const res = await request(app).post('/upload').send({ content });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ length: content.length });
  });

  it.each(['abc', '10 mega', '-5mb', '0', '100', `${'9'.repeat(300)}gb`])(
    'falls back to the default for a stored %j and warns',
    (value) => {
      expect(resolveJsonBodyLimit(withLimit(value))).toBe(DEFAULT_JSON_BODY_LIMIT);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`"${value}"`));
    },
  );

  it('warns once for the same bad value', () => {
    resolveJsonBodyLimit(withLimit('broken'));
    resolveJsonBodyLimit(withLimit('broken'));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // The limit feeds express.json on almost every route, login included.
  it.each(['abc', '10 mega', '-5mb', '0'])(
    'still parses a login body when %j is stored',
    async (value) => {
      const app = express();
      app.use(express.json({ limit: resolveJsonBodyLimit(withLimit(value)) }));
      app.post('/login', (req, res) => {
        res.json({ username: req.body.username });
      });

      const res = await request(app).post('/login').send({ username: 'admin', password: 'secret' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ username: 'admin' });
    },
  );
});
