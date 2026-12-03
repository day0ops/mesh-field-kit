// test/lib/runbook-adapters/env.test.js
import { test, expect } from 'bun:test';
import { EnvAdapter } from '../../../src/lib/runbook-adapters/env.js';

const mockSelection = {
  profile: { metadata: { name: 'test-profile' } },
  infraProfile: { spec: { name: 'maple' } },
  environment: { spec: {} },
};

const mockVars = [
  { name: 'ENTERPRISE_ISTIO_LICENSE', description: 'License key', required: true },
  { name: 'AWS_PROFILE', description: 'AWS profile', required: true },
  { name: 'GRAFANA_HOSTNAME', description: 'Grafana hostname', required: false },
];

const mockExports = [
  { name: 'AWS_REGION', value: 'ap-southeast-1', comment: 'AWS region' },
  { name: 'CILIUM_VERSION', value: '1.19.4', comment: 'Cilium version' },
];

test('EnvAdapter.envVars returns empty array', () => {
  const adapter = new EnvAdapter();
  expect(adapter.envVars(mockSelection)).toEqual([]);
});

test('EnvAdapter.envExports returns empty array', () => {
  const adapter = new EnvAdapter();
  expect(adapter.envExports(mockSelection)).toEqual([]);
});

test('EnvAdapter.generate produces markdown table with all vars', () => {
  const adapter = new EnvAdapter();
  const md = adapter.generate(1, mockSelection, mockVars, mockExports);
  expect(md).toContain('## Lab 1');
  expect(md).toContain('ENTERPRISE_ISTIO_LICENSE');
  expect(md).toContain('AWS_PROFILE');
  expect(md).toContain('GRAFANA_HOSTNAME');
  expect(md).toContain('Yes');
  expect(md).toContain('No');
});

test('EnvAdapter.generate includes collapsible export block', () => {
  const adapter = new EnvAdapter();
  const md = adapter.generate(1, mockSelection, mockVars, mockExports);
  expect(md).toContain('<details>');
  expect(md).toContain('export AWS_REGION="ap-southeast-1"');
  expect(md).toContain('export CILIUM_VERSION="1.19.4"');
  expect(md).toContain('# AWS region');
});

test('EnvAdapter dedup logic: first-occurrence wins', () => {
  const vars = [
    { name: 'KEY', description: 'first', required: true },
    { name: 'KEY', description: 'second', required: false },
  ];
  const seen = new Set();
  const deduped = vars.filter(v => {
    if (seen.has(v.name)) return false;
    seen.add(v.name);
    return true;
  });
  expect(deduped).toHaveLength(1);
  expect(deduped[0].description).toBe('first');
});

test('EnvAdapter export block lists required credentials as empty exports', () => {
  const md = new EnvAdapter().generate(1, mockSelection, mockVars, mockExports);
  const block = md.split('<summary>')[1];
  expect(block).toContain(
    '# Credentials\nexport ENTERPRISE_ISTIO_LICENSE=""\nexport AWS_PROFILE=""'
  );
});

test('EnvAdapter export block comments out optional credentials', () => {
  const md = new EnvAdapter().generate(1, mockSelection, mockVars, mockExports);
  const block = md.split('<summary>')[1];
  expect(block).toContain('# Optional credentials\n# export GRAFANA_HOSTNAME=""');
  expect(block).not.toMatch(/^export GRAFANA_HOSTNAME/m);
});

test('EnvAdapter export block does not duplicate a var that also has a computed export', () => {
  const vars = [{ name: 'AWS_REGION', description: 'r', required: true }];
  const md = new EnvAdapter().generate(1, mockSelection, vars, mockExports);
  expect(md.match(/export AWS_REGION=/g)).toHaveLength(1);
});

test('EnvAdapter export block separates reader-supplied values from computed ones', () => {
  const exports = [
    {
      name: 'ACME_EMAIL',
      value: '<your-email@example.com>',
      comment: 'ACME email',
      required: true,
    },
    ...mockExports,
  ];
  const md = new EnvAdapter().generate(1, mockSelection, [], exports);
  const block = md.split('<summary>')[1];
  expect(block).toContain(
    '# Replace these with your own values\n# ACME email\nexport ACME_EMAIL="<your-email@example.com>"'
  );
  expect(block.indexOf('ACME_EMAIL')).toBeLessThan(block.indexOf('AWS_REGION'));
  expect(md).toContain('| `ACME_EMAIL` | `<your-email@example.com>` | ACME email | Yes |');
});
