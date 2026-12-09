import { extractFlags, parseGlobalFlags } from '../../src/cli/parse-args.js';
import { CliUsageError } from '../../src/cli/errors.js';

describe('parseGlobalFlags', () => {
  it('extracts valued flags and leaves the subcommand intact', () => {
    const { globalFlags, rest } = parseGlobalFlags([
      '--url',
      'http://hub.test',
      '--token',
      'xyz',
      'servers',
      'list',
    ]);
    expect(globalFlags).toMatchObject({ url: 'http://hub.test', token: 'xyz' });
    expect(rest).toEqual(['servers', 'list']);
  });

  it('parses boolean flags and --flag=value form', () => {
    const { globalFlags, rest } = parseGlobalFlags([
      '--bearer',
      '--profile=prod',
      '--json',
      'servers',
    ]);
    expect(globalFlags.bearer).toBe(true);
    expect(globalFlags.profile).toBe('prod');
    expect(globalFlags.json).toBe(true);
    expect(rest).toEqual(['servers']);
  });

  it('throws CliUsageError when a valued flag is missing its value', () => {
    expect(() => parseGlobalFlags(['--url'])).toThrow(CliUsageError);
  });

  it('passes unknown flags through to rest for subcommand parsing', () => {
    const { rest } = parseGlobalFlags(['servers', 'add', '--from-file', 'x.json']);
    expect(rest).toEqual(['servers', 'add', '--from-file', 'x.json']);
  });

  it('leaves `servers add --url` to the subcommand as the server URL', () => {
    const { globalFlags, rest } = parseGlobalFlags([
      '--url',
      'http://hub.test',
      'servers',
      'add',
      'remote',
      '--type',
      'sse',
      '--url',
      'http://upstream.test/sse',
      '--json',
    ]);
    expect(globalFlags).toEqual({ url: 'http://hub.test', json: true });
    expect(rest).toEqual([
      'servers',
      'add',
      'remote',
      '--type',
      'sse',
      '--url',
      'http://upstream.test/sse',
    ]);
  });

  it('accepts the `--url=<value>` form for `servers add`', () => {
    const { globalFlags, rest } = parseGlobalFlags([
      'servers',
      'add',
      'remote',
      '--url=http://upstream.test/sse',
    ]);
    expect(globalFlags.url).toBeUndefined();
    expect(rest).toEqual(['servers', 'add', 'remote', '--url=http://upstream.test/sse']);
  });

  it('keeps `servers add --arg/--env` values that look like global flags', () => {
    const { globalFlags, rest } = parseGlobalFlags([
      'servers',
      'add',
      'wrapped',
      '--arg',
      '--debug',
      '--arg',
      '--json',
      '--env',
      '--token',
    ]);
    expect(globalFlags).toEqual({});
    expect(rest).toEqual([
      'servers',
      'add',
      'wrapped',
      '--arg',
      '--debug',
      '--arg',
      '--json',
      '--env',
      '--token',
    ]);
  });

  it('leaves `config set-token --bearer` to the subcommand', () => {
    const { globalFlags, rest } = parseGlobalFlags(['config', 'set-token', 'sk-1', '--bearer']);
    expect(globalFlags.bearer).toBeUndefined();
    expect(rest).toEqual(['config', 'set-token', 'sk-1', '--bearer']);
  });

  it('still reads global flags before the command and after other subcommands', () => {
    const { globalFlags, rest } = parseGlobalFlags([
      '--bearer',
      '--url',
      'http://hub.test',
      'servers',
      'list',
      '--url',
      'http://other.test',
    ]);
    expect(globalFlags).toEqual({ bearer: true, url: 'http://other.test' });
    expect(rest).toEqual(['servers', 'list']);
  });
});

describe('extractFlags', () => {
  it('separates positional args from valued and boolean flags', () => {
    const { positional, flags } = extractFlags(
      ['list', '--limit', '10', '--json', 'foo'],
      { valued: ['--limit'], boolean: ['--json'] },
    );
    expect(positional).toEqual(['list', 'foo']);
    expect(flags['--limit']).toBe('10');
    expect(flags['--json']).toBe(true);
  });

  it('supports --name=value form', () => {
    const { flags } = extractFlags(['--limit=5'], { valued: ['--limit'] });
    expect(flags['--limit']).toBe('5');
  });

  it('throws when a valued flag has no value', () => {
    expect(() => extractFlags(['--limit'], { valued: ['--limit'] })).toThrow(CliUsageError);
  });
});
