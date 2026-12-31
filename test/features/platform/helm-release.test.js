// test/features/platform/helm-release.test.js
import { test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'fs';
import { dirname } from 'path';
import yaml from 'js-yaml';
import { FeatureManager } from '../../../features/index.js';
import { HelmReleaseFeature } from '../../../features/platform/helm-release/index.js';
import { CommandRunner } from '../../../src/lib/common.js';

const ANNOTATION = 'service.beta.kubernetes.io/load-balancer-source-ranges';

const config = (overrides = {}) => ({
  releaseName: 'shop',
  chart: 'oci://registry.example.com/charts/shop',
  version: '0.1.0',
  namespace: 'shop',
  clusterContexts: [{ name: 'east', context: 'ctx-east' }],
  ...overrides,
});
const feature = overrides => new HelmReleaseFeature('helm-release', config(overrides));

const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });
const failure = message => Object.assign(new Error(message), { stderr: message, exitCode: 1 });

let calls;
let respond;
let originalRun;

// Every command goes through CommandRunner.run; `respond` returns its result or throws.
beforeEach(() => {
  calls = [];
  respond = () => undefined;
  originalRun = CommandRunner.run;
  CommandRunner.run = async (command, args = [], options = {}) => {
    const line = command === 'bash' ? args[1] : [command, ...args].join(' ');
    calls.push(line);
    try {
      return (await respond(line, args)) ?? ok();
    } catch (error) {
      if (options.ignoreError) return error;
      throw error;
    }
  };
});
afterEach(() => {
  CommandRunner.run = originalRun;
});

const callIndex = text => calls.findIndex(c => c.includes(text));
const upgradeCall = () => calls.find(c => c.includes('upgrade --install'));

// Values the chart would receive, read from the file Helm is pointed at.
async function deployedValues(overrides) {
  let values;
  respond = (line, args) => {
    if (line.includes('upgrade --install')) {
      values = yaml.load(readFileSync(args[args.indexOf('--values') + 1], 'utf8'));
    }
  };
  await feature(overrides).deploy();
  return values;
}

test.each(['releaseName', 'chart', 'version', 'namespace'])(
  'validate names a missing %s',
  field => {
    expect(() => feature({ [field]: undefined }).validate()).toThrow(field);
  }
);

test('validate names every missing field at once', () => {
  expect(() => feature({ chart: '', version: undefined }).validate()).toThrow('chart, version');
});

test('deploy installs or upgrades the release from the given chart version', async () => {
  await feature({ timeout: '7m' }).deploy();
  expect(upgradeCall()).toMatch(
    /^helm upgrade --install shop oci:\/\/registry\.example\.com\/charts\/shop --version 0\.1\.0 --namespace shop --wait --timeout 7m --values \S+ --kube-context ctx-east$/
  );
});

test('deploy waits 10 minutes by default', async () => {
  await feature().deploy();
  expect(upgradeCall()).toContain('--timeout 10m ');
});

test('every command targets the selected clusters', async () => {
  const f = feature({
    adoptNamespace: true,
    waitForGateways: ['ingress'],
    loadBalancer: { valuesPath: 'svc.annotations', sourceRanges: ['192.0.2.0/24'] },
    clusterContexts: [
      { name: 'east', context: 'ctx-east' },
      { name: 'west', context: 'ctx-west' },
    ],
  });
  respond = line => (line.includes('.spec.listeners') ? ok('https') : undefined);
  await f.deploy();
  await f.cleanup();
  const untargeted = calls.filter(c =>
    c.split(' | ').some(part => !/--(kube-)?context[= ]ctx-(east|west)\b/.test(part) && part.trim())
  );
  expect(untargeted).toEqual([]);
  expect(calls.filter(c => c.includes('upgrade --install'))).toHaveLength(2);
  expect(calls.filter(c => c.includes('uninstall'))).toHaveLength(2);
});

test('deploy and cleanup refuse to fall back to the current kube context', async () => {
  for (const clusterContexts of [undefined, []]) {
    await expect(feature({ clusterContexts }).deploy()).rejects.toThrow('clusters');
    await expect(feature({ clusterContexts }).cleanup()).rejects.toThrow('clusters');
  }
  expect(calls).toEqual([]);
});

