// test/lib/runbook-adapters/usecase.test.js
import { test, expect } from 'bun:test';
import {
  UseCaseAdapter,
  formatDescription,
  usecaseName,
} from '../../../src/lib/runbook-adapters/usecase.js';

const mockUsecase = {
  metadata: { name: 'zero-trust-l4', description: 'Enforce zero-trust L4 authorization.' },
  spec: {
    features: [
      { name: 'deny-all-policy', description: 'Deny all traffic by default', config: {} },
      { name: 'authorization-policy', description: 'Allow specific workloads', config: {} },
    ],
  },
};

test('usecaseName humanizes the metadata name', () => {
  expect(usecaseName(mockUsecase)).toBe('Zero Trust L4');
});

test('UseCaseAdapter.generateCleanupSections returns empty array when no usecases', () => {
  const adapter = new UseCaseAdapter();
  expect(adapter.generateCleanupSections(9, { usecases: [] }, 1)).toEqual([]);
});

test('UseCaseAdapter.generateCleanupSections emits reverse-order Delete Features section', () => {
  const adapter = new UseCaseAdapter();
  const sections = adapter.generateCleanupSections(9, { usecases: [mockUsecase] }, 3);
  expect(sections).toHaveLength(1);
  const md = sections[0];
  expect(md).toContain('### Lab 9.3 — Zero Trust L4 Cleanup');
  expect(md).toContain('Remove the features in reverse order of creation:');
  // authorization-policy (created last) appears before deny-all-policy after reversing
  expect(md.indexOf('authorization-policy')).toBeLessThan(md.indexOf('deny-all-policy'));
});

test('UseCaseAdapter.envVars lists the env vars the selected features read', () => {
  const usecase = {
    metadata: { name: 'vm' },
    spec: { features: [{ name: 'vm-integration', config: {} }] },
  };
  const names = new UseCaseAdapter().envVars({ usecases: [usecase] }).map(v => v.name);
  expect(names).toEqual(['ISTIO_IMAGE', 'ISTIO_REPO']);
});

test('UseCaseAdapter.envVars is empty when no feature reads the environment', () => {
  expect(new UseCaseAdapter().envVars({ usecases: [mockUsecase] })).toEqual([]);
  expect(new UseCaseAdapter().envVars({})).toEqual([]);
});

test('use case sections add no headings beyond the lab title, so anchors stay unique', async () => {
  const adapter = new UseCaseAdapter();
  const usecase = {
    ...mockUsecase,
    spec: { ...mockUsecase.spec, requires: { applications: [{ name: 'bookinfo' }] } },
  };
  const selection = { usecases: [usecase, usecase] };
  const lab = await adapter.generate(8, selection);
  const cleanup = adapter.generateCleanupSections(9, selection, 1).join('\n');
  const headings = [...lab.matchAll(/^#{2,4} .+$/gm), ...cleanup.matchAll(/^#{2,4} .+$/gm)];
  expect(headings.every(h => /^(##|###) Lab \d/.test(h[0]))).toBe(true);
});

test('formatDescription keeps a list and a closing paragraph apart from the lead paragraph', () => {
  const md = formatDescription('Lead text.\n- one\n- two\nClosing text.');
  expect(md).toBe('Lead text.\n\n- one\n- two\n\nClosing text.');
});

test('formatDescription leaves bullet continuation lines inside their item', () => {
  expect(formatDescription('Lead.\n- one\n  more\n- two')).toBe('Lead.\n\n- one\n  more\n- two');
});

test('formatDescription wraps env vars, paths and label keys in code', () => {
  const md = formatDescription(
    'Set ENABLE_X=true, label solo.io/service-scope=global, see /api/<service>.'
  );
  expect(md).toContain('`ENABLE_X=true`');
  expect(md).toContain('`solo.io/service-scope=global`');
  expect(md).toContain('`/api/<service>`');
});

test('formatDescription shows the cluster name template as a placeholder', () => {
  expect(formatDescription('domain "{{cluster.name}}.local"')).toContain('`<cluster-name>.local`');
});

test('lab heading uses the use case name and the description opens the body', async () => {
  const md = await new UseCaseAdapter().generate(8, { usecases: [mockUsecase] });
  expect(md).toContain('### Lab 8.1 — Zero Trust L4\n\nEnforce zero-trust L4 authorization.');
});
