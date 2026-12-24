// test/features/observability/tracing-provider.test.js
import { test, expect } from 'bun:test';
import { FeatureManager } from '../../../features/index.js';

const config = { istioVersion: '1.30.5', otlpService: 'traces.telemetry.svc.cluster.local' };
const commands = async (overrides, options) =>
  (await FeatureManager.plan('tracing-provider', { ...config, ...overrides }, options)).map(
    s => s.command
  );

const clusterContexts = [
  { name: 'east', context: 'ctx-east' },
  { name: 'west', context: 'ctx-west' },
];

test('tracing-provider targets every cluster its step names', async () => {
  const deploy = await commands({ clusterContexts });
  expect(deploy).toHaveLength(4);
  expect(deploy.filter(c => c.includes('--kube-context ctx-east upgrade istiod'))).toHaveLength(1);
  expect(deploy.filter(c => c.includes('--kube-context ctx-west upgrade istiod'))).toHaveLength(1);
  expect(deploy.filter(c => c.includes('kubectl --context=ctx-east apply'))).toHaveLength(1);
  expect(deploy.filter(c => c.includes('kubectl --context=ctx-west apply'))).toHaveLength(1);

  const cleanup = await commands({ clusterContexts }, { cleanup: true });
  expect(cleanup).toHaveLength(2);
  expect(cleanup[0]).toContain('--context=ctx-east delete telemetry mesh-tracing');
  expect(cleanup[1]).toContain('--context=ctx-west delete telemetry mesh-tracing');
});

test('tracing-provider still accepts kubeContext, or neither', async () => {
  expect((await commands({ kubeContext: 'ctx-a' }))[0]).toContain('--kube-context ctx-a');
  expect((await commands({}))[0]).toStartWith('helm upgrade istiod');
});
