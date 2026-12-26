import path from 'path';
import { getDataDir } from '../../src/utils/dataDir.js';
import { getStagingRoot, getStagingStateDir } from '../../src/services/fileStaging/paths.js';

describe('getDataDir', () => {
  const original = process.env.MCPHUB_DATA_DIR;
  const originalRoot = process.env.MCPHUB_STAGING_ROOT;
  const originalState = process.env.MCPHUB_STAGING_STATE_DIR;

  afterEach(() => {
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('MCPHUB_DATA_DIR', original);
    restore('MCPHUB_STAGING_ROOT', originalRoot);
    restore('MCPHUB_STAGING_STATE_DIR', originalState);
  });

  it('defaults to <cwd>/data', () => {
    delete process.env.MCPHUB_DATA_DIR;
    expect(getDataDir()).toBe(path.join(process.cwd(), 'data'));
  });

  it('honours MCPHUB_DATA_DIR', () => {
    process.env.MCPHUB_DATA_DIR = '/persist/mcphub';
    expect(getDataDir()).toBe(path.resolve('/persist/mcphub'));
  });

  it('moves the staging defaults with MCPHUB_DATA_DIR', () => {
    process.env.MCPHUB_DATA_DIR = '/persist/mcphub';
    delete process.env.MCPHUB_STAGING_ROOT;
    delete process.env.MCPHUB_STAGING_STATE_DIR;
    expect(getStagingRoot()).toBe(path.resolve('/persist/mcphub/uploads/staging'));
    expect(getStagingStateDir()).toBe(path.resolve('/persist/mcphub/staging-state'));
  });
});
