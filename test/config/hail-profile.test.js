// The Hail profile must leave the running mesh as it is: west unchanged, east with additions only.
import { test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import yaml from 'js-yaml';
import '../../addons/index.js';
import { ConfigResolver } from '../../src/lib/config-resolver.js';
import { FeatureManager } from '../../src/lib/feature.js';
import { ProfileSchema } from '../../src/lib/profile-schema.js';
import { TemplateResolver } from '../../src/lib/template-resolver.js';

const load = path =>
  yaml.load(readFileSync(join(import.meta.dir, '../../config', `${path}.yaml`), 'utf8'));

const BASE = 'eks-multi-cluster-nodeport-peering';
const base = load(`profiles/${BASE}`);
const hail = load(`profiles/${BASE}-with-hail`);
const environment = load('environments/aws-dev');
const infraState = {
  status: {
    clusters: ['east', 'west'].map(name => ({
      name,
      cluster: `eks-${name}`,
      iam: { albControllerRoleArn: `arn:${name}` },
      workloadStorage: { bucket: `${name}-storage`, region: 'sydney', roleArn: `arn:${name}-s3` },
    })),
  },
};

// The resolution the installer does for one cluster.
function resolve(profile, name) {
  const cluster = { name, context: `ctx-${name}`, role: 'workload' };
  return TemplateResolver.resolveValues(
    ConfigResolver.resolveForCluster(profile, cluster),
    TemplateResolver.buildContext(cluster, environment, infraState),
    { warn: false }
  );
}

test('the profile is valid', () => {
  expect(ProfileSchema.validate(hail)).toEqual({ valid: true, errors: [] });
  expect(hail.metadata.name).toBe(`${BASE}-with-hail`);
});

test('everything outside the per-cluster parts is the same', () => {
  const shared = ({ spec }) => ({
    ...spec,
    addons: undefined,
    mesh: { ...spec.mesh, clusters: undefined },
  });
  expect(shared(hail)).toEqual(shared(base));
});

test('west resolves to exactly what it has today', () => {
  expect(resolve(hail, 'west')).toEqual(resolve(base, 'west'));
  expect(resolve(hail, 'west').addons).toEqual([]);
});

test('east keeps its mesh values and gains only tracing and path normalization', () => {
  const before = resolve(base, 'east');
  const after = resolve(hail, 'east');
  expect(after.components).toEqual(before.components);

  const { pathNormalization, enableTracing, extensionProviders, ...meshConfig } =
    after.componentValues.istiod.meshConfig;
  expect(pathNormalization).toEqual({ normalization: 'MERGE_SLASHES' });
  expect(enableTracing).toBe(true);
  expect(extensionProviders).toEqual([
    {
      name: 'mesh-tracing',
      opentelemetry: {
        service: 'opentelemetry-collector-traces.telemetry.svc.cluster.local',
        port: 4317,
      },
    },
  ]);
  expect(meshConfig.trustDomain).toBe('east.local');
  after.componentValues.istiod.meshConfig = meshConfig;
  expect(after.componentValues).toEqual(before.componentValues);
});

test('east gets the add-ons Hail needs, fully resolved', () => {
  const { addons } = resolve(hail, 'east');
  expect(addons.map(a => [a.name, a.phase ?? 'pre'])).toEqual([
    ['aws-load-balancer-controller', 'pre'],
    ['external-dns', 'pre'],
    ['cert-manager', 'pre'],
    ['telemetry', 'post'],
    ['kgateway', 'post'],
  ]);
  expect(JSON.stringify(addons)).not.toContain('{{');
  const [alb, , certManager, telemetry, kgateway] = addons;
  expect(alb).toMatchObject({ clusterName: 'eks-east', serviceAccountRoleArn: 'arn:east' });
  expect(certManager.config.letsencrypt.enabled).toBe(true);
  expect(telemetry.config).toMatchObject({
    metricsScrapeInterval: '10s',
    database: { storageClass: 'gp3' },
    grafanaServiceType: 'LoadBalancer',
    tempoS3: { bucket: 'east-storage', region: 'sydney', roleArn: 'arn:east-s3' },
    sourceRanges: environment.spec.security.vpnSourceRanges,
  });
  expect(telemetry.config.sourceRanges.length).toBeGreaterThan(0);
  expect(kgateway.version).toBe('v2.5.2');
  expect(kgateway.config).toEqual({ ambientEnabled: true, ingressUseWaypoint: true });
  for (const { name } of addons) expect(FeatureManager.has(name)).toBe(true);
});

test('the shared add-on settings match the single-cluster kgateway profile', () => {
  const single = load('profiles/eks-single-cluster-mesh-with-kgateway').spec.addons;
  const ours = hail.spec.addons.clusters.find(c => c.name === 'east').addons;
  const settings = (list, name) => ({
    ...list.find(a => a.name === name),
    description: undefined,
  });
  for (const name of ['external-dns', 'cert-manager']) {
    expect(settings(ours, name)).toEqual(settings(single, name));
  }
  const telemetry = settings(ours, 'telemetry');
  expect({
    ...telemetry,
    config: { ...telemetry.config, metricsScrapeInterval: undefined, tempoS3: undefined },
  }).toEqual(settings(single, 'telemetry'));
});

test('Hail has a hostname next to the other public ones', () => {
  const { dns, domains } = environment.spec;
  expect(domains.core.hail).toBe(`hail.${dns.childZone}.${dns.parentZone.domain}`);
});
