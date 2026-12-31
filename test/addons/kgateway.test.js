import { test, expect } from 'bun:test';
import { KgatewayFeature } from '../../addons/kgateway/index.js';
import { generate } from '../../addons/kgateway/runbook.js';
import { recordSteps } from '../../src/lib/common.js';

const SETTING = '--set waypoint.enabled=true';

async function controllerInstall(config) {
  const feature = new KgatewayFeature('kgateway', { dryRun: true, ...config });
  // waitForDeployment polls, which a recording answers at once.
  const steps = await recordSteps(() => feature.deploy());
  return steps.map(s => s.command).find(c => c.includes('charts/kgateway -n'));
}

const runbook = config => generate(1, { name: 'kgateway', config }, 'east', {}, { spec: {} });

test('ingressUseWaypoint turns on the chart’s waypoint integration', async () => {
  expect(await controllerInstall({ ingressUseWaypoint: true })).toContain(SETTING);
  expect(await runbook({ ingressUseWaypoint: true })).toContain(SETTING);
});

test.each([{}, { ambientEnabled: true }, { ingressUseWaypoint: false }])(
  'the waypoint integration stays off with %j',
  async config => {
    expect(await controllerInstall(config)).not.toContain('waypoint');
    expect(await runbook(config)).not.toContain('waypoint');
  }
);
