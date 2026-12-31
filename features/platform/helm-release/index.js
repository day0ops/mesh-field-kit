import { mkdtemp, rm, writeFile } from 'fs/promises';
import { isIP } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import yaml from 'js-yaml';
import { Feature } from '../../../src/lib/feature.js';
import {
  CommandRunner,
  KubernetesHelper,
  nlbSourceRangeAnnotations,
} from '../../../src/lib/common.js';

const REQUIRED = ['releaseName', 'chart', 'version', 'namespace'];

const RELEASE_NAME = 'meta.helm.sh/release-name';
const RELEASE_NAMESPACE = 'meta.helm.sh/release-namespace';

// Helm keeps its release record in the release namespace. When the release owns that namespace,
// uninstalling removes the record first and Helm then fails to delete it, with nothing left over.
const RECORD_GONE_WITH_NAMESPACE =
  /completed with 1 error\(s\): uninstall: Failed to purge the release: release: not found/;

const isCidr = value => {
  const [address, prefix, ...rest] = String(value).split('/');
  const maxPrefix = { 4: 32, 6: 128 }[isIP(address)];
  return !rest.length && /^\d+$/.test(prefix) && Number(prefix) <= maxPrefix;
};

/**
 * Helm Release Feature
 *
 * Installs or upgrades one Helm release on each cluster the use case step names. It never uses
 * the current kube context, so `clusters` is required on the step.
 *
 * Deploying again repairs what an interrupted run left behind: a pending release record is
 * dropped, which keeps the resources and their data, and a half-done uninstall is finished.
 *
 * Configuration:
 * {
 *   releaseName: string,        // Required
 *   chart: string,              // Required: chart reference, e.g. an oci:// URL
 *   version: string,            // Required: chart version
 *   namespace: string,          // Required: release namespace
 *   adoptNamespace: boolean,    // Default: false. Set it when the chart itself contains the release
 *                               // namespace, which Helm otherwise refuses to take over
 *   values: object,             // Default: {}
 *   timeout: string,            // Default: '10m'. Limit for each wait, not for the whole step
 *   waitForGateways: string[],  // Gateways in the release namespace that must be Programmed, with
 *                               // the references of every listener resolved
 *   loadBalancer: {             // Optional: AWS load balancer open to the given addresses only
 *     valuesPath: string,       // Where the chart takes the Service annotations
 *     sourceRanges: string[],   // CIDRs, must not be empty. Use 0.0.0.0/0 to open it to everyone
 *   }
 * }
 */
export class HelmReleaseFeature extends Feature {
  constructor(name, config = {}) {
    super(name, config);
    this.timeout = config.timeout || '10m';
    this.gateways = config.waitForGateways || [];
    this.loadBalancer = config.loadBalancer || null;
    this.sourceRanges = [this.loadBalancer?.sourceRanges].flat(Infinity).filter(Boolean);
  }

  validate() {
    const missing = REQUIRED.filter(field => !this.config[field]);
    if (missing.length) throw new Error(`helm-release requires: ${missing.join(', ')}`);
    if (this.loadBalancer) this.#validateLoadBalancer();
    return true;
  }

