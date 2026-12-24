import { test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import yaml from 'js-yaml';
import { FeatureManager } from '../../features/index.js';
import { RunbookBuilder, usecasesInScope } from '../../src/lib/runbook.js';
import { TemplateResolver } from '../../src/lib/template-resolver.js';
import { UseCaseTestRunner } from '../../src/lib/usecase-tests.js';

const CONFIG = join(import.meta.dir, '../../config');
const load = path => yaml.load(readFileSync(join(CONFIG, path), 'utf8'));

const usecase = load('usecases/single-cluster/ride-hailing/hail.yaml');
const profile = load('profiles/eks-multi-cluster-nodeport-peering-with-hail.yaml');
const infraProfile = load(`infra/${profile.spec.infra}.yaml`);
const environment = load(`environments/${profile.spec.environment}.yaml`);
const HOST = environment.spec.domains.core.hail;

// The use case as the CLI deploys it.
const spec = TemplateResolver.resolveValues(
  usecase.spec,
  TemplateResolver.buildContext({ name: '' }, environment),
  { warn: false }
);
const clusterContexts = [{ name: 'east', context: 'ctx-east' }];
const plan = (index, options) =>
  FeatureManager.plan(
    spec.features[index].name,
    { ...spec.features[index].config, clusterContexts },
    options
  );
const helmValues = async () =>
  yaml.load((await plan(1)).find(s => s.command.includes('upgrade --install')).input);

test('it deploys tracing and then the chart, on east of the profile’s infra', () => {
  expect(spec.infra).toBe(profile.spec.infra);
  expect(spec.features.map(f => f.name)).toEqual(['tracing-provider', 'helm-release']);
  for (const feature of spec.features) expect(feature.clusters).toEqual([{ name: 'east' }]);
  expect(JSON.stringify(spec)).not.toContain('{{');
});

test('tracing matches the provider and Istio version the profile installs', () => {
  const [{ config }] = spec.features;
  const istiod = profile.spec.mesh.clusters[0].componentValues.istiod;
  const [provider] = istiod.meshConfig.extensionProviders;
  expect(config.istioVersion).toBe(profile.spec.mesh.istioVersion);
  expect(config.otlpService).toBe(provider.opentelemetry.service);
});

test('it installs the published chart and waits for both Gateways', async () => {
  const commands = (await plan(1)).map(s => s.command);
  expect(commands.find(c => c.includes('upgrade --install'))).toContain(
    'upgrade --install hail oci://australia-southeast1-docker.pkg.dev/field-engineering-apac/kasunt/charts/hail --version 0.1.2 --namespace rideshare'
  );
  expect(commands.join('\n')).toContain('Programmed gateway/ingress');
  expect(commands.join('\n')).toContain('Programmed gateway/waypoint');
});

test('the ingress Service is a load balancer for the VPN only that keeps client addresses', async () => {
  const { service } = (await helmValues()).gateway;
  expect(service.type).toBe('LoadBalancer');
  const annotation = name => service.annotations[`service.beta.kubernetes.io/${name}`];
  expect(annotation('load-balancer-source-ranges')).toBe(
    environment.spec.security.vpnSourceRanges.join(',')
  );
  expect(annotation('aws-load-balancer-target-group-attributes')).toBe(
    'preserve_client_ip.enabled=true'
  );
});

test('the values match the mesh, hostname and telemetry stack of the profile', async () => {
  const values = await helmValues();
  expect(values.mesh.trustDomain).toBe('east.local');
  expect(values.keycloak).toEqual({ publicURL: `https://${HOST}`, exposeAdmin: false });
  expect(values.gateway.tls).toEqual({ enabled: true, clusterIssuer: 'letsencrypt-dns' });
  expect(values.prometheus.podLabels).toEqual({ 'app.kubernetes.io/name': 'prometheus' });
  expect(values.prometheus.podMonitor.enabled).toBe(true);
  expect(`${values.tracing.backend.name}.${values.tracing.backend.namespace}`).toBe(
    'opentelemetry-collector-traces.telemetry'
  );
});

// Runs one of the use case's own tests with `tool` replaced by a bash script, and returns the
// failure message, or null when the test passes.
async function runOwnTest(name, tool, script) {
  const { steps } = spec.tests.find(t => t.name === name);
  const quick = steps.map(step => ({ ...step, retries: 0 }));
  const dir = mkdtempSync(join(tmpdir(), 'hail-usecase-'));
  const { PATH } = process.env;
  writeFileSync(join(dir, tool), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${PATH}`;
  try {
    // No infra, so the runner looks up no cluster context.
    await UseCaseTestRunner.executeTestSteps({ steps: quick }, 'hail', {}, { setText() {} });
    return null;
  } catch (error) {
    return error.message;
  } finally {
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true });
  }
}

test('its admin test fails when any path reaches the console or the master realm', async () => {
  // Answers like curl -w '%{url_effective} %{http_code}': 200 for the hail realm and for paths
  // that match $OPEN, else 404.
  const curl = open => `[[ " $* " == *" --path-as-is "* ]] || exit 2
for arg in "$@"; do
  case "$arg" in
    *${open}) echo "$arg 302" ;;
    https://*/realms/hail/.well-known/openid-configuration) echo "$arg 200" ;;
    https://*) echo "$arg 404" ;;
  esac
done`;
  const run = open => runOwnTest('keycloak-admin-hidden', 'curl', curl(open));

  expect(await run('nothing')).toBeNull();
  const discovery = '.well-known/openid-configuration';
  for (const path of [
    '/auth/admin',
    '/auth/admin/master/console/',
    `/auth/realms/master/${discovery}`,
    `/auth/realms/hail/../master/${discovery}`,
    `/auth/realms/hail/%2e%2e/master/${discovery}`,
    // The 404s only mean something while the hail realm answers.
    `/auth/realms/hail/${discovery}`,
  ]) {
    expect(await run(path)).toContain(`https://${HOST}${path}`);
  }
});

