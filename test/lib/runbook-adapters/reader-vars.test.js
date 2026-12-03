import { test, expect } from 'bun:test';
import {
  readerEnvironment,
  readerExportsIn,
} from '../../../src/lib/runbook-adapters/reader-vars.js';

const environment = {
  metadata: { name: 'aws-dev' },
  spec: {
    acme: { email: 'someone@corp.example' },
    dns: {
      childZone: 'demo',
      parentZone: { domain: 'corp.example', hostedZoneId: 'Z123' },
    },
    domains: { core: { keycloak: 'keycloak.demo.corp.example' }, app: { main: 'other.test' } },
    security: { vpnSourceRanges: ['1.2.3.4/32'] },
    images: { keycloak: 'registry.corp.example/keycloak' },
    aws: { region: 'ap-southeast-1' },
  },
};

test('readerEnvironment swaps personal values for shell references', () => {
  const { spec } = readerEnvironment(environment);
  expect(spec.acme.email).toBe('${ACME_EMAIL}');
  expect(spec.dns.parentZone.hostedZoneId).toBe('${DNS_HOSTED_ZONE_ID}');
  expect(spec.dns.parentZone.domain).toBe('${DNS_PARENT_DOMAIN}');
  expect(spec.security.vpnSourceRanges).toBe('${ALLOWED_SOURCE_RANGES}');
  expect(spec.images.keycloak).toBe('${KEYCLOAK_IMAGE}');
});

test('readerEnvironment keeps the subdomain and swaps only the parent domain', () => {
  const { spec } = readerEnvironment(environment);
  expect(spec.domains.core.keycloak).toBe('keycloak.demo.${DNS_PARENT_DOMAIN}');
  expect(spec.domains.app.main).toBe('other.test');
});

test('readerEnvironment leaves non-personal values and the input alone', () => {
  const copy = JSON.stringify(environment);
  const { spec } = readerEnvironment(environment);
  expect(spec.aws.region).toBe('ap-southeast-1');
  expect(spec.dns.childZone).toBe('demo');
  expect(JSON.stringify(environment)).toBe(copy);
});

test('readerEnvironment tolerates a missing environment or sections', () => {
  expect(readerEnvironment(undefined)).toBeUndefined();
  expect(readerEnvironment({ spec: {} }).spec).toEqual({});
});

test('readerExportsIn lists only the variables the text references', () => {
  const names = readerExportsIn('email: ${ACME_EMAIL}\nhost: x.$DNS_PARENT_DOMAIN').map(
    e => e.name
  );
  expect(names).toEqual(['ACME_EMAIL', 'DNS_PARENT_DOMAIN']);
});

test('readerExportsIn marks placeholders as required and defaults as optional', () => {
  const byName = Object.fromEntries(
    readerExportsIn('${ACME_EMAIL} ${KEYCLOAK_IMAGE}').map(e => [e.name, e])
  );
  expect(byName.ACME_EMAIL).toMatchObject({ value: '<your-email@example.com>', required: true });
  expect(byName.KEYCLOAK_IMAGE).toMatchObject({
    value: 'quay.io/keycloak/keycloak',
    required: false,
  });
});

test('readerExportsIn picks up VM fields from terraform output', () => {
  const [vm] = readerExportsIn('vmIp: ${VM1_PUBLIC_IP}');
  expect(vm).toMatchObject({ name: 'VM1_PUBLIC_IP', value: '<vm1-public-ip>', required: true });
});

test('readerExportsIn does not match a longer variable name', () => {
  expect(readerExportsIn('$ACME_EMAIL_EXTRA')).toEqual([]);
});
