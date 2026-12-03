// test/lib/runbook-adapters/usecase.test.js
import { test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import {
  UseCaseAdapter,
  formatDescription,
  usecaseName,
} from '../../../src/lib/runbook-adapters/usecase.js';

const denyAll = {
  name: 'deny-all-policy',
  description: 'Deny all traffic',
  config: { namespace: 'bookinfo' },
};
const allow = {
  name: 'authorization-policy',
  description: 'Allow the gateway',
  config: { namespace: 'bookinfo', policyName: 'allow-gw', rules: [{ from: [] }] },
};

const mockUsecase = {
  metadata: { name: 'zero-trust-l4', description: 'Enforce zero-trust L4 authorization.' },
  spec: {
    requires: { applications: [{ name: 'bookinfo', namespace: 'bookinfo' }] },
    features: [denyAll, allow],
  },
};

const singleCluster = {
  usecases: [mockUsecase],
  environment: { spec: {} },
  infraProfile: { spec: { clusters: [{ name: 'demo' }] } },
};

const bash = block => spawnSync('bash', ['-n'], { input: block, encoding: 'utf8' });
const blocks = md => [...md.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]);

test('usecaseName humanizes the metadata name', () => {
  expect(usecaseName(mockUsecase)).toBe('Zero Trust L4');
});

test('generate opens with the use case name and its description', async () => {
  const md = await new UseCaseAdapter().generate(8, singleCluster);
  expect(md).toContain('### Lab 8.1 — Zero Trust L4\n\nEnforce zero-trust L4 authorization.');
});

test('generate deploys the application with its namespace, label and manifests', async () => {
  const md = await new UseCaseAdapter().generate(8, singleCluster);
  expect(md).toContain(
    'kubectl create namespace bookinfo --dry-run=client -o yaml | kubectl apply -f -'
  );
  expect(md).toContain(
    'kubectl label namespace bookinfo istio-injection- istio.io/dataplane-mode=ambient --overwrite'
  );
  expect(md).toContain('kubectl apply -f - <<EOF\napiVersion: v1\nkind: ServiceAccount');
});

test('generate renders each feature as the manifest it applies, in order', async () => {
  const md = await new UseCaseAdapter().generate(8, singleCluster);
  expect(md).toContain('**Deny all traffic** (`deny-all-policy`)');
  expect(md).toContain('kind: AuthorizationPolicy');
  expect(md.indexOf('deny-all-policy')).toBeLessThan(md.indexOf('authorization-policy'));
});

test('generate has a bash-valid block for every command', async () => {
  const md = await new UseCaseAdapter().generate(8, singleCluster);
  expect(blocks(md).length).toBeGreaterThan(0);
  for (const block of blocks(md)) expect(bash(block).status).toBe(0);
});

test('generate targets the clusters a feature names and labels each block', async () => {
  const multi = {
    ...singleCluster,
    infraProfile: { spec: { clusters: [{ name: 'east' }, { name: 'west' }] } },
    usecases: [
      {
        ...mockUsecase,
        spec: {
          features: [{ ...denyAll, clusters: [{ name: 'east' }, { name: 'west' }] }],
        },
      },
    ],
  };
  const md = await new UseCaseAdapter().generate(8, multi);
  expect(md).toContain('On **east**:');
  expect(md).toContain('On **west**:');
  expect(md).toContain('kubectl --context=$EAST_CONTEXT apply -f - <<EOF');
  expect(md).toContain('kubectl --context=$WEST_CONTEXT apply -f - <<EOF');
});

test('generate shows feature notes as a note', async () => {
  const withNote = {
    ...singleCluster,
    usecases: [
      { ...mockUsecase, spec: { features: [{ ...denyAll, notes: ['Run with --flag first'] }] } },
    ],
  };
  const md = await new UseCaseAdapter().generate(8, withNote);
  expect(md).toContain('> **Note:** Run with `--flag` first');
});

test('generate ends a use case with its tests', async () => {
  const tested = {
    ...singleCluster,
    usecases: [
      {
        ...mockUsecase,
        spec: {
          features: [denyAll],
          tests: [{ name: 'blocked', steps: [{ action: 'exec', command: 'echo hi' }] }],
        },
      },
    ],
  };
  const md = await new UseCaseAdapter().generate(8, tested);
  expect(md.indexOf('deny-all-policy')).toBeLessThan(md.indexOf('**Test it**'));
  expect(md).toContain('**Blocked**');
});

test('generate points a single-cluster profile at its context once, up front', async () => {
  const md = await new UseCaseAdapter().generate(8, singleCluster);
  expect(md).toContain('kubectl config use-context "$DEMO_CONTEXT"');
  expect(md.match(/use-context/g)).toHaveLength(1);
});

