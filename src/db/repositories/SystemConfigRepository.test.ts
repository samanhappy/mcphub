import { TypeORMError } from 'typeorm';
import { SystemConfig } from '../entities/SystemConfig.js';
import { RequestContextService } from '../../services/requestContextService.js';

const disconnectedRepository = {
  findOne: jest.fn<() => Promise<SystemConfig | null>>(),
  create: jest.fn((fields: Partial<SystemConfig>) => Object.assign(new SystemConfig(), fields)),
  save: jest.fn(async (config: SystemConfig) => config),
};
const reconnectedRepository = {
  findOne: jest.fn<() => Promise<SystemConfig | null>>(),
};

let activeRepository: typeof disconnectedRepository | typeof reconnectedRepository;

const getAppDataSourceMock = jest.fn(() => ({
  getRepository: jest.fn(() => activeRepository),
}));
const reconnectDatabaseMock = jest.fn(async () => {
  activeRepository = reconnectedRepository;
});

jest.mock('../connection.js', () => ({
  getAppDataSource: getAppDataSourceMock,
  reconnectDatabase: reconnectDatabaseMock,
}));

import { SystemConfigRepository } from './SystemConfigRepository.js';

describe('SystemConfigRepository connection recovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    disconnectedRepository.findOne.mockReset();
    activeRepository = disconnectedRepository;
  });

  it('only inserts a missing singleton on a normal lookup after preview', async () => {
    disconnectedRepository.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const repository = new SystemConfigRepository();
    const context = RequestContextService.getInstance();
    const preview = await context.runAsReadOnlyPreview(() => repository.get());
    expect(preview.id).toBe('default');
    expect(disconnectedRepository.save).not.toHaveBeenCalled();
    await repository.get();
    expect(disconnectedRepository.save).toHaveBeenCalledTimes(1);
  });

  it('reconnects and retries when TypeORM reports that its driver is disconnected', async () => {
    const storedConfig = Object.assign(new SystemConfig(), {
      id: 'default',
      routing: {},
      smartRouting: {},
    });
    disconnectedRepository.findOne.mockRejectedValueOnce(new TypeORMError('Driver not Connected'));
    reconnectedRepository.findOne.mockResolvedValueOnce(storedConfig);

    const repository = new SystemConfigRepository();

    await expect(repository.get()).resolves.toBe(storedConfig);
    expect(reconnectDatabaseMock).toHaveBeenCalledTimes(1);
    expect(disconnectedRepository.findOne).toHaveBeenCalledTimes(1);
    expect(reconnectedRepository.findOne).toHaveBeenCalledTimes(1);
  });

  it('does not reconnect for non-connection errors', async () => {
    const queryError = new Error('invalid system config query');
    disconnectedRepository.findOne.mockRejectedValueOnce(queryError);

    const repository = new SystemConfigRepository();

    await expect(repository.get()).rejects.toBe(queryError);
    expect(reconnectDatabaseMock).not.toHaveBeenCalled();
  });
});