test.each([
  ['succeeds', false],
  ['fails', true],
])('values reach Helm in an owner-only file that is gone after Helm %s', async (_, fails) => {
  let file;
  let seen;
  respond = (line, args) => {
    if (!line.includes('upgrade --install')) return undefined;
    file = args[args.indexOf('--values') + 1];
    seen = {
      mode: statSync(file).mode & 0o777,
      dirMode: statSync(dirname(file)).mode & 0o777,
      values: yaml.load(readFileSync(file, 'utf8')),
    };
    if (fails) throw failure('chart broke');
    return ok();
  };
  const run = feature({ values: { a: { b: 'c' } } }).deploy();
  if (fails) await expect(run).rejects.toThrow('chart broke');
  else await run;
  expect(seen).toEqual({ mode: 0o600, dirMode: 0o700, values: { a: { b: 'c' } } });
  expect(existsSync(file)).toBe(false);
  expect(existsSync(dirname(file))).toBe(false);
});

test('adoptNamespace marks the namespace as the release’s before Helm runs', async () => {
  await feature({ adoptNamespace: true }).deploy();
  const label = callIndex('label namespace shop app.kubernetes.io/managed-by=Helm');
  const annotate = callIndex(
    'annotate namespace shop meta.helm.sh/release-name=shop meta.helm.sh/release-namespace=shop'
  );
  expect(label).toBeGreaterThan(callIndex('create namespace shop'));
  expect(annotate).toBeGreaterThan(callIndex('create namespace shop'));
  expect(callIndex('upgrade --install')).toBeGreaterThan(Math.max(label, annotate));
});

test('adopting never takes a namespace over from another release', async () => {
  await feature({ adoptNamespace: true }).deploy();
  expect(calls.filter(c => c.includes('--overwrite'))).toEqual([]);
});

test('the namespace is not adopted by default', async () => {
  await feature().deploy();
  expect(callIndex('create namespace shop')).toBeGreaterThan(-1);
  expect(callIndex('managed-by=Helm')).toBe(-1);
});

test('deploy fails when Helm leaves the release undeployed', async () => {
  let upgraded = false;
  respond = line => {
    if (line.includes('upgrade --install')) upgraded = true;
    if (line.includes('status shop') && upgraded) return ok('{"info":{"status":"failed"}}');
    return undefined;
  };
  await expect(feature().deploy()).rejects.toThrow("'failed' state");
});

test('deploy fails naming a Gateway that is not Programmed in time', async () => {
  respond = line => {
    if (line.includes('condition=Programmed gateway/waypoint')) throw failure('timed out');
  };
  await expect(feature({ waitForGateways: ['ingress', 'waypoint'] }).deploy()).rejects.toThrow(
    /Gateway 'waypoint'.*not Programmed within 10m/
  );
});

test('deploy fails naming a listener whose references are not resolved in time', async () => {
  respond = line => {
    if (line.includes('.spec.listeners')) return ok('http https');
    if (line.includes('--for=jsonpath') && line.includes('"https"')) throw failure('timed out');
    return undefined;
  };
  await expect(feature({ waitForGateways: ['ingress'] }).deploy()).rejects.toThrow(
    /listener 'https' of Gateway 'ingress'.*ResolvedRefs/
  );
});

test('deploy checks every listener of a Gateway that is waited for', async () => {
  respond = line => (line.includes('.spec.listeners') ? ok('http https') : undefined);
  await feature({ waitForGateways: ['ingress'] }).deploy();
  const waits = calls.filter(c => c.includes('--for=jsonpath'));
  expect(waits).toHaveLength(2);
  expect(waits[1]).toBe(
    'kubectl --context=ctx-east wait gateway/ingress -n shop --for=jsonpath={.status.listeners[?(@.name=="https")].conditions[?(@.type=="ResolvedRefs")].status}=True --timeout=10m'
  );
});

test('source ranges land at valuesPath next to the values already there', async () => {
  const values = {
    gateway: { service: { type: 'LoadBalancer', annotations: { keep: 'me' } } },
    other: 1,
  };
  const before = structuredClone(values);
  const result = await deployedValues({
    values,
    loadBalancer: {
      valuesPath: 'gateway.service.annotations',
      sourceRanges: ['192.0.2.0/24', '198.51.100.7/32'],
    },
  });
  expect(result.other).toBe(1);
  expect(result.gateway.service.type).toBe('LoadBalancer');
  expect(result.gateway.service.annotations).toMatchObject({
    keep: 'me',
    [ANNOTATION]: '192.0.2.0/24,198.51.100.7/32',
    'service.beta.kubernetes.io/aws-load-balancer-target-group-attributes':
      'preserve_client_ip.enabled=true',
  });
  expect(values).toEqual(before);
});

