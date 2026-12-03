import { test, expect } from 'bun:test';
import { UseCaseManager } from '../../src/lib/usecase.js';
import { recordSteps } from '../../src/lib/common.js';

test('loadApplication applies the namespace override to every manifest', async () => {
  const { resources, targetNamespace } = await UseCaseManager.loadApplication(
    'httpbin',
    'custom-ns'
  );
  expect(targetNamespace).toBe('custom-ns');
  expect(resources.every(r => !r.metadata || r.metadata.namespace === 'custom-ns')).toBe(true);
});

test('loadApplication rejects an unknown application', async () => {
  await expect(UseCaseManager.loadApplication('no-such-app')).rejects.toThrow('not found');
});

test('installApplication creates, labels and applies in order', async () => {
  const app = await UseCaseManager.loadApplication('httpbin', 'demo-ns');
  const steps = await recordSteps(() =>
    UseCaseManager.installApplication({ ...app, context: '$EAST_CONTEXT', quiet: true })
  );
  expect(steps.map(s => s.command)).toEqual([
    'kubectl --context=$EAST_CONTEXT create namespace demo-ns --dry-run=client -o yaml | kubectl --context=$EAST_CONTEXT apply -f -',
    'kubectl --context $EAST_CONTEXT label namespace demo-ns istio-injection- istio.io/dataplane-mode=ambient --overwrite',
    'kubectl --context=$EAST_CONTEXT apply -f -',
  ]);
  expect(steps[2].input).toContain('namespace: demo-ns');
});

test('installApplication leaves the namespace unlabeled for dataplane mode none', async () => {
  const app = await UseCaseManager.loadApplication('httpbin');
  const steps = await recordSteps(() =>
    UseCaseManager.installApplication({ ...app, dataplaneMode: 'none', quiet: true })
  );
  expect(steps.some(s => s.command.includes(' label '))).toBe(false);
});

test('removeApplication deletes the manifests idempotently', async () => {
  const app = await UseCaseManager.loadApplication('httpbin');
  const steps = await recordSteps(() => UseCaseManager.removeApplication(app));
  expect(steps).toHaveLength(1);
  expect(steps[0].command).toBe('kubectl  delete -f - --ignore-not-found=true');
});

test('deleteApplicationNamespace refuses a protected namespace', async () => {
  const steps = await recordSteps(() =>
    UseCaseManager.deleteApplicationNamespace('kube-system', null, { quiet: true })
  );
  expect(steps).toEqual([]);
});
