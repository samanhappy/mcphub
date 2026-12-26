import fs from 'fs';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';
import { Request, Response } from 'express';
import { uploadMcpbFile } from '../../src/controllers/mcpbController.js';

describe('mcpbController - uploadMcpbFile', () => {
  let tempRoot: string;
  let cwdSpy: jest.SpiedFunction<typeof process.cwd>;

  const createResponse = () => {
    const json = jest.fn();
    const status = jest.fn().mockReturnThis();

    return {
      json,
      status,
      response: {
        json,
        status,
      } as unknown as Response,
    };
  };

  const createMcpbFile = (manifestName: string): string => {
    const uploadDir = path.join(tempRoot, 'data/uploads/mcpb');
    const mcpbFilePath = path.join(uploadDir, 'payload.mcpb');
    const zip = new AdmZip();

    zip.addFile(
      'manifest.json',
      Buffer.from(
        JSON.stringify({
          manifest_version: '1',
          name: manifestName,
          version: '1.0.0',
          server: {
            entry: 'server.js',
          },
        }),
        'utf-8',
      ),
    );
    zip.addFile('server.js', Buffer.from('export default {};', 'utf-8'));
    zip.writeZip(mcpbFilePath);

    return mcpbFilePath;
  };

  const createAdminRequest = (mcpbFilePath: string): Request =>
    ({
      file: { path: mcpbFilePath },
      user: { username: 'admin', isAdmin: true },
    }) as Request;

  const createNonAdminRequest = (mcpbFilePath: string): Request =>
    ({
      file: { path: mcpbFilePath },
      user: { username: 'alice', isAdmin: false },
    }) as Request;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpb-controller-'));
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(tempRoot);
    fs.mkdirSync(path.join(tempRoot, 'data/uploads/mcpb'), { recursive: true });
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('rejects manifest names that attempt path traversal', async () => {
    const mcpbFilePath = createMcpbFile('../../../escaped/server');
    const { response, json, status } = createResponse();
    const request = createAdminRequest(mcpbFilePath);
    const uploadDir = path.join(tempRoot, 'data/uploads/mcpb');
    const escapedDir = path.resolve(uploadDir, 'server-../../../escaped/server');

    await uploadMcpbFile(request, response);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        message: expect.stringContaining('Invalid manifest: name'),
      }),
    );
    expect(fs.existsSync(escapedDir)).toBe(false);
    expect(fs.existsSync(mcpbFilePath)).toBe(false);
    expect(fs.readdirSync(uploadDir).filter((file) => file.startsWith('temp-extracted-'))).toHaveLength(0);
  });

  it('extracts MCPB files into the upload directory when the manifest name is safe', async () => {
    const mcpbFilePath = createMcpbFile('weather-server');
    const { response, json, status } = createResponse();
    const request = createAdminRequest(mcpbFilePath);
    const uploadDir = path.join(tempRoot, 'data/uploads/mcpb');
    const finalExtractDir = path.join(uploadDir, 'server-weather-server');

    await uploadMcpbFile(request, response);

    expect(status).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          manifest: expect.objectContaining({
            name: 'weather-server',
          }),
          extractDir: finalExtractDir,
        }),
      }),
    );
    expect(fs.existsSync(path.join(finalExtractDir, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(finalExtractDir, 'server.js'))).toBe(true);
  });

  it('renames the extracted bundle into an absent destination on every platform', async () => {
    const mcpbFilePath = createMcpbFile('weather-server');
    const { response, json, status } = createResponse();
    const finalExtractDir = path.join(tempRoot, 'data/uploads/mcpb/server-weather-server');
    const destinationExistsAtRename: boolean[] = [];
    const renameSync = fs.renameSync.bind(fs);
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      destinationExistsAtRename.push(fs.existsSync(destination));
      renameSync(source, destination);
    });

    try {
      await uploadMcpbFile(createAdminRequest(mcpbFilePath), response);

      expect(destinationExistsAtRename).toEqual([false]);
      expect(renameSpy).toHaveBeenCalledWith(expect.any(String), finalExtractDir);
      expect(status).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(fs.existsSync(path.join(finalExtractDir, 'manifest.json'))).toBe(true);
      expect(fs.existsSync(path.join(finalExtractDir, 'server.js'))).toBe(true);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('replaces only its own extract directory, not other servers sharing its name prefix', async () => {
    const uploadDir = path.join(tempRoot, 'data/uploads/mcpb');
    const ownDir = path.join(uploadDir, 'server-foo');
    const siblingDir = path.join(uploadDir, 'server-foo-bar');
    fs.mkdirSync(ownDir, { recursive: true });
    fs.writeFileSync(path.join(ownDir, 'stale.js'), 'old version');
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(siblingDir, 'server.js'), 'another server');

    const mcpbFilePath = createMcpbFile('foo');
    const { response, json, status } = createResponse();

    await uploadMcpbFile(createAdminRequest(mcpbFilePath), response);

    expect(status).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({ extractDir: ownDir }),
      }),
    );
    expect(fs.existsSync(path.join(ownDir, 'stale.js'))).toBe(false);
    expect(fs.existsSync(path.join(ownDir, 'manifest.json'))).toBe(true);
    expect(fs.readFileSync(path.join(siblingDir, 'server.js'), 'utf-8')).toBe('another server');
  });

  it('rejects uploads from non-admin users without extracting anything', async () => {
    const mcpbFilePath = createMcpbFile('weather-server');
    const { response, json, status } = createResponse();
    const request = createNonAdminRequest(mcpbFilePath);
    const uploadDir = path.join(tempRoot, 'data/uploads/mcpb');
    const finalExtractDir = path.join(uploadDir, 'server-weather-server');

    await uploadMcpbFile(request, response);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        message: 'Admin privileges required',
      }),
    );
    // The handler must not delete or replace any existing bundle content.
    expect(fs.existsSync(finalExtractDir)).toBe(false);
    expect(fs.readdirSync(uploadDir).filter((file) => file.startsWith('temp-extracted-'))).toHaveLength(0);
  });

  it('rejects uploads when no authenticated identity is present', async () => {
    const mcpbFilePath = createMcpbFile('weather-server');
    const { response, json, status } = createResponse();
    const request = { file: { path: mcpbFilePath } } as Request;

    await uploadMcpbFile(request, response);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        message: 'Admin privileges required',
      }),
    );
  });
});
