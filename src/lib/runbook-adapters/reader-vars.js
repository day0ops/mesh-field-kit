// src/lib/runbook-adapters/reader-vars.js

/**
 * Values that belong to whoever maintains the environment file (their email, DNS zone, VPN
 * ranges) or only exist after provisioning. A runbook is handed to other people, so these never
 * render as real values: environment paths resolve to `${NAME}` shell references and the reader
 * supplies each variable in the export block.
 * `path` is the environment spec path the variable replaces, when it has one.
 */
export const READER_VARS = [
  {
    name: 'CLUSTER_OWNER',
    placeholder: '<your-name>',
    description: 'Owner tag applied to the provisioned cloud resources',
  },
  {
    name: 'ACME_EMAIL',
    path: 'acme.email',
    placeholder: '<your-email@example.com>',
    description: "Email registered with Let's Encrypt for certificate issuance",
  },
  {
    name: 'DNS_PARENT_DOMAIN',
    path: 'dns.parentZone.domain',
    placeholder: '<parent-domain>',
    description: 'Parent DNS domain the demo hostnames are created under',
  },
  {
    name: 'DNS_HOSTED_ZONE_ID',
    path: 'dns.parentZone.hostedZoneId',
    placeholder: '<hosted-zone-id>',
    description: 'Route53 hosted zone ID of the parent DNS domain',
  },
  {
    name: 'ALLOWED_SOURCE_RANGES',
    path: 'security.vpnSourceRanges',
    placeholder: '<cidr>,<cidr>',
    description: 'Comma-separated CIDRs allowed to reach the public load balancers',
  },
  {
    name: 'KEYCLOAK_IMAGE',
    path: 'images.keycloak',
    value: 'quay.io/keycloak/keycloak',
    description: 'Keycloak image repository, without a tag',
  },
];

const VM_VAR = /\$\{(VM[A-Z0-9]*_[A-Z_]+)\}/g;

/**
 * Copy of an environment spec with every reader-supplied value swapped for its `${NAME}`
 * reference. Hostnames under the parent domain keep their subdomain and swap only the domain.
 * @param {{ spec?: object }|null|undefined} environment
 * @returns the sanitized copy, or the input when there is no spec
 */
export function readerEnvironment(environment) {
  if (!environment?.spec) return environment;
  const spec = structuredClone(environment.spec);
  const parentDomain = spec.dns?.parentZone?.domain;

  if (parentDomain) {
    for (const group of Object.values(spec.domains || {})) {
      for (const [key, host] of Object.entries(group)) {
        if (typeof host === 'string' && host.endsWith(`.${parentDomain}`)) {
          group[key] = `${host.slice(0, -parentDomain.length)}\${DNS_PARENT_DOMAIN}`;
        }
      }
    }
  }

  for (const { name, path } of READER_VARS) {
    if (!path) continue;
    const keys = path.split('.');
    const leaf = keys.pop();
    const parent = keys.reduce((node, key) => node?.[key], spec);
    if (parent && leaf in parent) parent[leaf] = `\${${name}}`;
  }
  return { ...environment, spec };
}

/**
 * Reader-supplied variables that `text` references, as exports for the environment lab:
 * the registered ones plus any VM field (VM1_PUBLIC_IP, ...) a use case reads from
 * terraform output.
 * @param {string} text - generated runbook body
 * @returns {Array<{name: string, value: string, comment: string, required: boolean}>}
 */
export function readerExportsIn(text) {
  const used = (name, re = new RegExp(`\\$\\{?${name}\\b`)) => re.test(text);
  const registered = READER_VARS.filter(v => used(v.name)).map(v => ({
    name: v.name,
    value: v.value ?? v.placeholder,
    comment: v.description,
    required: v.value === undefined,
  }));
  const vmNames = [...new Set([...text.matchAll(VM_VAR)].map(m => m[1]))];
  const vms = vmNames.map(name => ({
    name,
    value: `<${name.toLowerCase().replace(/_/g, '-')}>`,
    comment: `${name.replace(/_/g, ' ').toLowerCase()} from the terraform output`,
    required: true,
  }));
  return [...registered, ...vms];
}
