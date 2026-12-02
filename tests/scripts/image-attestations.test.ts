import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import yaml from 'js-yaml';

type Step = {
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = {
  if?: string;
  needs?: string;
  permissions: Record<string, string>;
  strategy: { matrix: { variant: string | string[] } };
  steps: Step[];
};

const root = path.resolve(__dirname, '../..');
const workflow = yaml.load(
  fs.readFileSync(path.join(root, '.github/workflows/build.yml'), 'utf8'),
) as {
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};
const releaseCondition =
  "github.repository == 'samanhappy/mcphub' && github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')";
const action = (job: Job | undefined, name: string) =>
  job?.steps.find((step) => step.uses?.startsWith(`${name}@`));

describe('official image attestations', () => {
  const build = workflow.jobs.build;
  const attest = workflow.jobs.attest;

  it('grants signing permissions only to the official tag attestation job', () => {
    expect(attest).toBeDefined();
    expect(attest?.if).toBe(releaseCondition);
    expect(attest?.needs).toBe('build');
    expect(attest?.permissions).toEqual({
      contents: 'read',
      'id-token': 'write',
      attestations: 'write',
    });
    for (const permissions of [
      workflow.permissions,
      ...Object.entries(workflow.jobs)
        .filter(([name]) => name !== 'attest')
        .map(([, job]) => job.permissions),
    ]) {
      expect(permissions?.['id-token']).not.toBe('write');
      expect(permissions?.attestations).not.toBe('write');
    }
    expect(attest?.steps.some((step) => step.uses?.startsWith('actions/checkout@'))).toBe(false);
    expect(action(attest, 'docker/login-action')).toBeUndefined();
  });

  it('enables maximum provenance and SBOM only on official tag pushes', () => {
    const inputs = action(build, 'docker/build-push-action')?.with;
    expect(inputs?.provenance).toBe(`\${{ ${releaseCondition} && 'mode=max' || '' }}`);
    expect(inputs?.sbom).toBe(`\${{ ${releaseCondition} }}`);
    expect(inputs?.platforms).toBe('linux/amd64,linux/arm64');
    expect(build.strategy.matrix.variant).toBe(
      `\${{ startsWith(github.ref, 'refs/tags/') && fromJSON('["base", "full"]') || fromJSON('["base"]') }}`,
    );
    expect(attest?.strategy.matrix.variant).toEqual(['base', 'full']);
  });

  it('transfers each pushed index digest through a same-run variant-specific artifact', () => {
    expect(action(build, 'docker/build-push-action')?.id).toBe('build');
    const save = build.steps.find((step) => step.id === 'save-digest');
    expect(save?.if).toBe(releaseCondition);
    expect(save?.env?.IMAGE_DIGEST).toBe('${{ steps.build.outputs.digest }}');
    const upload = action(build, 'actions/upload-artifact');
    const download = action(attest, 'actions/download-artifact');
    expect(upload?.if).toBe(releaseCondition);
    expect(upload?.with?.name).toBe('image-digest-${{ matrix.variant }}');
    expect(upload?.with?.['if-no-files-found']).toBe('error');
    expect(upload?.with?.overwrite).toBe(true);
    expect(download?.with?.name).toBe(upload?.with?.name);
    expect(download?.with?.['run-id']).toBeUndefined();
    expect(download?.with?.repository).toBeUndefined();
    expect(download?.with?.path).toBe('${{ runner.temp }}/image-digest');
  });

  it('attests the built digest without resolving a mutable image tag or pushing registry signatures', () => {
    expect(action(attest, 'actions/attest')?.with).toEqual({
      'subject-name': 'docker.io/samanhappy/mcphub',
      'subject-digest': '${{ steps.digest.outputs.digest }}',
      'push-to-registry': false,
    });
  });

  it('pins every action in the publishing workflow to a full commit SHA', () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps.filter((step) => step.uses)) {
        expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[a-f0-9]{40}$/);
      }
    }
  });

  it('keeps npm updates and adds scheduled action updates', () => {
    const dependabot = yaml.load(
      fs.readFileSync(path.join(root, '.github/dependabot.yml'), 'utf8'),
    ) as {
      updates: Array<{
        'package-ecosystem': string;
        directory: string;
        schedule: { interval: string };
      }>;
    };
    expect(dependabot.updates.map((update) => update['package-ecosystem'])).toContain('npm');
    expect(dependabot.updates).toContainEqual({
      'package-ecosystem': 'github-actions',
      directory: '/',
      schedule: { interval: 'monthly' },
    });
  });
});

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('image digest handoff', () => {
  let directory: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcphub-image-digest-'));
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it.each([
    [`sha256:${'a'.repeat(64)}`, true],
    ['', false],
    ['sha256:1234', false],
    [`sha256:${'a'.repeat(64)}\nother=value`, false],
    ['$(touch injected)', false],
  ])('validates the exact digest before exposing a signing output: %j', (digest, valid) => {
    const save = workflow.jobs.build.steps.find((step) => step.id === 'save-digest');
    const read = workflow.jobs.attest?.steps.find((step) => step.id === 'digest');
    expect(save?.run).toBeDefined();
    expect(read?.run).toBeDefined();
    const output = path.join(directory, 'output');
    fs.writeFileSync(output, '');
    const env = {
      PATH: '/usr/bin:/bin',
      BASH_ENV: '/dev/null',
      RUNNER_TEMP: directory,
      GITHUB_OUTPUT: output,
      IMAGE_DIGEST: digest,
    };
    expect(spawnSync('/bin/bash', ['-e', '-c', save!.run!], { env, cwd: directory }).status).toBe(
      0,
    );
    const result = spawnSync('/bin/bash', ['-e', '-c', read!.run!], { env, cwd: directory });
    expect(result.status).toBe(valid ? 0 : 1);
    expect(fs.readFileSync(output, 'utf8')).toBe(valid ? `digest=${digest}\n` : '');
    expect(fs.existsSync(path.join(directory, 'injected'))).toBe(false);
  });
});
