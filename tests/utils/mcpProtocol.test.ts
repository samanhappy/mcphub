import {
  isEraNegotiationFailure,
  resolveUpstreamProtocolMode,
} from '../../src/utils/mcpProtocol.js';

describe('upstream negotiation policy', () => {
  it('defaults Streamable HTTP to auto and honors the legacy escape hatch', () => {
    expect(resolveUpstreamProtocolMode({ type: 'streamable-http' })).toBe('auto');
    expect(
      resolveUpstreamProtocolMode({ type: 'streamable-http', protocolNegotiation: 'legacy' }),
    ).toBe('legacy');
  });
  it.each([{ type: 'stdio' as const }, { command: 'node' }])(
    'negotiates STDIO for %j',
    (config) => {
      expect(resolveUpstreamProtocolMode(config)).toBe('auto');
      expect(resolveUpstreamProtocolMode({ ...config, protocolNegotiation: 'legacy' })).toBe(
        'legacy',
      );
      expect(resolveUpstreamProtocolMode(config, true)).toBe('legacy');
      expect(resolveUpstreamProtocolMode({ ...config, protocolNegotiation: 'auto' }, true)).toBe(
        'auto',
      );
    },
  );
  it.each(['sse', 'openapi', undefined] as const)(
    'keeps %s legacy and rejects explicit auto',
    (type) => {
      expect(resolveUpstreamProtocolMode({ type })).toBe('legacy');
      expect(() => resolveUpstreamProtocolMode({ type, protocolNegotiation: 'auto' })).toThrow(
        /streamable-http/,
      );
    },
  );
  it('treats a nullable database override as the default', () => {
    expect(
      resolveUpstreamProtocolMode({ type: 'streamable-http', protocolNegotiation: null } as never),
    ).toBe('auto');
  });
  it('keeps isolated elicitation legacy unless Streamable HTTP explicitly opts into auto', () => {
    expect(resolveUpstreamProtocolMode({ type: 'streamable-http' }, true)).toBe('legacy');
    expect(
      resolveUpstreamProtocolMode({ type: 'streamable-http', protocolNegotiation: 'legacy' }, true),
    ).toBe('legacy');
    expect(
      resolveUpstreamProtocolMode({ type: 'streamable-http', protocolNegotiation: 'auto' }, true),
    ).toBe('auto');
  });
});

describe('era negotiation failure detection', () => {
  it('accepts only the SDK code for an inconclusive probe', () => {
    expect(isEraNegotiationFailure({ code: 'ERA_NEGOTIATION_FAILED' })).toBe(true);
  });
  it.each([
    { code: 'CLIENT_HTTP_AUTHENTICATION' },
    { code: 'CLIENT_HTTP_FORBIDDEN' },
    { code: 'CLIENT_HTTP_NOT_IMPLEMENTED' },
    { code: -32602 },
    { code: undefined },
    {},
    'ERA_NEGOTIATION_FAILED',
    null,
    undefined,
  ])('rejects %j', (error) => {
    expect(isEraNegotiationFailure(error)).toBe(false);
  });
});
