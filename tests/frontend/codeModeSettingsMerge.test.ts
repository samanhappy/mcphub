import {
  DEFAULT_SMART_ROUTING_CODE_MODE,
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
