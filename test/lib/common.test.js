import { test, expect } from 'bun:test';
import {
  nlbSourceRangeAnnotations,
  KubernetesHelper,
  CommandRunner,
  recordSteps,
  Logger,
} from '../../src/lib/common.js';

test('nlbSourceRangeAnnotations returns base NLB annotations with no source ranges', () => {
  const result = nlbSourceRangeAnnotations(null);
  expect(result).toEqual({
    'service.beta.kubernetes.io/aws-load-balancer-type': 'external',
    'service.beta.kubernetes.io/aws-load-balancer-nlb-target-type': 'ip',
    'service.beta.kubernetes.io/aws-load-balancer-scheme': 'internet-facing',
    'service.beta.kubernetes.io/aws-load-balancer-target-group-attributes':
      'preserve_client_ip.enabled=true',
  });
});

test('nlbSourceRangeAnnotations adds load-balancer-source-ranges (no aws- prefix) when given a single CIDR', () => {
  const result = nlbSourceRangeAnnotations('165.99.148.61/32');
  expect(result['service.beta.kubernetes.io/load-balancer-source-ranges']).toBe('165.99.148.61/32');
});

test('nlbSourceRangeAnnotations joins multiple CIDRs with commas', () => {
  const result = nlbSourceRangeAnnotations(['165.99.148.61/32', '64.226.138.86/32']);
  expect(result['service.beta.kubernetes.io/load-balancer-source-ranges']).toBe(
    '165.99.148.61/32,64.226.138.86/32'
  );
});

test('nlbSourceRangeAnnotations flattens nested arrays and drops falsy entries', () => {
  const result = nlbSourceRangeAnnotations([['165.99.148.61/32', null], '64.226.138.86/32']);
  expect(result['service.beta.kubernetes.io/load-balancer-source-ranges']).toBe(
    '165.99.148.61/32,64.226.138.86/32'
  );
});

test('nlbSourceRangeAnnotations omits the source-ranges key entirely when all entries are falsy', () => {
  const result = nlbSourceRangeAnnotations([null, undefined, false]);
  expect(result['service.beta.kubernetes.io/load-balancer-source-ranges']).toBeUndefined();
});

test('nlbSourceRangeAnnotations targetType instance omits the ip-mode-only target-group-attributes annotation', () => {
  const result = nlbSourceRangeAnnotations('165.99.148.61/32', { targetType: 'instance' });
  expect(result).toEqual({
    'service.beta.kubernetes.io/aws-load-balancer-type': 'external',
    'service.beta.kubernetes.io/aws-load-balancer-nlb-target-type': 'instance',
    'service.beta.kubernetes.io/aws-load-balancer-scheme': 'internet-facing',
    'service.beta.kubernetes.io/load-balancer-source-ranges': '165.99.148.61/32',
  });
});

test('labelNamespaceForDataplaneMode resolves without error for mode "none" and does not call kubectl', async () => {
  let kubectlCalled = false;
  const originalKubectl = KubernetesHelper.kubectl;
  KubernetesHelper.kubectl = async (...args) => {
    kubectlCalled = true;
    return originalKubectl(...args);
  };
  try {
    await KubernetesHelper.labelNamespaceForDataplaneMode('test-ns', 'none', null, { quiet: true });
    expect(kubectlCalled).toBe(false);
  } finally {
    KubernetesHelper.kubectl = originalKubectl;
  }
});

test('labelNamespaceForDataplaneMode still rejects an unknown mode', async () => {
  await expect(
    KubernetesHelper.labelNamespaceForDataplaneMode('test-ns', 'bogus', null, { quiet: true })
  ).rejects.toThrow("Invalid dataplane mode 'bogus'. Must be 'ambient', 'sidecar', or 'none'");
});

test('recordSteps records shell commands in order without running them', async () => {
  const steps = await recordSteps(async () => {
    await CommandRunner.exec('touch /nonexistent-dir/should-not-run');
    await CommandRunner.exec('echo second');
  });
  expect(steps).toEqual([
    { command: 'touch /nonexistent-dir/should-not-run' },
    { command: 'echo second' },
  ]);
});

test('recordSteps records argv commands as a quoted shell line and keeps shell variables bare', async () => {
  const steps = await recordSteps(async () => {
    await KubernetesHelper.kubectl(['--context', '$EAST_CONTEXT', 'get', 'cm', 'a b', "it's"]);
  });
  expect(steps).toEqual([{ command: "kubectl --context $EAST_CONTEXT get cm 'a b' 'it'\\''s'" }]);
});

test('recordSteps captures stdin as the step input', async () => {
  const steps = await recordSteps(async () => {
    await CommandRunner.exec('kubectl apply -f -', { input: 'kind: A' });
  });
  expect(steps).toEqual([{ command: 'kubectl apply -f -', input: 'kind: A' }]);
});

test('recorded commands return an empty successful result', async () => {
  await recordSteps(async () => {
    const result = await CommandRunner.exec('false');
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(0);
  });
});

test('recordings do not leak between concurrent scopes', async () => {
  const [a, b] = await Promise.all([
    recordSteps(async () => {
      await new Promise(r => setTimeout(r, 5));
      await CommandRunner.exec('echo a');
    }),
    recordSteps(async () => {
      await CommandRunner.exec('echo b');
    }),
  ]);
  expect(a).toEqual([{ command: 'echo a' }]);
  expect(b).toEqual([{ command: 'echo b' }]);
});

test('recordSteps mutes progress logging', async () => {
  const log = console.log;
  const printed = [];
  console.log = (...a) => printed.push(a);
  try {
    await recordSteps(async () => Logger.info('quiet'));
    Logger.info('loud');
  } finally {
    console.log = log;
  }
  expect(printed).toHaveLength(1);
});