test('valuesPath may point at values that do not exist yet', async () => {
  const result = await deployedValues({
    loadBalancer: { valuesPath: 'svc.annotations', sourceRanges: ['0.0.0.0/0'] },
  });
  expect(result.svc.annotations[ANNOTATION]).toBe('0.0.0.0/0');
});

test.each([[undefined], [null], [[]], [''], [['']], [[null]], [[[]]]])(
  'validate rejects empty source ranges: %j',
  sourceRanges => {
    const f = feature({ loadBalancer: { valuesPath: 'a', sourceRanges } });
    expect(() => f.validate()).toThrow('sourceRanges');
  }
);

test.each([
  ['{{env.security.vpnSourceRanges}}'],
  [['192.0.2.0']],
  [['192.0.2.0/33']],
  [['192.0.2.0/24', 'office']],
  ['${ALLOWED_SOURCE_RANGES}'],
])('validate rejects source ranges that are not CIDRs: %j', sourceRanges => {
  const f = feature({ loadBalancer: { valuesPath: 'a', sourceRanges } });
  expect(() => f.validate()).toThrow('CIDR');
});

test.each([[['0.0.0.0/0']], ['192.0.2.0/24'], [[['192.0.2.0/24'], '2001:db8::/32']]])(
  'validate accepts source ranges %j',
  sourceRanges => {
    expect(feature({ loadBalancer: { valuesPath: 'a', sourceRanges } }).validate()).toBe(true);
  }
);

test('validate requires a valuesPath for the load balancer', () => {
  const f = feature({ loadBalancer: { sourceRanges: ['0.0.0.0/0'] } });
  expect(() => f.validate()).toThrow('valuesPath');
});

test.each(['pending-install', 'pending-upgrade', 'pending-rollback'])(
  'deploy clears a release an interrupted Helm left in %s',
  async status => {
    respond = line =>
      line.includes('status shop') && callIndex('upgrade --install') === -1
        ? ok(JSON.stringify({ info: { status } }))
        : undefined;
    await feature().deploy();
    const clear = callIndex('delete secret');
    expect(calls[clear]).toBe(
      `kubectl --context=ctx-east delete secret -n shop -l owner=helm,name=shop,status=${status}`
    );
    expect(callIndex('upgrade --install')).toBeGreaterThan(clear);
    expect(callIndex('uninstall')).toBe(-1);
  }
);

test.each(['deployed', 'failed'])('deploy upgrades a %s release in place', async status => {
  respond = line =>
    line.includes('status shop') && callIndex('upgrade --install') === -1
      ? ok(JSON.stringify({ info: { status } }))
      : undefined;
  await feature().deploy();
  expect(callIndex('delete')).toBe(-1);
  expect(callIndex('uninstall')).toBe(-1);
});

test('deploy finishes an interrupted uninstall before installing again', async () => {
  respond = line =>
    line.includes('status shop') && callIndex('upgrade --install') === -1
      ? ok('{"info":{"status":"uninstalling"}}')
      : undefined;
  await feature().deploy();
  expect(callIndex('uninstall shop')).toBeGreaterThan(-1);
  expect(callIndex('create namespace shop')).toBeGreaterThan(callIndex('uninstall shop'));
});

test('cleanup uninstalls, waits, and accepts a release that does not exist', async () => {
  await feature({ timeout: '7m' }).cleanup();
  expect(calls[0]).toBe(
    'helm uninstall shop --namespace shop --ignore-not-found --wait --timeout 7m --kube-context ctx-east'
  );
});

test('cleanup accepts Helm losing its own record with the namespace that held it', async () => {
  respond = line => {
    if (line.includes('uninstall shop')) {
      throw failure(
        'Error: uninstallation completed with 1 error(s): uninstall: Failed to purge the release: release: not found'
      );
    }
  };
  await feature({ adoptNamespace: true }).cleanup();
});

test.each([
  'Error: uninstallation completed with 2 error(s): resource Namespace//shop-infra still exists. status: Terminating, message: ; uninstall: Failed to purge the release: release: not found',
  'Error: kubernetes cluster unreachable',
])('cleanup reports a real uninstall failure: %s', async message => {
  respond = line => {
    if (line.includes('uninstall shop')) throw failure(message);
  };
  await expect(feature().cleanup()).rejects.toThrow(message);
});