test('its address test fails when the load balancer is open to everyone', async () => {
  const run = ranges => runOwnTest('address-limited-to-the-vpn', 'kubectl', `echo '${ranges}'`);
  expect(await run(environment.spec.security.vpnSourceRanges.join(','))).toBeNull();
  for (const ranges of ['', '0.0.0.0/0', '192.0.2.0/24,0.0.0.0/0', '::/0']) {
    expect(await run(ranges)).not.toBeNull();
  }
});

test('its address test reads the annotation the chart sets on the ingress Service', async () => {
  const { command } = spec.tests.find(t => t.name === 'address-limited-to-the-vpn').steps[0];
  const { annotations } = (await helmValues()).gateway.service;
  const key = command.match(/metadata\.annotations\.(.+?)\}/)[1].replaceAll('\\.', '.');
  expect(annotations).toHaveProperty([key]);
  expect(command).toContain('-n rideshare -l gateway.networking.k8s.io/gateway-name=ingress');
});

test('it configures no password, since the chart generates them in the cluster', async () => {
  expect(JSON.stringify(await helmValues())).not.toMatch(/password|secret|token/i);
});

test('the runbook offers it for its infra only and renders it completely', async () => {
  expect(usecasesInScope([{ ...usecase, _filePath: FILE }], infraProfile)).toHaveLength(1);
  const { content } = await new RunbookBuilder({
    profile,
    infraProfile,
    environment,
    usecases: [usecase],
  })._assemble();

  expect(content).not.toMatch(/\{\{\s*(env|infra|cluster)\./);
  const labs = content.slice(content.indexOf('## Lab 8'));
  const hail = labs.slice(0, labs.indexOf('Uninstall Istio'));
  expect(hail).not.toContain('{{');
  expect(hail).toContain('hail.mesh-demo.${DNS_PARENT_DOMAIN}');
  expect(hail).not.toContain(environment.spec.dns.parentZone.domain);
  expect(hail).not.toContain(environment.spec.security.vpnSourceRanges[0]);
  const broken = [...hail.matchAll(/```bash\n([\s\S]*?)```/g)].filter(
    ([, block]) => spawnSync('bash', ['-n'], { input: block }).status !== 0
  );
  expect(broken).toEqual([]);
});

const FILE = 'config/usecases/single-cluster/ride-hailing/hail.yaml';
