// test/lib/runbook-adapters/infra.test.js
import { test, expect } from 'bun:test';
import { InfraAdapter } from '../../../src/lib/runbook-adapters/infra.js';

const mockSelection = {
  profile: {
    metadata: { name: 'eks-multi-cluster-peering-with-agw-hub-spoke' },
    spec: { mesh: { gatewayApiVersion: 'v1.4.0' } },
  },
  infraProfile: {
    metadata: { name: 'eks-multi-cluster' },
    spec: { name: 'maple', provider: 'eks', clusters: [{ name: 'east' }, { name: 'west' }] },
  },
  environment: { spec: { aws: { region: 'ap-southeast-1' } } },
};

test('InfraAdapter.envVars returns ENTERPRISE_ISTIO_LICENSE and AWS_PROFILE as required', () => {
  const adapter = new InfraAdapter();
  const vars = adapter.envVars(mockSelection);
  const names = vars.map(v => v.name);
  expect(names).toContain('ENTERPRISE_ISTIO_LICENSE');
  expect(names).toContain('AWS_PROFILE');
  expect(vars.every(v => v.required === true)).toBe(true);
});

test('InfraAdapter.envExports returns AWS_REGION and INFRA_NAME', () => {
  const adapter = new InfraAdapter();
  const exports = adapter.envExports(mockSelection);
  const names = exports.map(e => e.name);
  expect(names).toContain('AWS_REGION');
  expect(names).toContain('INFRA_NAME');
  const region = exports.find(e => e.name === 'AWS_REGION');
  expect(region.value).toBe('ap-southeast-1');
});

test('InfraAdapter.generate produces Lab 0 with prereqs, credentials, terraform, and kubeconfig', () => {
  const adapter = new InfraAdapter();
  const md = adapter.generate(0, mockSelection);
  expect(md).toContain('## Lab 0');
  expect(md).toContain('kubectl');
  expect(md).toContain('helm');
  expect(md).toContain('terraform');
  expect(md).toContain('AWS_PROFILE');
  expect(md).toContain('github.com/day0ops/terraform-cloud-provisioner');
  expect(md).toContain('environments/eks/terraform.tfvars');
  expect(md).toContain('eks_kubeconfig');
});

test('InfraAdapter falls back to the generic tfvars placeholder for eks-rosa', () => {
  const adapter = new InfraAdapter();
  const selection = {
    ...mockSelection,
    infraProfile: {
      metadata: { name: 'rosa-eks-multi-cluster' },
      spec: {
        name: 'rosa-eks',
        provider: 'eks-rosa',
        clusters: [{ name: 'rosa-cluster' }, { name: 'eks-cluster' }],
      },
    },
  };
  const md = adapter.generate(0, selection);
  expect(md).toContain('# Fill in your provider-specific terraform.tfvars');
  expect(md).not.toContain('eks_region');
});

test('InfraAdapter emits the node sleep schedule and on-demand commands for every cluster', () => {
  const settings = {
    nodes: { desired: 3, min: 0 },
    enable_node_sleep_schedule: true,
    node_sleep_cron: '30 18 * * MON-FRI',
  };
  const selection = {
    ...mockSelection,
    infraProfile: {
      ...mockSelection.infraProfile,
      spec: { ...mockSelection.infraProfile.spec, settings },
    },
  };
  const md = new InfraAdapter().generate(0, selection);
  expect(md).toContain('enable_node_sleep_schedule = true');
  expect(md).toContain('node_sleep_cron = "30 18 * * MON-FRI"');
  expect(md).toContain('scripts/eks-node-sleep.sh environments/eks 0 sleep');
  expect(md).toContain('scripts/eks-node-sleep.sh environments/eks 1 sleep');
  expect(md).toContain(
    'scripts/eks-node-sleep.sh environments/eks 1 wake --min 0 --max 5 --desired 3'
  );
});

test('InfraAdapter omits node sleep when nodes.min does not allow it', () => {
  expect(new InfraAdapter().generate(0, mockSelection)).not.toContain('eks-node-sleep');
});

test('InfraAdapter emits the workload storage settings', () => {
  const settings = {
    enable_workload_storage: true,
    workload_storage_ksa_namespace: 'telemetry',
    workload_storage_ksa_name: ['tempo'],
  };
  const { infraProfile } = mockSelection;
  const md = new InfraAdapter().generate(0, {
    ...mockSelection,
    infraProfile: { ...infraProfile, spec: { ...infraProfile.spec, settings } },
  });
  expect(md).toContain('enable_workload_storage = true');
  expect(md).toContain('workload_storage_ksa_name = ["tempo"]');
});
