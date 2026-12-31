import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [directory] = process.argv.slice(2);
const { MCPHUB_EE_CASDOOR_SECRET: secret, MCPHUB_EE_CASDOOR_PASSWORD: password } = process.env;
if (!directory || !secret || !password) throw new Error('Missing Casdoor fixture inputs');
const key = join(directory, 'key.pem');
const cert = join(directory, 'cert.pem');
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=mcphubx-casdoor-test',
    '-keyout',
    key,
    '-out',
    cert,
  ],
  { stdio: 'ignore' },
);

const organization = 'federation-test';
const app = (name, grantTypes) => ({
  owner: 'admin',
  name,
  displayName: name,
  organization,
  cert: 'cert-federation-test',
  enablePassword: true,
  signinMethods: [{ name: 'Password', rule: 'All' }],
  clientId: name,
  clientSecret: `${secret}-${name}`,
  grantTypes,
  tokenFormat: 'JWT',
  expireInHours: 0.1,
});
const exchange = 'urn:ietf:params:oauth:grant-type:token-exchange';
writeFileSync(
  join(directory, 'init_data.json'),
  JSON.stringify({
    organizations: [
      {
        owner: 'admin',
        name: organization,
        displayName: organization,
        passwordType: 'plain',
        defaultApplication: 'agent',
      },
    ],
    applications: [
      app('agent', ['password', exchange]),
      app('mcphub', [exchange]),
      app('protected-tools', []),
    ],
    users: ['alice', 'bob'].map((name) => ({
      owner: organization,
      name,
      displayName: name,
      email: `${name}@example.test`,
      password,
      type: 'normal-user',
      signupApplication: 'agent',
    })),
    certs: [
      {
        owner: 'admin',
        name: 'cert-federation-test',
        scope: 'JWT',
        type: 'x509',
        cryptoAlgorithm: 'RS256',
        bitSize: 2048,
        expireInYears: 1,
        certificate: readFileSync(cert, 'utf8'),
        privateKey: readFileSync(key, 'utf8'),
      },
    ],
  }),
  { mode: 0o644 },
);