test('contextNote is empty for a multi-cluster profile and when nothing is selected', () => {
  const adapter = new UseCaseAdapter();
  expect(
    adapter.contextNote({ ...singleCluster, infraProfile: { spec: { clusters: [{}, {}] } } })
  ).toBe('');
  expect(adapter.contextNote({ ...singleCluster, usecases: [] })).toBe('');
});

test('generate returns nothing when no use case is selected', async () => {
  expect(await new UseCaseAdapter().generate(8, { usecases: [] })).toBe('');
});

test('generateCleanupSections returns an empty array when no usecases', async () => {
  expect(await new UseCaseAdapter().generateCleanupSections(9, { usecases: [] }, 1)).toEqual([]);
});

test('cleanup removes features in reverse order, then the application and its namespace', async () => {
  const [md] = await new UseCaseAdapter().generateCleanupSections(9, singleCluster, 3);
  expect(md).toContain('### Lab 9.3 — Zero Trust L4 Cleanup');
  expect(md).toContain('Remove the features in reverse order of creation:');
  expect(md.indexOf('allow-gw')).toBeLessThan(md.indexOf('deny-all'));
  expect(md).toContain(
    'kubectl delete authorizationpolicy allow-gw -n bookinfo --ignore-not-found=true'
  );
  expect(md).toContain('kubectl delete -f - --ignore-not-found=true <<EOF');
  expect(md).toContain('kubectl delete namespace bookinfo --ignore-not-found=true');
  for (const block of blocks(md)) expect(bash(block).status).toBe(0);
});

test('cleanup says when a feature leaves nothing behind', async () => {
  const inspect = {
    ...singleCluster,
    usecases: [
      {
        metadata: { name: 'x' },
        spec: { features: [{ name: 'istiod-metrics', config: {} }] },
      },
    ],
  };
  const [md] = await new UseCaseAdapter().generateCleanupSections(9, inspect, 1);
  expect(md).toContain('_Nothing to remove._');
});

test('cleanup notes that the CLI keeps certificates unless forced', async () => {
  const cert = {
    ...singleCluster,
    usecases: [
      {
        metadata: { name: 'x' },
        spec: {
          features: [
            {
              name: 'certificate',
              config: { secretName: 'tls', namespace: 'demo', hostname: 'h.example.com' },
            },
          ],
        },
      },
    ],
  };
  const [md] = await new UseCaseAdapter().generateCleanupSections(9, cert, 1);
  expect(md).toContain('keeps this certificate unless cleanup is forced');
  expect(md).toContain('kubectl delete certificate tls -n demo');
});

test('a manifest heredoc expands reader variables', async () => {
  const withVar = {
    ...singleCluster,
    environment: { spec: { domains: { app: { main: 'app.${DNS_PARENT_DOMAIN}' } } } },
    usecases: [
      {
        metadata: { name: 'x' },
        spec: {
          features: [
            {
              name: 'gateway',
              config: {
                gatewayName: 'gw',
                namespace: 'demo',
                gateway: {
                  listeners: [{ name: 'http', port: 80, hostname: '{{env.domains.app.main}}' }],
                },
              },
            },
          ],
        },
      },
    ],
  };
  const md = await new UseCaseAdapter().generate(8, withVar);
  const block = blocks(md).find(b => b.includes('kind: Gateway'));
  const body = block.split('<<EOF\n')[1].split('\nEOF')[0];
  const out = spawnSync('bash', ['-c', `cat <<EOF\n${body}\nEOF`], {
    env: { DNS_PARENT_DOMAIN: 'example.com' },
    encoding: 'utf8',
  });
  expect(out.stdout).toContain('hostname: app.example.com');
});

test('use case sections add no headings beyond the lab title, so anchors stay unique', async () => {
  const adapter = new UseCaseAdapter();
  const selection = { ...singleCluster, usecases: [mockUsecase, mockUsecase] };
  const lab = await adapter.generate(8, selection);
  const cleanup = (await adapter.generateCleanupSections(9, selection, 1)).join('\n');
  const headings = [...lab.matchAll(/^#{2,4} .+$/gm), ...cleanup.matchAll(/^#{2,4} .+$/gm)];
  expect(headings.every(h => /^(##|###) Lab \d/.test(h[0]))).toBe(true);
});

test('envVars lists the env vars the selected features read', () => {
  const usecase = {
    metadata: { name: 'vm' },
    spec: { features: [{ name: 'vm-integration', config: {} }] },
  };
  const names = new UseCaseAdapter().envVars({ usecases: [usecase] }).map(v => v.name);
  expect(names).toEqual(['ISTIO_IMAGE', 'ISTIO_REPO']);
});

test('envVars is empty when no feature reads the environment', () => {
  expect(new UseCaseAdapter().envVars({ usecases: [mockUsecase] })).toEqual([]);
  expect(new UseCaseAdapter().envVars({})).toEqual([]);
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
