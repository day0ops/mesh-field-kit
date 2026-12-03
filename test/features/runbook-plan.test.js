import { test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { FeatureManager } from '../../features/index.js';

const plan = (name, config, options) => FeatureManager.plan(name, config, options);
const commands = steps => steps.map(s => s.command);
const syntaxOk = steps =>
  steps.every(s => spawnSync('bash', ['-n'], { input: s.command, encoding: 'utf8' }).status === 0);

const east = [{ name: 'east', context: '$EAST_CONTEXT' }];

test('certificate waits with kubectl wait instead of polling', async () => {
  const steps = await plan('certificate', { secretName: 'tls', namespace: 'demo', hostname: 'h' });
  expect(commands(steps)).toEqual([
    'kubectl  apply -f -',
    'kubectl wait certificate/tls -n demo --for=condition=Ready --timeout=120s',
  ]);
});

test('ingress-httproute plans without a live Gateway to read the class from', async () => {
  const steps = await plan('ingress-httproute', {
    gatewayName: 'gw',
    namespace: 'demo',
    clusterContexts: east,
    rules: [{ backendRefs: [{ name: 'svc', port: 80 }] }],
  });
  expect(steps.at(-1).input).toContain('kind: HTTPRoute');
  expect(steps.at(-1).command).toContain('--context=$EAST_CONTEXT');
});

test('sidecar-cutover restarts every deployment through a loop', async () => {
  const steps = await plan('sidecar-cutover', { namespace: 'demo', waypointName: 'wp' });
  const loop = commands(steps).find(c => c.startsWith('for dep in'));
  expect(loop).toContain('rollout restart "$dep"');
  expect(loop).toContain('rollout status "$dep" --timeout=120s');
  expect(syntaxOk(steps)).toBe(true);
});

test('gloo-migrate-check installs the CLI on demand and runs the check from PATH', async () => {
  const steps = await plan('gloo-migrate-check', {});
  expect(commands(steps)).toEqual([
    'export PATH="$HOME/.gloo/bin:$PATH"',
    'command -v gloo >/dev/null || curl -fsSL https://storage.googleapis.com/gloo-cli/install.sh | sh -',
    'gloo ambient migrate --ignore-failures',
  ]);
});

test.each([
  ['ztunnel-metrics', 'app=ztunnel', 15020],
  ['istiod-metrics', 'app=istiod', 15014],
])('%s fetches a metrics sample from the first pod', async (name, selector, port) => {
  const steps = await plan(name, { clusterContexts: east });
  const [fetch] = commands(steps);
  expect(fetch).toContain(`-l ${selector} -o name | head -1`);
  expect(fetch).toContain(`curl -s localhost:${port}/metrics | head -50`);
  expect(syntaxOk(steps)).toBe(true);
});

test('ztunnel-metrics also applies its PodMonitor when asked', async () => {
  const steps = await plan('ztunnel-metrics', { installPodMonitor: true });
  expect(steps.at(-1).input).toContain('kind: PodMonitor');
});

test('crl-enforcement lists the openssl and kubectl sequence from an empty directory', async () => {
  const steps = await plan('crl-enforcement', { namespace: 'istio-system', clusterContexts: east });
  const all = commands(steps).join('\n');
  expect(all).toContain('get secret cacerts -n istio-system');
  expect(all).toContain('openssl ca -config cadb/openssl.cnf -gencrl -out ca-crl.pem');
  expect(all).toContain('patch secret cacerts -n istio-system --type merge');
  expect(all).toContain('openssl verify -crl_check');
  expect(syntaxOk(steps)).toBe(true);
  const conf = steps.find(s => s.command.startsWith('cat > cadb/openssl.cnf'));
  expect(conf.input).toContain('dir = ${PWD}/cadb');
});

test('crl-enforcement cleanup removes the CRL key from the secret', async () => {
  const steps = await plan('crl-enforcement', { namespace: 'istio-system' }, { cleanup: true });
  expect(commands(steps)[0]).toContain('patch secret cacerts -n istio-system --type=json');
});

test('vm-integration lists the istioctl, ssh and ztunnel steps with reader variables', async () => {
  const steps = await plan('vm-integration', {
    namespace: 'vm-apps',
    context: '$EAST_CONTEXT',
    vmIp: '${VM1_PUBLIC_IP}',
    meshAddress: '${VM1_PRIVATE_IP}',
    sshKeyPath: '${VM1_SSH_PRIVATE_KEY_PATH}',
    workloads: [{ name: 'app1', ports: ['http:80:8080'] }],
  });
  const all = commands(steps).join('\n');
  expect(all).toContain('istioctl vm add-workload app1 --address "${VM1_PRIVATE_IP}"');
  expect(all).toContain('--external --hostname "$VM_HOSTNAME"');
  expect(all).toContain("-e BOOTSTRAP_TOKEN='$BOOTSTRAP_TOKEN'");
  expect(all).toContain('python3 -m http.server 8080');
  expect(syntaxOk(steps)).toBe(true);
});

test('vm-integration cleanup deletes its namespace', async () => {
  const steps = await plan(
    'vm-integration',
    { namespace: 'vm-apps', context: '$EAST_CONTEXT' },
    { cleanup: true }
  );
  expect(commands(steps)).toEqual([
    'kubectl --context=$EAST_CONTEXT delete namespace vm-apps --ignore-not-found=true',
  ]);
});