  #validateLoadBalancer() {
    if (!this.loadBalancer.valuesPath) {
      throw new Error('helm-release requires loadBalancer.valuesPath');
    }
    if (!this.sourceRanges.length) {
      throw new Error(
        'helm-release requires loadBalancer.sourceRanges: without it the load balancer would be open to everyone. Set 0.0.0.0/0 if that is intended'
      );
    }
    // In a runbook the reader's shell supplies the ranges.
    const isValid = range => isCidr(range) || (this.dryRun && /^\$\{\w+\}$/.test(range));
    const invalid = this.sourceRanges.filter(range => !isValid(range));
    if (invalid.length) {
      throw new Error(`loadBalancer.sourceRanges must be CIDRs, got: ${invalid.join(', ')}`);
    }
  }

  async deploy() {
    for (const context of this.#contexts()) {
      await this.#repair(context);
      await this.#prepareNamespace(context);
      await this.#upgrade(context);
      for (const gateway of this.gateways) await this.#waitForListeners(gateway, context);
    }
  }

  async cleanup() {
    for (const context of this.#contexts()) await this.#remove(context);
  }

  #contexts() {
    const contexts = (this.clusterContexts || []).map(c => c.context);
    if (!contexts.length || contexts.some(context => !context)) {
      throw new Error(
        `helm-release '${this.config.releaseName}' needs 'clusters' on its use case step`
      );
    }
    return contexts;
  }

  #kubectl(context, args, options = {}) {
    return KubernetesHelper.kubectl([`--context=${context}`, ...args], options);
  }

  // Helm refuses to touch a release that an interrupted run left pending or half uninstalled.
  async #repair(context) {
    if (this.dryRun) return;
    const { releaseName } = this.config;
    const status = await this.#releaseStatus(context);
    if (status?.startsWith('pending-')) {
      this.log(`Release '${releaseName}' was interrupted in '${status}', recovering it`, 'warn');
      await this.#kubectl(context, [
        'delete',
        'secret',
        '-n',
        this.namespace,
        '-l',
        `owner=helm,name=${releaseName},status=${status}`,
      ]);
    } else if (status === 'uninstalling') {
      this.log(`Release '${releaseName}' is half uninstalled, removing the rest`, 'warn');
      await this.#remove(context);
    }
  }

  async #releaseStatus(context) {
    const { stdout } = await KubernetesHelper.helm(
      [
        'status',
        this.config.releaseName,
        '--namespace',
        this.namespace,
        '-o',
        'json',
        '--kube-context',
        context,
      ],
      { ignoreError: true }
    );
    return stdout ? JSON.parse(stdout).info?.status : undefined;
  }

  async #prepareNamespace(context) {
    // The chart decides about the dataplane mode of its namespaces.
    await this.ensureNamespace(this.namespace, context, 'none');
    if (!this.config.adoptNamespace) return;
    // Without --overwrite these fail on a namespace that belongs to another release.
    const target = ['namespace', this.namespace];
    await this.#kubectl(context, ['label', ...target, 'app.kubernetes.io/managed-by=Helm']);
    await this.#kubectl(context, [
      'annotate',
      ...target,
      `${RELEASE_NAME}=${this.config.releaseName}`,
      `${RELEASE_NAMESPACE}=${this.namespace}`,
    ]);
  }

  async #upgrade(context) {
    const { releaseName, chart, version } = this.config;
    this.log(`Installing Helm release '${releaseName}' ${version}...`);
    const values = yaml.dump(this.#values(), { lineWidth: -1 });
    const upgrade = (valuesFile, options = {}) =>
      KubernetesHelper.helm(
        [
          'upgrade',
          '--install',
          releaseName,
          chart,
          '--version',
          String(version),
          '--namespace',
          this.namespace,
          '--wait',
          '--timeout',
          this.timeout,
          '--values',
          valuesFile,
          '--kube-context',
          context,
        ],
        options
      );

    if (this.dryRun) {
      await upgrade('-', { input: values });
      return;
    }

    const dir = await mkdtemp(join(tmpdir(), 'helm-release-'));
    try {
      const file = join(dir, 'values.yaml');
      await writeFile(file, values, { mode: 0o600 });
      await upgrade(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    await KubernetesHelper.assertHelmDeployed(releaseName, this.namespace, context);
  }

  // The chart's values with the load balancer annotations merged in at valuesPath.
  #values() {
    const values = structuredClone(this.config.values || {});
    if (!this.loadBalancer) return values;
    const annotations = this.loadBalancer.valuesPath
      .split('.')
      .reduce((node, key) => (node[key] ??= {}), values);
    Object.assign(annotations, nlbSourceRangeAnnotations(this.sourceRanges));
    return values;
  }

  // A Gateway can be Programmed while an HTTPS listener still has no certificate, so each
  // listener is checked too.
  async #waitForListeners(gateway, context) {
    const target = [`gateway/${gateway}`, '-n', this.namespace];
    const timeout = `--timeout=${this.timeout}`;
    this.log(`Waiting for Gateway '${gateway}'...`);
    try {
      await this.#kubectl(context, ['wait', '--for=condition=Programmed', ...target, timeout]);
    } catch (error) {
      throw new Error(
        `Gateway '${gateway}' in '${this.namespace}' was not Programmed within ${this.timeout}: ${error.message}`
      );
    }

    const names = 'jsonpath={.spec.listeners[*].name}';
    const resolved = name =>
      `--for=jsonpath={.status.listeners[?(@.name=="${name}")].conditions[?(@.type=="ResolvedRefs")].status}=True`;

    if (this.dryRun) {
      const kubectl = `kubectl --context=${context}`;
      await CommandRunner.exec(
        [
          `for listener in $(${kubectl} get ${target.join(' ')} -o '${names}'); do`,
          `  ${kubectl} wait ${target.join(' ')} '${resolved(`'"$listener"'`)}' ${timeout}`,
          'done',
        ].join('\n')
      );
      return;
    }

    const { stdout } = await this.#kubectl(context, ['get', ...target, '-o', names]);
    for (const listener of stdout.split(' ').filter(Boolean)) {
      try {
        await this.#kubectl(context, ['wait', ...target, resolved(listener), timeout]);
      } catch (error) {
        throw new Error(
          `listener '${listener}' of Gateway '${gateway}' in '${this.namespace}' did not report ResolvedRefs=True within ${this.timeout}: ${error.message}`
        );
      }
    }
  }

  async #remove(context) {
    const { releaseName } = this.config;
    this.log(`Uninstalling Helm release '${releaseName}'...`);
    try {
      await KubernetesHelper.helm([
        'uninstall',
        releaseName,
        '--namespace',
        this.namespace,
        '--ignore-not-found',
        '--wait',
        '--timeout',
        this.timeout,
        '--kube-context',
        context,
      ]);
    } catch (error) {
      if (!RECORD_GONE_WITH_NAMESPACE.test(error.message)) throw error;
    }
    if (this.loadBalancer) await this.#waitForLoadBalancersGone(context);
    await this.#deleteOwnedNamespaces(context);
  }

  // The Gateway controller owns these Services, so Helm does not wait for them. Only the AWS Load
  // Balancer Controller can delete their load balancers, and it may be uninstalled next.
  async #waitForLoadBalancersGone(context) {
    for (const gateway of this.gateways) {
      try {
        await this.#kubectl(context, [
          'wait',
          '--for=delete',
          'service',
          '-n',
          this.namespace,
          '-l',
          `gateway.networking.k8s.io/gateway-name=${gateway}`,
          `--timeout=${this.timeout}`,
        ]);
      } catch (error) {
        throw new Error(
          `The load balancer of Gateway '${gateway}' in '${this.namespace}' still exists. Keep the AWS Load Balancer Controller installed and clean up again: ${error.message}`
        );
      }
    }
  }

  // Helm deletes these too. This covers a namespace adopted before a failed first install and
  // waits for the ones an interrupted cleanup left terminating.
  async #deleteOwnedNamespaces(context) {
    const namespaces = this.dryRun
      ? [this.config.adoptNamespace && this.namespace].filter(Boolean)
      : await this.#ownedNamespaces(context);
    if (!namespaces.length) return;
    await this.#kubectl(context, [
      'delete',
      'namespace',
      ...namespaces,
      '--ignore-not-found',
      `--timeout=${this.timeout}`,
    ]);
  }

  async #ownedNamespaces(context) {
    const { stdout } = await this.#kubectl(context, ['get', 'namespaces', '-o', 'json']);
    return (JSON.parse(stdout || '{}').items || [])
      .filter(({ metadata: { annotations = {} } }) => {
        return (
          annotations[RELEASE_NAME] === this.config.releaseName &&
          annotations[RELEASE_NAMESPACE] === this.namespace &&
          annotations['helm.sh/resource-policy'] !== 'keep'
        );
      })
      .map(({ metadata }) => metadata.name);
  }
}
