import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeSettingsAtomically } from '../../src/utils/atomicSettings.js';

describe('atomic settings persistence', () => {
  let directory: string;
  let target: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-atomic-'));
    target = path.join(directory, 'settings.json');
    fs.writeFileSync(target, '{"old":true}', { mode: 0o600 });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('replaces the full document and leaves no temporary files', () => {
    writeSettingsAtomically(target, { next: true });
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ next: true });
    expect(fs.readdirSync(directory)).toEqual(['settings.json']);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it('creates a new private file', () => {
    fs.unlinkSync(target);
    writeSettingsAtomically(target, { next: true });
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it('preserves the original document after a partial write failure', () => {
    const write = fs.writeFileSync.bind(fs);
    jest.spyOn(fs, 'writeFileSync').mockImplementationOnce((file) => {
      write(file, '{"partial":', { mode: 0o600 });
      throw new Error('synthetic disk failure');
    });
    expect(() => writeSettingsAtomically(target, { next: true })).toThrow('synthetic disk failure');
    expect(fs.readFileSync(target, 'utf8')).toBe('{"old":true}');
    expect(fs.readdirSync(directory)).toEqual(['settings.json']);
  });

  it('does not truncate the prior file when the atomic rename fails', () => {
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('synthetic rename failure');
    });
    expect(() => writeSettingsAtomically(target, { next: true })).toThrow('synthetic rename failure');
    expect(fs.readFileSync(target, 'utf8')).toBe('{"old":true}');
    expect(fs.readdirSync(directory)).toEqual(['settings.json']);
  });

  it('preserves existing symlinks and refuses dangling ones', () => {
    const alias = path.join(directory, 'alias.json');
    fs.symlinkSync(target, alias);
    writeSettingsAtomically(alias, { next: true });
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ next: true });
    fs.unlinkSync(target);
    expect(() => writeSettingsAtomically(alias, {})).toThrow();
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('leaves the old file unchanged for a non-serializable document', () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(() => writeSettingsAtomically(target, circular)).toThrow();
    expect(fs.readFileSync(target, 'utf8')).toBe('{"old":true}');
  });
});
