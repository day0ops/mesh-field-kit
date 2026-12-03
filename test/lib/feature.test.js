// test/lib/feature.test.js
import { test, expect } from 'bun:test';
import { Feature } from '../../src/lib/feature.js';
import { CommandRunner, KubernetesHelper } from '../../src/lib/common.js';

function withMockedKubectl(fn) {
  const originalExec = CommandRunner.exec;
  const originalKubectl = KubernetesHelper.kubectl;
  const kubectlCalls = [];
  CommandRunner.exec = async () => ({ stdout: '', stderr: '' });
  KubernetesHelper.kubectl = async args => {
    kubectlCalls.push(args);
    return { stdout: '' };
  };
  return fn(kubectlCalls).finally(() => {
    CommandRunner.exec = originalExec;
    KubernetesHelper.kubectl = originalKubectl;
  });
}

test('ensureNamespace defaults to ambient and logs the label claim', async () => {
  await withMockedKubectl(async kubectlCalls => {
    const logs = [];
    const feature = new Feature('test-feature', {});
    feature.log = msg => logs.push(msg);

    await feature.ensureNamespace('test-ns');

    const labelCall = kubectlCalls.find(args => args.includes('label'));
    expect(labelCall).toBeDefined();
    expect(labelCall).toContain('istio.io/dataplane-mode=ambient');
    expect(logs).toContain("Namespace 'test-ns' labeled for ambient mode");
  });
});

test("ensureNamespace with dataplaneMode 'none' skips labeling and logs accurately", async () => {
  await withMockedKubectl(async kubectlCalls => {
    const logs = [];
    const feature = new Feature('test-feature', {});
    feature.log = msg => logs.push(msg);

    await feature.ensureNamespace('test-ns', null, 'none');

    const labelCall = kubectlCalls.find(args => args.includes('label'));
    expect(labelCall).toBeUndefined();
    expect(logs).toContain("Namespace 'test-ns' left unlabeled (dataplane mode 'none')");
    expect(logs.some(msg => msg.includes('labeled for'))).toBe(false);
  });
});

test('Feature.envVars defaults to no env vars', () => {
  expect(new Feature('test-feature', {}).envVars()).toEqual([]);
});

test('FeatureManager.envVars returns [] for an unregistered feature', async () => {
  const { FeatureManager } = await import('../../src/lib/feature.js');
  expect(FeatureManager.envVars('__not-registered__')).toEqual([]);
});

test('FeatureManager.envVars reads the registered feature with its step config', async () => {
  const { FeatureManager } = await import('../../src/lib/feature.js');
  class NeedsKey extends Feature {
    envVars() {
      return [{ name: this.config.keyVar, required: true, description: 'key' }];
    }
  }
  FeatureManager.register('__needs-key__', NeedsKey);
  try {
    expect(FeatureManager.envVars('__needs-key__', { keyVar: 'MY_KEY' })).toEqual([
      { name: 'MY_KEY', required: true, description: 'key' },
    ]);
  } finally {
    FeatureManager.features.delete('__needs-key__');
  }
});

test('FeatureManager.plan records a feature deploy as a manifest step without applying it', async () => {
  const { FeatureManager } = await import('../../src/lib/feature.js');
  class Plain extends Feature {
    async deploy() {
      await this.ensureNamespace('demo', '$EAST_CONTEXT');
      await this.applyResource({ kind: 'ConfigMap', metadata: { name: 'x' } }, '$EAST_CONTEXT');
    }
    async cleanup() {
      await this.deleteResource('configmap', 'x', 'demo', '$EAST_CONTEXT');
    }
  }
  FeatureManager.register('__plain__', Plain);
  try {
    const deploy = await FeatureManager.plan('__plain__');
    expect(deploy.map(s => s.command)).toEqual([
      'kubectl --context=$EAST_CONTEXT create namespace demo --dry-run=client -o yaml | kubectl --context=$EAST_CONTEXT apply -f -',
      'kubectl --context $EAST_CONTEXT label namespace demo istio-injection- istio.io/dataplane-mode=ambient --overwrite',
      'kubectl --context=$EAST_CONTEXT apply -f -',
    ]);
    expect(deploy[2].input).toContain('kind: ConfigMap');

    const cleanup = await FeatureManager.plan('__plain__', {}, { cleanup: true });
    expect(cleanup.map(s => s.command)).toEqual([
      'kubectl --context=$EAST_CONTEXT delete configmap x -n demo --ignore-not-found=true',
    ]);
  } finally {
    FeatureManager.features.delete('__plain__');
  }
});

test('FeatureManager.plan uses the use case default namespace and validates the config', async () => {
  const { FeatureManager } = await import('../../src/lib/feature.js');
  class NeedsName extends Feature {
    validate() {
      if (!this.config.name) throw new Error('name is required');
      return true;
    }
    async deploy() {
      await this.applyResource({ kind: 'ConfigMap', metadata: { namespace: this.namespace } });
    }
  }
  FeatureManager.register('__needs-name__', NeedsName);
  try {
    const [step] = await FeatureManager.plan('__needs-name__', { name: 'x' }, { namespace: 'ns1' });
    expect(step.input).toContain('namespace: ns1');
    await expect(FeatureManager.plan('__needs-name__')).rejects.toThrow('name is required');
  } finally {
    FeatureManager.features.delete('__needs-name__');
  }
});

test('FeatureManager.plan rejects an unregistered feature', async () => {
  const { FeatureManager } = await import('../../src/lib/feature.js');
  await expect(FeatureManager.plan('__nope__')).rejects.toThrow("'__nope__' is not registered");
});
