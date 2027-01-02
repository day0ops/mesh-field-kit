import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync } from 'fs';
import { mkdir, writeFile, rm } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import yaml from 'js-yaml';
import { UseCaseManager } from '../../src/lib/usecase.js';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { InfraStateManager } from '../../src/lib/infra-state.js';
import { KubernetesHelper } from '../../src/lib/common.js';

const FEATURE = '__test-uc-tracking';
const NAME = 'single-cluster/demo/one';

let calls;

class RecordingFeature extends Feature {
  async deploy() {
    calls.push('deploy');
  }
  async cleanup() {
    calls.push('cleanup');
  }
}

const usecase = name =>
  yaml.dump({
    apiVersion: 'mesh.demo/v1',
    kind: 'UseCase',
    metadata: { name },
    spec: { features: [{ name: FEATURE }] },
  });

describe('use case tracking across checkouts', () => {
  const original = {
    listInfraProfiles: InfraStateManager.listInfraProfiles,
    matchProfilesByKubeContext: InfraStateManager.matchProfilesByKubeContext,
    kubectl: KubernetesHelper.kubectl,
    applyYaml: KubernetesHelper.applyYaml,
    dir: UseCaseManager.USECASES_DIR,
  };
  let root;
  let tracked;

  // Writes a use case into a checkout and returns its path.
  const addUsecase = async (checkout, name) => {
    const file = join(root, checkout, 'config', 'usecases', `${name}.yaml`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, usecase(name.split('/').pop()));
    return file;
  };
  const useCheckout = checkout => {
    UseCaseManager.USECASES_DIR = join(root, checkout, 'config', 'usecases');
  };
  const deploy = name => UseCaseManager.deploy(name, { interactive: false, diagrams: false });

  beforeEach(async () => {
    calls = [];
    tracked = '';
    root = mkdtempSync(join(tmpdir(), 'uc-tracking-'));
    FeatureManager.register(FEATURE, RecordingFeature);
    InfraStateManager.matchProfilesByKubeContext = async () => ({ kubeContext: null, matches: [] });
    InfraStateManager.listInfraProfiles = async () => [];
    KubernetesHelper.kubectl = async args => {
      if (args.includes('delete') && args.includes('configmap')) tracked = '';
      return { exitCode: 0, stdout: args.includes('get') ? tracked : '' };
    };
    KubernetesHelper.applyYaml = async content => {
      tracked = yaml.load(content).data?.usecase ?? tracked;
    };
    await addUsecase('a', NAME);
    await addUsecase('b', NAME);
    useCheckout('a');
  });

  afterEach(async () => {
    Object.assign(InfraStateManager, {
      listInfraProfiles: original.listInfraProfiles,
      matchProfilesByKubeContext: original.matchProfilesByKubeContext,
    });
    Object.assign(KubernetesHelper, { kubectl: original.kubectl, applyYaml: original.applyYaml });
    UseCaseManager.USECASES_DIR = original.dir;
    FeatureManager.features.delete(FEATURE);
    await rm(root, { recursive: true, force: true });
  });

  test('deploying the same use case from another checkout does not remove it first', async () => {
    await deploy(NAME);
    useCheckout('b');
    await deploy(NAME);
    expect(calls).toEqual(['deploy', 'deploy']);
  });

  test('cleaning up from another checkout clears the record', async () => {
    await deploy(NAME);
    useCheckout('b');
    await UseCaseManager.cleanup(NAME);
    expect(tracked).toBe('');
  });

  test('a path recorded by an older version in a deleted checkout still matches', async () => {
    tracked = `/gone/config/usecases/${NAME}.yaml`;
    await deploy(NAME);
    expect(calls).toEqual(['deploy']);
  });

  test('a different use case is still removed first', async () => {
    await addUsecase('a', 'single-cluster/demo/two');
    await deploy('single-cluster/demo/two');
    await deploy(NAME);
    expect(calls).toEqual(['deploy', 'cleanup', 'deploy']);
  });

  test('a use case file outside the checkout keeps its full path', async () => {
    const file = join(root, 'own.yaml');
    await writeFile(file, usecase('own'));
    await deploy(file);
    await deploy(file);
    expect(tracked).toBe(file);
    expect(calls).toEqual(['deploy', 'deploy']);
  });
});
