// src/lib/runbook-adapters/template-vars.js
import { TemplateResolver } from '../template-resolver.js';

const INFRA_CONTEXT_TOKEN = /\{\{\s*infra\.clusters\.([\w-]+)\.context\s*\}\}/g;
const INFRA_VM_TOKEN = /\{\{\s*infra\.vms\.([\w-]+)\.(\w+)\s*\}\}/g;

/**
 * Resolve {{env.*}} and {{cluster.name}} templates in profile/use case config for a runbook,
 * the same way the installer does. Infra state does not exist at doc-generation time, so the
 * tokens a reader can supply become shell references: a cluster's context is its
 * `$<NAME>_CONTEXT` variable and a VM field is `${<VM>_<FIELD>}` (see vmVarName). Any other
 * infra token is left intact for the caller to substitute a placeholder.
 * @param {*} value - Config fragment (string, array or object)
 * @param {{ env?: object, clusterName?: string }} [opts]
 * @returns {*} a resolved copy
 */
export function resolveRunbookTemplates(value, { env, clusterName } = {}) {
  if (!value) return value;
  const context = TemplateResolver.buildContext({ name: clusterName || '' }, env);
  return TemplateResolver.resolveValues(_mapInfraTokens(value), context, { warn: false });
}

/**
 * Shell variable a reader sets to supply a VM field that terraform outputs at provision time,
 * e.g. ('vm1', 'publicIp') -> VM1_PUBLIC_IP.
 */
export function vmVarName(vm, field) {
  const snake = field.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return `${vm}_${snake}`.replace(/\W/g, '_').toUpperCase();
}

function _mapInfraTokens(value) {
  if (typeof value === 'string') {
    return value
      .replace(INFRA_CONTEXT_TOKEN, (_, cluster) => `$${_shellName(cluster)}_CONTEXT`)
      .replace(INFRA_VM_TOKEN, (_, vm, field) => `\${${vmVarName(vm, field)}}`);
  }
  if (Array.isArray(value)) return value.map(_mapInfraTokens);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, _mapInfraTokens(v)]));
  }
  return value;
}

function _shellName(name) {
  return name.replace(/\W/g, '_').toUpperCase();
}
