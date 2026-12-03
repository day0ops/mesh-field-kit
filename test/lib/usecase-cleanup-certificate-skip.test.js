import { test, expect, describe, beforeAll, beforeEach, afterEach, afterAll } from 'bun:test';
import { mkdtempSync } from 'fs';
import { writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { UseCaseManager } from '../../src/lib/usecase.js';
import { Feature, FeatureManager } from '../../src/lib/feature.js';
import { InfraStateManager } from '../../src/lib/infra-state.js';
import { KubernetesHelper } from '../../src/lib/common.js';

class RecordingFeature extends Feature {
  async deploy() {}
  async cleanup() {
    RecordingFeature.cleanedUp.push(this.name);
  }
}
RecordingFeature.cleanedUp = [];

const usecaseYaml =
  `apiVersion: mesh.demo/v1\n` +
  `kind: UseCase\n` +
  `metadata:\n` +
  `  name: cert-skip-test\n` +
  `spec:\n` +
  `  features:\n` +
  `    - name: certificate\n` +
  `      config: { name: cert-skip-test-tls }\n` +
  `    - name: __test-uc-cert-skip-other\n`;

// detectActiveInfra()'s precedence logic scans real infra state on disk - mock it out so
// these tests never depend on (or get polluted by) whatever's actually provisioned.
// getCurrentUseCase() falls back to the ambient kubectl context when no infra state
// exists, so KubernetesHelper.kubectl must be mocked too - otherwise this test depends
// on whatever cluster happens to be reachable from the machine running it.
let originalListInfraProfiles, originalMatchProfilesByKubeContext, originalKubectl;

describe('UseCaseManager.cleanup certificate skip/force', () => {
  let tmpRoot;
  let originalCertificate;

  // The registry is process-wide: stand in for the real certificate feature only for this
  // suite so other test files still see it.
  beforeAll(() => {
    originalCertificate = FeatureManager.get('certificate');
    FeatureManager.register('certificate', RecordingFeature);
    FeatureManager.register('__test-uc-cert-skip-other', RecordingFeature);
  });

  beforeEach(() => {
    RecordingFeature.cleanedUp = [];
    originalListInfraProfiles = InfraStateManager.listInfraProfiles;
    originalMatchProfilesByKubeContext = InfraStateManager.matchProfilesByKubeContext;
    originalKubectl = KubernetesHelper.kubectl;
    InfraStateManager.matchProfilesByKubeContext = async () => ({ kubeContext: null, matches: [] });
    InfraStateManager.listInfraProfiles = async () => [];
    KubernetesHelper.kubectl = async () => ({ exitCode: 0, stdout: '' });
  });

  afterEach(() => {
    InfraStateManager.listInfraProfiles = originalListInfraProfiles;
    InfraStateManager.matchProfilesByKubeContext = originalMatchProfilesByKubeContext;
    KubernetesHelper.kubectl = originalKubectl;
  });

  afterAll(async () => {
    if (originalCertificate) FeatureManager.register('certificate', originalCertificate);
    else FeatureManager.features.delete('certificate');
    FeatureManager.features.delete('__test-uc-cert-skip-other');
    if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
  });

  test('skips the certificate feature by default', async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'uc-cert-skip-'));
    const usecaseFile = join(tmpRoot, 'uc.yaml');
    await writeFile(usecaseFile, usecaseYaml);

    await UseCaseManager.cleanup(usecaseFile);

    expect(RecordingFeature.cleanedUp).toEqual(['__test-uc-cert-skip-other']);
  });

  test('cleans up the certificate feature too when force is set', async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'uc-cert-skip-'));
    const usecaseFile = join(tmpRoot, 'uc.yaml');
    await writeFile(usecaseFile, usecaseYaml);

    await UseCaseManager.cleanup(usecaseFile, { force: true });

    expect(RecordingFeature.cleanedUp).toEqual(['__test-uc-cert-skip-other', 'certificate']);
  });
});
