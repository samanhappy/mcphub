import { annotateStagedToolDefinition } from '../../src/services/fileStaging/toolHints.js';

describe('annotateStagedToolDefinition', () => {
  it('documents input and output paths and copies only the affected schema branches', () => {
    const localPath = Object.freeze({
      type: 'string',
      description: 'Local source path.',
      enum: ['source.txt'],
    });
    const dest = Object.freeze({ type: 'string', description: 'Local destination path.' });
    const overwrite = Object.freeze({ type: 'boolean', default: false });
    const options = Object.freeze({
      type: 'object',
      description: 'Output options.',
      properties: Object.freeze({ dest, overwrite }),
      required: ['dest'],
      additionalProperties: false,
    });
    const remotePath = Object.freeze({ type: 'string', description: 'Remote path.' });
    const schema = Object.freeze({
      type: 'object',
      properties: Object.freeze({ localPath, options, remotePath }),
      required: ['localPath', 'options'],
      additionalProperties: false,
    });
    const tool = Object.freeze({
      name: 'transfer',
      description: 'Transfer a file.',
      inputSchema: schema,
    });

    const annotated = annotateStagedToolDefinition(tool, {
      inputParams: ['localPath', '', ' localPath '],
      outputParams: ['options.dest', 'options.dest', ' '],
    });

    expect(annotated.description).toMatch(/^Transfer a file\.\n\n\[File staging\]/);
    expect(annotated.description).toContain(
      'Input parameters (localPath) expect ready mcpfile:// refs',
    );
    expect(annotated.description).toContain(
      'Output parameters (options.dest) expect reserved mcpfile:// refs',
    );
    expect(annotated.description).toContain('Use each ref only once per call.');
    expect(annotated.description).toContain('Undeclared parameters stay plain values.');
    expect(annotated.description).not.toContain('remotePath');
    expect(annotated.name).toBe(tool.name);

    const { properties } = annotated.inputSchema;
    expect(annotated).not.toBe(tool);
    expect(annotated.inputSchema).not.toBe(schema);
    expect(annotated.inputSchema.type).toBe('object');
    expect(annotated.inputSchema.required).toBe(schema.required);
    expect(annotated.inputSchema.additionalProperties).toBe(false);
    expect(properties).not.toBe(schema.properties);
    expect(properties.localPath).toEqual({
      ...localPath,
      description:
        'Local source path.\n\n[File staging input: pass a ready mcpfile:// ref from mcphub_file_upload (with content_base64) or mcphub_file_request_upload instead of a local path.]',
    });
    expect(properties.localPath.enum).toBe(localPath.enum);
    expect(properties.remotePath).toBe(remotePath);
    expect(properties.options).not.toBe(options);
    expect(properties.options.properties).not.toBe(options.properties);
    expect(properties.options.description).toBe(options.description);
    expect(properties.options.required).toBe(options.required);
    expect(properties.options.additionalProperties).toBe(false);
    expect(properties.options.properties.overwrite).toBe(overwrite);
    expect(properties.options.properties.dest).toEqual({
      ...dest,
      description:
        'Local destination path.\n\n[File staging output: pass a reserved mcpfile:// ref from mcphub_file_upload (without content_base64) instead of a local path; retrieve the result via mcphub_file_status / mcphub_file_download.]',
    });
    expect(tool.description).toBe('Transfer a file.');
    expect(schema.properties.localPath.description).toBe('Local source path.');
    expect(schema.properties.options.properties.dest.description).toBe('Local destination path.');
  });

  it('is idempotent and recognizes tool and property markers independently', () => {
    const tool = {
      description: 'Existing description. [File staging] Existing tool hint.',
      inputSchema: {
        properties: {
          source: { description: '[File staging input: Existing input hint.]' },
          destination: { type: 'string' },
        },
      },
    };
    const spec = { inputParams: ['source'], outputParams: ['destination'] };

    const annotated = annotateStagedToolDefinition(tool, spec);

    expect(annotated.description).toBe(tool.description);
    expect(annotated.inputSchema.properties.source).toBe(tool.inputSchema.properties.source);
    expect(annotated.inputSchema.properties.destination).toMatchObject({
      description: expect.stringMatching(/^\[File staging output:/),
    });
    expect(annotateStagedToolDefinition(annotated, spec)).toBe(annotated);
  });

  it('suppresses all staging hints when a declared path is missing, non-string, false, or traverses a non-object', () => {
    const missingTool = {
      description: 'Transfer.',
      inputSchema: {
        type: 'object',
        properties: {
          flag: false,
          count: { type: 'number' },
          options: { type: 'string' },
          validPath: { type: 'string' },
        },
      },
    };

    expect(annotateStagedToolDefinition(missingTool, { inputParams: ['missing'] })).toBe(
      missingTool,
    );
    expect(annotateStagedToolDefinition(missingTool, { inputParams: ['flag'] })).toBe(missingTool);
    expect(annotateStagedToolDefinition(missingTool, { inputParams: ['options.dest'] })).toBe(
      missingTool,
    );
    expect(annotateStagedToolDefinition(missingTool, { outputParams: ['count'] })).toBe(
      missingTool,
    );
    expect(
      annotateStagedToolDefinition(missingTool, {
        inputParams: ['validPath'],
        outputParams: ['missing'],
      }),
    ).toBe(missingTool);
    expect(
      annotateStagedToolDefinition(
        {
          description: 'Boolean schema leaf.',
          inputSchema: { type: 'object', properties: { flag: true } },
        },
        { inputParams: ['flag'] },
      ).description,
    ).toMatch(/^Boolean schema leaf\.\n\n\[File staging\]/);
  });

  it('documents the exact server argument when multiple staging targets exist', () => {
    const tool = {
      name: 'upload',
      description: 'Upload a file.',
      inputSchema: { type: 'object', properties: { localPath: { type: 'string' } } },
    };

    const annotated = annotateStagedToolDefinition(tool, {
      inputParams: ['localPath'],
      server: 'transfers',
    });

    expect(annotated.description).toContain(
      'Pass server "transfers" to mcphub_file_upload and mcphub_file_request_upload.',
    );
    expect(
      annotateStagedToolDefinition(annotated, { inputParams: ['localPath'], server: 'transfers' }),
    ).toBe(annotated);
  });

  it('adds only the description when a tool has no input schema', () => {
    const tool: { description?: string } = {};

    const annotated = annotateStagedToolDefinition(tool, { outputParams: ['dest'] });

    expect(annotated).toEqual({
      description: expect.stringContaining(
        '[File staging] Output parameters (dest) expect reserved mcpfile:// refs',
      ),
    });
  });

  it('returns the original tool when no parameter names remain', () => {
    const tool = { description: 'Transfer a file.', inputSchema: { type: 'object' } };

    expect(annotateStagedToolDefinition(tool, {})).toBe(tool);
    expect(annotateStagedToolDefinition(tool, { inputParams: [''], outputParams: [' '] })).toBe(
      tool,
    );
  });
});
