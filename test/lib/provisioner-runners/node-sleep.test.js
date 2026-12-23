import { test, expect, describe, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CommandRunner } from '../../../src/lib/common.js';
import { TerraformCloudRunner } from '../../../src/lib/provisioner-runners/terraform-cloud.js';

const SCHEDULE = {
  enable_node_sleep_schedule: true,
  node_sleep_cron: '30 18 * * MON-FRI',
  node_wake_cron: '0 8 * * MON-FRI',
  node_sleep_timezone: 'Pacific/Auckland',
};

let dir;
let run;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'node-sleep-test-'));
  writeFileSync(join(dir, 'terraform.tfstate'), '{}');
  run = spyOn(CommandRunner, 'run').mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
});

afterEach(() => {
  run.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

function cluster(name, type, cloud, overrides = {}) {
  return {
    name,
    provisioner: {
      type,
      cloud,
      owner: 'test-owner',
      aws_profile: 'test-profile',
      region: 'ap-southeast-1',
      nodes: { desired: 3, min: 0 },
      ...overrides,
    },
  };
}

function makeRunner(clusters) {
  return new TerraformCloudRunner('test-infra', clusters, {
    outputDir: dir,
    kubeconfigDir: join(dir, 'kubeconfig'),
  });
}

const eastWest = overrides =>
  makeRunner([cluster('east', 'eks', 'eks', overrides), cluster('west', 'eks', 'eks', overrides)]);

const rosaEks = overrides =>
  makeRunner([
    cluster('rosa-cluster', 'eks-rosa', 'rosa', overrides),
    cluster('eks-cluster', 'eks-rosa', 'eks', overrides),
  ]);

function writtenVars(runner) {
  runner.ensureDirectories();
  runner.writeTerraformVars(runner.resolveConfiguration());
  return readFileSync(runner.varFile, 'utf8');
}

/** The [cluster-index, action, ...flags] of every script invocation. */
const scriptCalls = () => run.mock.calls.map(([, args]) => args.slice(1));

describe('node sleep schedule vars', () => {
  test('are omitted when the schedule is not enabled', () => {
    expect(writtenVars(eastWest())).not.toContain('node_sleep');
  });

  test('are written for an eks profile', () => {
    const content = writtenVars(eastWest(SCHEDULE));
    expect(content).toContain('eks_min_nodes = 0');
    expect(content).toContain('enable_node_sleep_schedule = true');
    expect(content).toContain('node_sleep_cron = "30 18 * * MON-FRI"');
    expect(content).toContain('node_wake_cron = "0 8 * * MON-FRI"');
    expect(content).toContain('node_sleep_timezone = "Pacific/Auckland"');
  });

  test('are written for the eks side of a mixed-cloud profile', () => {
    expect(writtenVars(rosaEks(SCHEDULE))).toContain('enable_node_sleep_schedule = true');
  });

  test('require nodes.min: 0', () => {
    const settings = { ...SCHEDULE, nodes: { desired: 3 } };
    expect(() => eastWest(settings).resolveConfiguration()).toThrow(/nodes\.min: 0/);
    expect(() => rosaEks(settings).resolveConfiguration()).toThrow(/nodes\.min: 0/);
  });

  test('are rejected for a provider without support', () => {
    const runner = makeRunner([cluster('east', 'eks-ipv6', 'eks-ipv6', SCHEDULE)]);
    expect(() => runner.resolveConfiguration()).toThrow(/only supported for 'eks'/);
  });
});

describe('nodeSleep', () => {
  test('sleeps every eks cluster by default', async () => {
    await eastWest().nodeSleep('sleep');
    const flags = ['--profile', 'test-profile', '--region', 'ap-southeast-1'];
    expect(scriptCalls()).toEqual([
      ['0', 'sleep', ...flags],
      ['1', 'sleep', ...flags],
    ]);
    expect(run.mock.calls[0][2].env.TF_CLI_ARGS_output).toContain(join(dir, 'terraform.tfstate'));
  });

  test('targets clusters by name', async () => {
    await eastWest().nodeSleep('sleep', { clusterNames: ['west'] });
    expect(scriptCalls().map(args => args[0])).toEqual(['1']);
  });

  test('wakes to the size configured in the profile', async () => {
    await eastWest().nodeSleep('wake', { clusterNames: ['east'], dryRun: true });
    expect(scriptCalls()[0].slice(0, 8)).toEqual([
      '0',
      'wake',
      '--min',
      '0',
      '--max',
      '5',
      '--desired',
      '3',
    ]);
    expect(scriptCalls()[0]).toContain('--dry-run');
  });

  test('indexes eks clusters separately from other clouds in a mixed profile', async () => {
    await rosaEks().nodeSleep('sleep');
    expect(scriptCalls().map(args => args[0])).toEqual(['0']);
  });

  test('rejects unknown and non-eks cluster names', async () => {
    await expect(eastWest().nodeSleep('sleep', { clusterNames: ['north'] })).rejects.toThrow(
      /Unknown cluster.*north.*east, west/
    );
    await expect(rosaEks().nodeSleep('sleep', { clusterNames: ['rosa-cluster'] })).rejects.toThrow(
      /rosa-cluster/
    );
    expect(run).not.toHaveBeenCalled();
  });

  test('rejects a profile with no eks clusters', async () => {
    const runner = makeRunner([cluster('demo', 'eks-ipv6', 'eks-ipv6')]);
    await expect(runner.nodeSleep('sleep')).rejects.toThrow(/only supported for 'eks'/);
  });

  test('rejects when there is no terraform state', async () => {
    rmSync(join(dir, 'terraform.tfstate'));
    await expect(eastWest().nodeSleep('sleep')).rejects.toThrow(/Provision it first/);
  });

  test('rejects sleep when nodes.min is not 0', async () => {
    await expect(eastWest({ nodes: { desired: 3 } }).nodeSleep('sleep')).rejects.toThrow(
      /nodes\.min: 0/
    );
  });

  test('still processes remaining clusters when one fails, then rejects', async () => {
    run.mockRejectedValueOnce(new Error('ASG not found'));
    await expect(eastWest().nodeSleep('sleep')).rejects.toThrow(/east: ASG not found/);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
