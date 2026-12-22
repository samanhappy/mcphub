import {
  argumentCredentialBindings,
  resolveCredentialArguments,
} from '../../src/utils/credentialTemplate.js';

test.each(['-x', '--option', '-'])('rejects credential-provided options %s', (value) => {
  const config = {};
  argumentCredentialBindings.set(config, { KEY: value });
  expect(() => resolveCredentialArguments(config, ['{{args.KEY}}'])).toThrow('command options');
  expect(resolveCredentialArguments(config, ['--key={{args.KEY}}'])).toEqual(['--key=' + value]);
});
