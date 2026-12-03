import { test, expect } from 'bun:test';
import {
  resolveRunbookTemplates,
  vmVarName,
} from '../../../src/lib/runbook-adapters/template-vars.js';

const env = {
  spec: {
    addons: { 'cert-manager': { version: '1.21.2' } },
    dns: { childZone: 'demo', parentZone: { domain: 'example.com' } },
  },
};

test('resolves nested env paths including hyphenated keys', () => {
  expect(resolveRunbookTemplates({ v: '{{env.addons.cert-manager.version}}' }, { env })).toEqual({
    v: '1.21.2',
  });
});

test('resolves several tokens inside one string', () => {
  expect(
    resolveRunbookTemplates('{{env.dns.childZone}}.{{env.dns.parentZone.domain}}', { env })
  ).toBe('demo.example.com');
});

test('resolves cluster.name', () => {
  expect(resolveRunbookTemplates('{{cluster.name}}.local', { clusterName: 'east' })).toBe(
    'east.local'
  );
});

test('maps a cluster context token to the reader context variable', () => {
  expect(resolveRunbookTemplates('{{infra.clusters.east.context}}', { env })).toBe('$EAST_CONTEXT');
});

test('maps vm fields to reader variables', () => {
  expect(resolveRunbookTemplates('{{infra.vms.vm1.publicIp}}', { env })).toBe('${VM1_PUBLIC_IP}');
  expect(vmVarName('vm1', 'sshPrivateKeyPath')).toBe('VM1_SSH_PRIVATE_KEY_PATH');
});

test('leaves other infra tokens intact without warning', () => {
  const log = console.log;
  const logged = [];
  console.log = (...a) => logged.push(a);
  try {
    expect(resolveRunbookTemplates('{{infra.clusters.east.cluster}}', { env })).toBe(
      '{{infra.clusters.east.cluster}}'
    );
  } finally {
    console.log = log;
  }
  expect(logged).toEqual([]);
});

test('returns falsy input as is', () => {
  expect(resolveRunbookTemplates(undefined, { env })).toBeUndefined();
});

test('maps a hyphenated cluster context to a valid shell variable', () => {
  expect(resolveRunbookTemplates('{{infra.clusters.rosa-cluster.context}}', { env })).toBe(
    '$ROSA_CLUSTER_CONTEXT'
  );
});