test('cleanup waits until the Gateways’ load balancers are gone', async () => {
  await feature({
    waitForGateways: ['ingress'],
    loadBalancer: { valuesPath: 'a', sourceRanges: ['0.0.0.0/0'] },
  }).cleanup();
  const wait = callIndex('wait --for=delete service');
  expect(calls[wait]).toBe(
    'kubectl --context=ctx-east wait --for=delete service -n shop -l gateway.networking.k8s.io/gateway-name=ingress --timeout=10m'
  );
  expect(wait).toBeGreaterThan(callIndex('uninstall shop'));
});

test('cleanup says when a load balancer is still there', async () => {
  respond = line => {
    if (line.includes('--for=delete service')) throw failure('timed out waiting');
  };
  const f = feature({
    waitForGateways: ['ingress'],
    loadBalancer: { valuesPath: 'a', sourceRanges: ['0.0.0.0/0'] },
  });
  await expect(f.cleanup()).rejects.toThrow(/load balancer of Gateway 'ingress'.*still exists/);
});

test('cleanup removes the namespaces the release owns and no others', async () => {
  const ns = (name, release, namespace, extra = {}) => ({
    metadata: {
      name,
      annotations: {
        'meta.helm.sh/release-name': release,
        'meta.helm.sh/release-namespace': namespace,
        ...extra,
      },
    },
  });
  respond = line =>
    line.includes('get namespaces')
      ? ok(
          JSON.stringify({
            items: [
              { metadata: { name: 'default' } },
              ns('shop', 'shop', 'shop'),
              ns('shop-infra', 'shop', 'shop'),
              ns('shop-kept', 'shop', 'shop', { 'helm.sh/resource-policy': 'keep' }),
              ns('elsewhere', 'shop', 'other'),
              ns('blog', 'blog', 'shop'),
            ],
          })
        )
      : undefined;
  await feature().cleanup();
  expect(calls.at(-1)).toBe(
    'kubectl --context=ctx-east delete namespace shop shop-infra --ignore-not-found --timeout=10m'
  );
});

test('cleanup deletes no namespace when the release owns none', async () => {
  respond = line => (line.includes('get namespaces') ? ok('{"items":[]}') : undefined);
  await feature().cleanup();
  expect(callIndex('delete namespace')).toBe(-1);
});

const plan = (overrides, options) =>
  FeatureManager.plan(
    'helm-release',
    config({ clusterContexts: [{ name: 'east', context: '$EAST_CONTEXT' }], ...overrides }),
    options
  );

test('the runbook shows the values Helm gets and no command that prints the release', async () => {
  CommandRunner.run = originalRun;
  const steps = await plan({
    adoptNamespace: true,
    values: { a: 1 },
    waitForGateways: ['ingress'],
    loadBalancer: { valuesPath: 'svc.annotations', sourceRanges: '${ALLOWED_SOURCE_RANGES}' },
  });
  const install = steps.find(s => s.command.includes('upgrade --install'));
  expect(install.command).toContain('--values - --kube-context $EAST_CONTEXT');
  expect(yaml.load(install.input)).toMatchObject({
    a: 1,
    svc: { annotations: { [ANNOTATION]: '${ALLOWED_SOURCE_RANGES}' } },
  });
  const all = steps.map(s => s.command).join('\n');
  expect(all).toContain('create namespace shop');
  expect(all).toContain('--for=condition=Programmed gateway/ingress');
  expect(all).toContain('ResolvedRefs');
  expect(all).not.toContain('helm status');
});

test('the runbook cleanup removes the release, its load balancer and its namespace', async () => {
  CommandRunner.run = originalRun;
  const steps = await plan(
    {
      adoptNamespace: true,
      waitForGateways: ['ingress'],
      loadBalancer: { valuesPath: 'a', sourceRanges: '${ALLOWED_SOURCE_RANGES}' },
    },
    { cleanup: true }
  );
  expect(steps.map(s => s.command)).toEqual([
    'helm uninstall shop --namespace shop --ignore-not-found --wait --timeout 10m --kube-context $EAST_CONTEXT',
    'kubectl --context=$EAST_CONTEXT wait --for=delete service -n shop -l gateway.networking.k8s.io/gateway-name=ingress --timeout=10m',
    'kubectl --context=$EAST_CONTEXT delete namespace shop --ignore-not-found --timeout=10m',
  ]);
});
