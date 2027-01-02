import {
  DEFAULT_SMART_ROUTING_CODE_MODE,
  isHybridSearchOverridden,
  mergeSmartRoutingConfigUpdate,
  type SmartRoutingConfig,
} from '../../frontend/src/contexts/settingsTypes.js';
import { DEFAULT_CODE_MODE_CONFIG } from '../../src/services/codeMode/types.js';

const baseConfig: SmartRoutingConfig = {
  enabled: true,
  dbUrl: 'postgres://localhost/mcphub',
  embeddingDimensionsApiPassthrough: false,
  llmProviderBaseUrl: 'https://api.openai.com/v1',
  llmProviderApiKey: 'sk-test',
  embeddingModel: 'text-embedding-3-small',
  progressiveDisclosure: false,
  hybridSearchEnabled: false,
  codeMode: {
    ...DEFAULT_SMART_ROUTING_CODE_MODE,
    enabled: true,
    readOnlyVariantEnabled: true,
    timeoutMs: 45000,
    maxToolCalls: 35,
    maxSearchCalls: 15,
  },
};

describe('DEFAULT_SMART_ROUTING_CODE_MODE', () => {
  it('matches the backend Code Mode defaults', () => {
    expect(DEFAULT_SMART_ROUTING_CODE_MODE).toEqual(DEFAULT_CODE_MODE_CONFIG);
  });
});

describe('mergeSmartRoutingConfigUpdate', () => {
  it('keeps the effective hybrid search value when the saved value is shadowed', () => {
    const config = {
      ...baseConfig,
      envOverriddenFields: [
        { field: 'hybridSearchEnabled', envVar: 'SMART_ROUTING_HYBRID_SEARCH_ENABLED' },
      ],
    };
    expect(isHybridSearchOverridden(config)).toBe(true);
    expect(mergeSmartRoutingConfigUpdate(config, { hybridSearchEnabled: true })).toEqual(config);
  });

  it('keeps hybrid search editable when only a different field is overridden', () => {
    const config = {
      ...baseConfig,
      envOverriddenFields: [{ field: 'embeddingModel', envVar: 'EMBEDDING_MODEL' }],
    };
    expect(isHybridSearchOverridden(config)).toBe(false);
    expect(mergeSmartRoutingConfigUpdate(config, { hybridSearchEnabled: true })).toEqual({
      ...config,
      hybridSearchEnabled: true,
    });
  });

  it('preserves hybrid search and code mode across independent toggles', () => {
    const updated = mergeSmartRoutingConfigUpdate(baseConfig, { hybridSearchEnabled: true });
    expect(updated).toEqual({ ...baseConfig, hybridSearchEnabled: true });
    expect(
      mergeSmartRoutingConfigUpdate(updated, { progressiveDisclosure: true }).hybridSearchEnabled,
    ).toBe(true);
  });

  it('preserves enabled and custom limits when toggling readOnlyVariantEnabled with a partial codeMode object', () => {
    const updated = mergeSmartRoutingConfigUpdate(baseConfig, {
      codeMode: { readOnlyVariantEnabled: false } as SmartRoutingConfig['codeMode'],
    });

    expect(updated.codeMode).toEqual({
      ...DEFAULT_SMART_ROUTING_CODE_MODE,
      enabled: true,
      readOnlyVariantEnabled: false,
      timeoutMs: 45000,
      maxToolCalls: 35,
      maxSearchCalls: 15,
    });
  });

  it('preserves readOnlyVariantEnabled and custom limits when toggling enabled with a partial codeMode object', () => {
    const updated = mergeSmartRoutingConfigUpdate(baseConfig, {
      codeMode: { enabled: false } as SmartRoutingConfig['codeMode'],
    });

    expect(updated.codeMode).toEqual({
      ...DEFAULT_SMART_ROUTING_CODE_MODE,
      enabled: false,
      readOnlyVariantEnabled: true,
      timeoutMs: 45000,
      maxToolCalls: 35,
      maxSearchCalls: 15,
    });
  });

  it('leaves codeMode untouched when updating unrelated smartRouting fields', () => {
    const updated = mergeSmartRoutingConfigUpdate(baseConfig, {
      progressiveDisclosure: true,
    });

    expect(updated.progressiveDisclosure).toBe(true);
    expect(updated.codeMode).toEqual(baseConfig.codeMode);
  });
});
