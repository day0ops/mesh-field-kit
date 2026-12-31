import { AddonFeature } from '../../src/lib/feature.js';
import {
  KubernetesHelper,
  CommandRunner,
  nlbSourceRangeAnnotations,
} from '../../src/lib/common.js';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readFile, readdir, writeFile, unlink } from 'fs/promises';
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { resolveChartVersions } from './versions.js';
import { tempoS3Settings } from './tempo-s3.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CONFIG_DIR = join(__dirname, 'config');
const DASHBOARDS_DIR = join(__dirname, 'dashboards');
const PRIORITY_CLASS = 'telemetry-pinned';

// Helm chart repo
const OTEL_HELM_REPO = 'https://open-telemetry.github.io/opentelemetry-helm-charts';

// Agent mode (spoke/remote clusters)
const OTEL_METRICS_RELEASE = 'opentelemetry-collector-metrics';
const OTEL_LOGS_RELEASE = 'opentelemetry-collector-logs';
const OTEL_TRACES_RELEASE = 'opentelemetry-collector-traces';

// East full mode also uses same release names — no -full suffix (both clusters same names, different k8s clusters)
const OTEL_GATEWAY_RELEASE = 'opentelemetry-collector-gateway';

// Solo COP Grafana dashboards
// Source: https://github.com/solo-io/solo-cop/tree/main/tools/grafana
const SOLO_COP_GRAFANA_BASE =
  'https://raw.githubusercontent.com/solo-io/solo-cop/main/tools/grafana';
const SOLO_COP_DASHBOARDS = [
  'istio-performance-dashboard',
  'istio-peering-dashboard',
  'istio-global-services-dashboard',
];

// Escape a value for Helm's --set-string: its strvals parser treats an unescaped
// comma as a key=value separator and a backslash as an escape character, either of
// which would corrupt a credential that contains them.
const helmSetEscape = value => String(value).replace(/\\/g, '\\\\').replace(/,/g, '\\,');

// Exported for testing: merges enableUserWorkload: true into existing cluster-monitoring-config
// YAML content without clobbering other keys the config may already carry.
export function mergeUserWorkloadConfig(existingYaml, yamlLib) {
  const config = existingYaml?.trim() ? yamlLib.load(existingYaml) || {} : {};
  config.enableUserWorkload = true;
  return config;
}

// Exported for testing: reads the cluster-monitoring-config ConfigMap's config.yaml key.
// NotFound (Kubernetes' standard reason string, present on stderr) means a genuinely fresh
// cluster with no ConfigMap yet, so it's treated as empty content. Any other read failure
// (RBAC denial, wrong context, transient API error, ...) throws rather than being treated as
// empty, since this ConfigMap is cluster-wide and a blind merge could clobber real content.
export async function readClusterMonitoringConfigYaml(ctxArgs) {
  const existing = await CommandRunner.run(
    'oc',
    [
      ...ctxArgs,
      'get',
      'configmap',
      'cluster-monitoring-config',
      '-n',
      'openshift-monitoring',
      '-o',
      'jsonpath={.data.config\\.yaml}',
    ],
    { ignoreError: true, captureOutput: true }
  );

  if (existing.exitCode === 0) {
    return existing.stdout ?? '';
  }
  if (/NotFound/.test(existing.stderr ?? '')) {
    return '';
  }
  throw new Error(
    'Failed to read openshift-monitoring/cluster-monitoring-config, so it cannot be safely ' +
      'merged with enableUserWorkload: true. Refusing to proceed since this ConfigMap is ' +
      `cluster-wide and applying blind could clobber it. Underlying error: ${existing.stderr?.trim() || existing.message}`
  );
}

// Exported for testing: polls the given ConfigMap until OpenShift's service-ca-operator
// populates its service-ca.crt key (injected via the service.beta.openshift.io/inject-cabundle
// annotation on the ConfigMap), then returns the CA bundle. Mirrors the #waitForSecret polling
// pattern in addons/spire/index.js.
export async function waitForCaBundleConfigMap(cmName, namespace, ctxArgs, timeoutMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await CommandRunner.run(
      'oc',
      [
        ...ctxArgs,
        'get',
        'configmap',
        cmName,
        '-n',
        namespace,
        '-o',
        'jsonpath={.data.service-ca\\.crt}',
      ],
      { ignoreError: true, captureOutput: true }
    );
    if (result.exitCode === 0 && result.stdout?.trim()) {
      return result.stdout;
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  throw new Error(
    `ConfigMap '${cmName}' in '${namespace}' was not populated with service-ca.crt ` +
      'within timeout - the OpenShift service-ca-operator may not be running'
  );
}

/**
 * Telemetry Feature
 *
 * Installs a full observability stack for Istio Ambient mesh:
 * - Prometheus + Grafana (kube-prometheus-stack)
 * - Grafana Tempo Distributed (trace aggregation, OTLP receiver)
 * - Grafana Loki (log aggregation)
 * - Grafana Alloy (log scraping from pods)
 * - OTel collectors (full mode only): standard 3-collector set (metrics/logs/traces) + cross-cluster gateway
 *
 * Scrape targets (per docs):
 * - istiod    — control plane metrics
 * - ztunnel   — L4 proxy metrics (ambient mode)
 * - gateway   — waypoint + east-west gateway metrics
 *
 * Dashboards (from Solo COP, downloaded at install or from local dashboards/):
 * - istio-performance-dashboard
 * - istio-peering-dashboard
 * - istio-global-services-dashboard
 * - istio-envoy-dashboard (local only — Envoy memory + details panels)
 *
 * Datasources (managed as ConfigMap grafana-datasources with grafana_datasource=1):
 * - Prometheus (default), Tempo, Loki
 * - URLs use this.namespace so non-default namespaces work correctly
 *
 * Configuration (mode: 'full'):
 * {
 * Profile YAML: set chartVersions on the addon entry (sibling of config), or under config.
 *   version: string,              // Shorthand for chartVersions.otel (opentelemetry-collector)
 *   chartVersions: {              // Helm chart version overrides
 *     kube-prom-stack: string,    // kube-prometheus-stack (default: 92.8.0)
 *     loki: string,               // grafana/loki (default: 7.3.0)
 *     tempo: string,              // grafana/tempo-distributed (default: 1.61.3)
 *     alloy: string,              // grafana/alloy (default: 1.13.1)
 *     otel: string,               // opentelemetry-collector (default: 0.176.0)
 *   },
 *   namespace: string,            // Default: 'telemetry'
 *   platform: string,             // 'openshift' passes --skip-crds to kube-prometheus-stack -
 *                                 // OpenShift's own cluster-monitoring-operator already owns the
 *                                 // monitoring.coreos.com CRD group (AlertmanagerConfig, Prometheus,
 *                                 // etc.); installing them again causes a field-manager conflict
 *                                 // with the cluster-version-operator. Confirmed live.
 *   prometheusMode: string,       // Default: 'embedded'. 'managed' (requires platform: openshift)
 *                                 // skips deploying Prometheus/Alertmanager/prometheus-operator
 *                                 // entirely and integrates with OpenShift's user-workload-monitoring
 *                                 // instead - see docs/superpowers/specs/2026-09-21-rosa-managed-
 *                                 // prometheus-integration-design.md. Grafana is still deployed by
 *                                 // this addon (OpenShift doesn't ship it); Tempo/Loki/Alloy are
 *                                 // unaffected by this setting in either mode. Also switches the
 *                                 // local metrics OTel collector AND the cross-cluster gateway
 *                                 // collector's metrics exporter from prometheusremotewrite
 *                                 // (targeting our own in-cluster Prometheus, which doesn't exist
 *                                 // in managed mode) to a pull-based prometheus exporter scraped
 *                                 // via each chart's serviceMonitor.enabled.
 *   enableLogs: boolean,          // Default: true  — install Loki + Alloy
 *   enableTraces: boolean,        // Default: true  — install Tempo
 *   enableMetrics: boolean,       // Default: true  — install Prometheus scrape configs
 *   metricsScrapeInterval: string, // Default: '30s'. For istiod, ztunnel, gateways and kgateway
 *   retention: string,            // Default: '120h' — metrics/logs/traces retention
 *   tempoS3: {                    // Optional: keep traces in this S3 bucket instead of the in-cluster MinIO
 *     bucket: string,             // Existing bucket. Its lifecycle is not managed here
 *     region: string,             // Region of the bucket. Tempo 2.9 fails on ones it does not know, e.g. ap-southeast-6
 *     roleArn: string,            // IAM role for the `tempo` service account (IRSA)
 *   },
 *   grafanaServiceType: string,   // Default: 'ClusterIP'
 *   nodeSelector: object,         // Default: {}
 *   grafanaHostname: string,      // Optional: external-dns hostname for Grafana
 *   prometheusHostname: string,   // Optional: external-dns hostname for Prometheus
 *   tempoHostname: string,        // Optional: external-dns hostname for Tempo
 *   lokiHostname: string,         // Optional: external-dns hostname for Loki
 *   installDashboards: boolean,   // Default: true
 *   globalExport: boolean,        // Default: false — label Loki/Tempo/Prometheus as global services
 * }
 *
 * Configuration (mode: 'agent'):
 * {
 *   version: string,                     // Shorthand for chartVersions.otel
 *   chartVersions: { alloy: string, otel: string },
 *   namespace: string,                   // Default: 'telemetry'
 *   otelGatewayEndpoint: string,         // Required: east OTel gateway gRPC endpoint (e.g. opentelemetry-collector-gateway.telemetry.mesh.internal:4317)
 *   metricsScrapeInterval: string,       // Default: '30s'. As in full mode
 *   lokiPushUrl: string,                 // Required: east Loki push URL for Alloy (e.g. http://loki.telemetry.mesh.internal:3100/loki/api/v1/push)
 * }
 *
 * In full mode, requires the following environment variables (no defaults -
 * deploy fails cleanly via validate() if either is unset):
 *   GRAFANA_ADMIN_USERNAME - Grafana admin login username
 *   GRAFANA_ADMIN_PASSWORD - Grafana admin login password
 */
export class TelemetryFeature extends AddonFeature {
  constructor(name, config) {
    super(name, config);
    this.mode = config.mode || 'full';
    this.namespace = config.namespace || 'telemetry';
    const versions = resolveChartVersions(config);
    this.otelChartVersion = versions.otel;
    this.prometheusStackVersion = versions['kube-prom-stack'];
    this.lokiVersion = versions.loki;
    this.tempoVersion = versions.tempo;
    this.alloyVersion = versions.alloy;
    this.kubeContext = config.kubeContext || null;
    this.soloUiNamespace = config.soloUiNamespace || 'solo-enterprise';
    this.clusterName = config.clusterName || '';
    this.openshift = config.platform === 'openshift';
    this.prometheusMode = config.prometheusMode || 'embedded';
    this.metricsScrapeInterval = config.metricsScrapeInterval || '30s';

    if (this.mode === 'agent') {
      this.otelGatewayEndpoint = config.otelGatewayEndpoint || null;
      this.lokiPushUrl = config.lokiPushUrl || null;
    } else {
      this.enableLogs = config.enableLogs !== false;
      this.enableTraces = config.enableTraces !== false;
      this.enableMetrics = config.enableMetrics !== false;
      this.retention = config.retention || '120h';
      this.tempoS3 = config.tempoS3 || null;
      this.grafanaServiceType = config.grafanaServiceType || 'ClusterIP';
      this.nodeSelector = config.nodeSelector || {};
      this.sourceRanges = config.sourceRanges || null;
      this.grafanaHostname = config.grafanaHostname || '';
      this.prometheusHostname = config.prometheusHostname || '';
      this.tempoHostname = config.tempoHostname || '';
      this.lokiHostname = config.lokiHostname || '';
      this.shouldInstallDashboards = config.installDashboards !== false;
      this.database = config.database || null;
      this.storageClass = this.database?.storageClass || config.storageClass || '';
      this.storageSize = this.database?.storageSize || config.storageSize || '50Gi';
      this.grafanaTls = config.grafanaTls || null;
      this.grafanaOidc = config.grafanaOidc || null;
      this.globalExport = config.globalExport === true;
      this.shouldInstallOtelCollectors = config.installOtelCollectors !== false;
      this.grafanaAdminUsername = process.env.GRAFANA_ADMIN_USERNAME || '';
      this.grafanaAdminPassword = process.env.GRAFANA_ADMIN_PASSWORD || '';
    }
  }

  validate() {
    if (this.mode === 'agent') {
      const missing = ['otelGatewayEndpoint', 'lokiPushUrl'].filter(f => !this[f]);
      if (missing.length) {
        throw new Error(`telemetry agent mode requires: ${missing.join(', ')}`);
      }
      return true;
    }
    if (this.tempoS3) {
      // A leftover {{...}} means the infra has no workload storage
      const missing = ['bucket', 'region', 'roleArn'].filter(
        f => !this.tempoS3[f] || this.tempoS3[f].includes('{{')
      );
      if (missing.length) {
        throw new Error(`telemetry tempoS3 requires: ${missing.join(', ')}`);
      }
    }
    if (!['embedded', 'managed'].includes(this.prometheusMode)) {
      throw new Error(
        `Invalid prometheusMode '${this.prometheusMode}'. Must be: embedded, managed`
      );
    }
    if (this.prometheusMode === 'managed' && !this.openshift) {
      throw new Error(
        "prometheusMode: managed requires platform: openshift - it integrates with OpenShift's " +
          'user-workload-monitoring and Thanos Querier, which have no equivalent on other clouds.'
      );
    }
    const missing = [
      !this.grafanaAdminUsername && 'GRAFANA_ADMIN_USERNAME',
      !this.grafanaAdminPassword && 'GRAFANA_ADMIN_PASSWORD',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(
        `Telemetry requires the following environment variable(s) to be set: ${missing.join(', ')}.\n` +
          'Set them before deploying, e.g.:\n' +
          '  export GRAFANA_ADMIN_USERNAME="admin"\n' +
          '  export GRAFANA_ADMIN_PASSWORD="<your-password>"'
      );
    }
    return true;
  }

  /**
   * Override applyYamlFile to resolve paths from this addon's config/ directory
   * instead of the features/ directory used by the base class.
   */
  async applyYamlFile(filename, overrides = {}, context = null) {
    const yaml = (await import('js-yaml')).default;
    const configPath = join(CONFIG_DIR, filename);

    try {
      const content = await readFile(configPath, 'utf8');
      let resource = yaml.load(content);

      if (resource.metadata && resource.metadata.namespace !== this.namespace) {
        resource.metadata.namespace = this.namespace;
      }

      if (Object.keys(overrides).length > 0) {
        resource = this.deepMerge(resource, overrides);
      }

      await this.applyResource(resource, context);
    } catch (error) {
      throw new Error(`Failed to apply YAML file ${filename}: ${error.message}`);
    }
  }

  /**
   * Apply a YAML file containing multiple documents (separated by ---)
   */
  async applyMultiDocYamlFile(filename, context = null) {
    const yaml = (await import('js-yaml')).default;
    const configPath = join(CONFIG_DIR, filename);

    try {
      const content = await readFile(configPath, 'utf8');
      const documents = yaml.loadAll(content);
      for (const doc of documents) {
        if (doc) {
          await this.applyResource(doc, context);
        }
      }
    } catch (error) {
      throw new Error(`Failed to apply multi-doc YAML file ${filename}: ${error.message}`);
    }
  }

  /**
   * Build Helm --set args for nodeSelector
   * @param {string} prefix - Helm values path prefix (e.g., 'grafana')
   */
  buildNodeSelectorArgs(prefix) {
    const args = [];
    const pathPrefix = prefix ? `${prefix}.` : '';
    for (const [key, value] of Object.entries(this.nodeSelector)) {
      args.push('--set', `${pathPrefix}nodeSelector.${key}=${value}`);
    }
    return args;
  }

  /**
   * Write a temporary Helm values file with Grafana OIDC (generic_oauth) config.
   * Disables the login form so only Keycloak-authenticated users can access Grafana.
   * Returns the temp file path — caller must delete it after Helm runs.
   */
  async buildGrafanaOidcValuesFile() {
    const yaml = (await import('js-yaml')).default;
    const { issuerUrl, clientId, clientSecret, adminGroup = 'grafana-admins' } = this.grafanaOidc;
    const roleAttrPath = `contains(Groups[*], '${adminGroup}') && 'Admin' || 'Viewer'`;

    const values = {
      grafana: {
        assertNoLeakedSecrets: false,
        'grafana.ini': {
          server: {
            root_url: `https://${this.grafanaHostname}`,
          },
          auth: {
            disable_login_form: true,
            oauth_auto_login: true,
          },
          'auth.generic_oauth': {
            enabled: true,
            name: 'Keycloak',
            allow_sign_up: true,
            client_id: clientId,
            client_secret: clientSecret,
            scopes: 'openid email profile offline_access',
            auth_url: `${issuerUrl}/protocol/openid-connect/auth`,
            token_url: `${issuerUrl}/protocol/openid-connect/token`,
            api_url: `${issuerUrl}/protocol/openid-connect/userinfo`,
            role_attribute_path: roleAttrPath,
            use_pkce: true,
          },
        },
      },
    };

    const tempFile = join(tmpdir(), `grafana-oidc-${Date.now()}.yaml`);
    await writeFile(tempFile, yaml.dump(values, { lineWidth: -1 }), 'utf8');
    return tempFile;
  }

  /**
   * Apply cert-manager Certificate, Gateway API Gateway, and HTTPRoute for Grafana HTTPS.
   * All three resources land in this.namespace (telemetry) so no cross-namespace
   * ReferenceGrant is needed — the cert secret and Gateway are co-located.
   */
  async applyGrafanaHttpsResources() {
    const hostname = this.grafanaHostname;
    const secretName = this.grafanaTls.secretName || 'grafana-tls';
    const issuerName = this.grafanaTls.issuer || 'letsencrypt-dns';

    this.log(`Configuring HTTPS for Grafana at https://${hostname}...`, 'info');

    await this.applyYamlFile(
      'grafana-certificate.yaml',
      {
        spec: {
          secretName,
          issuerRef: { name: issuerName },
          dnsNames: [hostname],
        },
      },
      this.kubeContext
    );

    await this.applyYamlFile(
      'grafana-gateway.yaml',
      {
        spec: {
          listeners: [
            {
              name: 'https',
              port: 443,
              protocol: 'HTTPS',
              hostname,
              tls: {
                mode: 'Terminate',
                certificateRefs: [{ group: '', name: secretName, kind: 'Secret' }],
              },
              allowedRoutes: { namespaces: { from: 'All' } },
            },
          ],
          infrastructure: { annotations: nlbSourceRangeAnnotations(this.sourceRanges) },
        },
      },
      this.kubeContext
    );

    await this.applyYamlFile(
      'grafana-httproute.yaml',
      {
        spec: {
          hostnames: [hostname],
          rules: [
            {
              backendRefs: [{ name: 'kube-prometheus-stack-grafana', port: 80 }],
              matches: [{ path: { type: 'PathPrefix', value: '/' } }],
            },
          ],
        },
      },
      this.kubeContext
    );

    await this.applyYamlFile('grafana-gateway-telemetry.yaml', {}, this.kubeContext);

    this.log('Grafana HTTPS resources applied', 'info');
  }

  async deploy() {
    if (this.mode === 'agent') {
      return this.deployAgent();
    }
    return this.deployFull();
  }

  async deployFull() {
    this.log('Installing telemetry stack...', 'info');

    await KubernetesHelper.ensureNamespace(this.namespace, this.spinner, this.kubeContext);
    // Label for Ambient mesh so peering controller exports ServiceEntries to remote clusters
    await KubernetesHelper.labelNamespaceForDataplaneMode(
      this.namespace,
      'ambient',
      this.kubeContext,
      { quiet: true }
    );
    this.log(`Namespace '${this.namespace}' ready`, 'info');
    await this.applyMultiDocYamlFile('priority-class.yaml', this.kubeContext);

    if (this.prometheusMode === 'managed') {
      await this.#enableUserWorkloadMonitoring();
    }

    // Tempo first — Grafana datasource config needs its endpoint
    if (this.enableTraces) {
      await this.installTempo();
    }

    // Loki + Alloy — Grafana datasource config needs Loki endpoint
    if (this.enableLogs) {
      await this.installLoki();
      await this.installAlloy();
    }

    // Prometheus + Grafana (datasources reference Tempo + Loki if enabled)
    await this.installPrometheusStack();

    // OTel collectors (full mode only) — receives from local mesh + gateway for cross-cluster
    if (this.shouldInstallOtelCollectors) {
      await this.installOtelCollectors();
      await this.installOtelGateway();
      // gloo-extensions-config is operator-only (gloo-mesh namespace). Helm-based installs
      // configure tracing via istiod/ztunnel Helm values in the profile instead.
    }

    if (this.grafanaTls?.enabled && this.grafanaHostname) {
      await this.applyGrafanaHttpsResources();
    }

    await this.installDatasources();

    if (this.shouldInstallDashboards) {
      await this.installDashboards();
    }

    if (this.globalExport) {
      await this.exportGlobalServices();
    }

    let accessHint;
    if (this.grafanaTls?.enabled && this.grafanaHostname) {
      accessHint = `Access at https://${this.grafanaHostname}/`;
    } else if (this.grafanaServiceType === 'LoadBalancer') {
      accessHint = `kubectl get svc kube-prometheus-stack-grafana -n ${this.namespace}`;
    } else {
      accessHint = `kubectl port-forward svc/kube-prometheus-stack-grafana -n ${this.namespace} 3000:80 then open http://localhost:3000/ (login: ${this.grafanaAdminUsername} / $GRAFANA_ADMIN_PASSWORD)`;
    }
    this.log(`Telemetry stack installed. ${accessHint}`, 'success');
  }

  /**
   * Install standard 3 OTel collectors in full mode (east cluster only).
   * Installs:
   *   1. metrics — scrapes local mesh control planes
   *   2. logs — receives OTLP logs from local gateways
   *   3. traces — receives OTLP from local gateways
   */
  async installOtelCollectors() {
    this.log('Installing OTel collectors (metrics/logs/traces)...', 'info');
    const helmCtxArgs = this.kubeContext ? ['--kube-context', this.kubeContext] : [];
    const replacements = {
      '{{TELEMETRY_NAMESPACE}}': this.namespace,
      '{{SOLO_UI_NAMESPACE}}': this.soloUiNamespace,
      '{{CLUSTER_NAME}}': this.clusterName,
      '{{METRICS_SCRAPE_INTERVAL}}': this.metricsScrapeInterval,
    };
    const fill = tmpl =>
      Object.entries(replacements).reduce((s, [k, v]) => s.replaceAll(k, v), tmpl);

    const metricsValuesFile =
      this.prometheusMode === 'managed'
        ? 'otel-metrics-managed-values.yaml'
        : 'otel-metrics-values.yaml';
    await this.installOtelChart(
      OTEL_METRICS_RELEASE,
      fill(readFileSync(join(CONFIG_DIR, metricsValuesFile), 'utf8')),
      helmCtxArgs
    );
    await this.installOtelChart(
      OTEL_LOGS_RELEASE,
      fill(readFileSync(join(CONFIG_DIR, 'otel-logs-values.yaml'), 'utf8')),
      helmCtxArgs
    );
    await this.installOtelChart(
      OTEL_TRACES_RELEASE,
      fill(readFileSync(join(CONFIG_DIR, 'otel-traces-values.yaml'), 'utf8')),
      helmCtxArgs
    );
    this.log('OTel collectors installed', 'info');
  }

  /**
   * Install OTel gateway collector in full mode (east cluster only).
   * The gateway acts as central fan-out for cross-cluster signals from west cluster.
   * In managed prometheusMode, its metrics exporter switches to pull-based (see
   * otel-gateway-managed-values.yaml), same as installOtelCollectors()'s metrics collector.
   */
  async installOtelGateway() {
    this.log('Installing OTel gateway (cross-cluster receiver)...', 'info');
    const helmCtxArgs = this.kubeContext ? ['--kube-context', this.kubeContext] : [];
    const replacements = {
      '{{TELEMETRY_NAMESPACE}}': this.namespace,
      '{{SOLO_UI_NAMESPACE}}': this.soloUiNamespace,
    };
    const fill = tmpl =>
      Object.entries(replacements).reduce((s, [k, v]) => s.replaceAll(k, v), tmpl);

    const gatewayValuesFile =
      this.prometheusMode === 'managed'
        ? 'otel-gateway-managed-values.yaml'
        : 'otel-gateway-values.yaml';
    await this.installOtelChart(
      OTEL_GATEWAY_RELEASE,
      fill(readFileSync(join(CONFIG_DIR, gatewayValuesFile), 'utf8')),
      helmCtxArgs
    );
    this.log('OTel gateway installed', 'info');
  }

  /**
   * Apply gloo-extensions-config ConfigMap in gloo-mesh namespace.
   * Configures ztunnel OTLP tracing and istiod OTel tracing to the local otel-traces collector.
   * Same config on both full (east) and agent (west) clusters — OTEL_TRACES_RELEASE is the same name.
   */
  async applyAmbientTracingConfig() {
    const fqdn = `${OTEL_TRACES_RELEASE}.${this.namespace}.svc.cluster.local`;
    this.log(`Applying ambient tracing config → ${fqdn}`, 'info');
    await this.applyResource(
      {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name: 'gloo-extensions-config',
          namespace: 'gloo-mesh',
        },
        data: {
          'values.istio-ztunnel': [
            'l7Telemetry:',
            '  distributedTracing:',
            '    enabled: true',
            `    otlpEndpoint: "http://${fqdn}:4317"`,
          ].join('\n'),
          'values.istiod': [
            'meshConfig:',
            '  enableTracing: true',
            '  extensionProviders:',
            '  - name: mesh-tracing',
            '    opentelemetry:',
            '      port: 4317',
            `      service: ${fqdn}`,
          ].join('\n'),
        },
      },
      this.kubeContext
    );

    // Activate OTel tracing provider mesh-wide via Telemetry API
    await this.applyResource(
      {
        apiVersion: 'telemetry.istio.io/v1',
        kind: 'Telemetry',
        metadata: {
          name: 'mesh-default-tracing',
          namespace: 'istio-system',
          labels: {
            'app.kubernetes.io/managed-by': 'mesh-demo',
            'ambient.demo/feature': 'telemetry',
          },
        },
        spec: {
          tracing: [{ providers: [{ name: 'mesh-tracing' }], randomSamplingPercentage: 100 }],
        },
      },
      this.kubeContext
    );

    this.log('Ambient tracing config applied', 'info');
  }

  /**
   * Label OTel gateway as a global service so remote (agent-mode) clusters can reach it.
   * - opentelemetry-collector-gateway: spoke OTel agents send all OTLP signals (metrics/logs/traces) here
   * Loki, Prometheus, and Tempo are NOT exported — all signals route through the gateway.
   */
  async exportGlobalServices() {
    this.log('Exporting OTel gateway as global service...', 'info');
    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    await KubernetesHelper.kubectl([
      ...ctxArgs,
      'label',
      'service',
      OTEL_GATEWAY_RELEASE,
      '-n',
      this.namespace,
      'solo.io/service-scope=global',
      '--overwrite',
    ]);
    this.log('OTel gateway labeled as global service', 'info');
  }

  /**
   * Deploy telemetry agent on a spoke/remote cluster.
   * Installs OTel collectors (metrics/logs/traces) + Alloy.
   * No local storage — all telemetry ships cross-cluster to the east management cluster.
   */
  async deployAgent() {
    this.log('Installing telemetry agent (OTel collectors + Alloy)...', 'info');

    await KubernetesHelper.ensureNamespace(this.namespace, this.spinner, this.kubeContext);
    // Label for Ambient mesh so ztunnel proxies DNS — required to resolve *.mesh.internal hostnames (e.g. otel-gateway)
    await KubernetesHelper.labelNamespaceForDataplaneMode(
      this.namespace,
      'ambient',
      this.kubeContext,
      { quiet: true }
    );
    this.log(`Namespace '${this.namespace}' ready`, 'info');
    await this.applyMultiDocYamlFile('priority-class.yaml', this.kubeContext);

    const helmCtxArgs = this.kubeContext ? ['--kube-context', this.kubeContext] : [];
    const replacements = {
      '{{OTEL_GATEWAY_ENDPOINT}}': this.otelGatewayEndpoint,
      '{{LOKI_PUSH_URL}}': this.lokiPushUrl,
      '{{CLUSTER_NAME}}': this.clusterName,
      '{{METRICS_SCRAPE_INTERVAL}}': this.metricsScrapeInterval,
    };
    const fill = tmpl =>
      Object.entries(replacements).reduce((s, [k, v]) => s.replaceAll(k, v), tmpl);

    await this.installOtelChart(
      OTEL_METRICS_RELEASE,
      fill(readFileSync(join(CONFIG_DIR, 'otel-metrics-agent-values.yaml'), 'utf8')),
      helmCtxArgs
    );
    await this.installOtelChart(
      OTEL_LOGS_RELEASE,
      fill(readFileSync(join(CONFIG_DIR, 'otel-logs-agent-values.yaml'), 'utf8')),
      helmCtxArgs
    );
    await this.installOtelChart(
      OTEL_TRACES_RELEASE,
      fill(readFileSync(join(CONFIG_DIR, 'otel-traces-agent-values.yaml'), 'utf8')),
      helmCtxArgs
    );

    await this.installAlloyAgent(
      fill(readFileSync(join(CONFIG_DIR, 'alloy-agent-values.yaml'), 'utf8')),
      helmCtxArgs
    );

    this.log(
      'Telemetry agent installed. All signals → east OTel gateway; pod logs → east Loki (Alloy)',
      'success'
    );
  }

  async installOtelChart(release, valuesContent, helmCtxArgs) {
    const valuesFile = join(tmpdir(), `.telemetry-${release}-${process.pid}.yaml`);
    writeFileSync(valuesFile, valuesContent);
    try {
      await KubernetesHelper.helm(
        [
          'upgrade',
          '-i',
          release,
          'opentelemetry-collector',
          '--repo',
          OTEL_HELM_REPO,
          '--version',
          this.otelChartVersion,
          '--set',
          'mode=deployment',
          '--set',
          'image.repository=ghcr.io/open-telemetry/opentelemetry-collector-releases/opentelemetry-collector-contrib',
          '--set',
          'command.name=otelcol-contrib',
          '-n',
          this.namespace,
          '--create-namespace',
          '-f',
          valuesFile,
          ...helmCtxArgs,
        ],
        { spinner: this.spinner }
      );
    } finally {
      if (existsSync(valuesFile)) {
        try {
          unlinkSync(valuesFile);
        } catch {
          /* best effort */
        }
      }
    }
  }

  async installAlloyAgent(valuesContent, helmCtxArgs) {
    this.log('Installing Grafana Alloy (agent)...', 'info');
    const valuesFile = join(tmpdir(), `.telemetry-alloy-agent-${process.pid}.yaml`);
    writeFileSync(valuesFile, valuesContent);
    try {
      await CommandRunner.run(
        'helm',
        ['repo', 'add', 'grafana', 'https://grafana.github.io/helm-charts'],
        { ignoreError: true }
      );
      await CommandRunner.run('helm', ['repo', 'update', 'grafana'], { ignoreError: true });
      await KubernetesHelper.helm(
        [
          'upgrade',
          '-i',
          'alloy',
          'grafana/alloy',
          '--version',
          this.alloyVersion,
          '-n',
          this.namespace,
          '--create-namespace',
          '-f',
          valuesFile,
          ...helmCtxArgs,
        ],
        { spinner: this.spinner }
      );
    } finally {
      if (existsSync(valuesFile)) {
        try {
          unlinkSync(valuesFile);
        } catch {
          /* best effort */
        }
      }
    }
    await this.waitForDaemonSet('alloy', 120);
    this.log('Alloy installed', 'info');
  }

  /**
   * Install Grafana Tempo Distributed (trace aggregation with OTLP receiver)
   */
  async installTempo() {
    this.log('Installing Grafana Tempo...', 'info');

    await CommandRunner.run(
      'helm',
      ['repo', 'add', 'grafana', 'https://grafana.github.io/helm-charts'],
      { ignoreError: true }
    );
    await CommandRunner.run('helm', ['repo', 'update', 'grafana'], { ignoreError: true });

    const helmArgs = [
      'upgrade',
      '-i',
      'tempo',
      'grafana/tempo-distributed',
      '-n',
      this.namespace,
      '--version',
      this.tempoVersion,
      '-f',
      join(CONFIG_DIR, 'tempo-values.yaml'),
      '--create-namespace',
      '--set',
      `compactor.config.compaction.block_retention=${this.retention}`,
      ...(this.tempoHostname
        ? [
            '--set',
            `queryFrontend.service.annotations.external-dns\\.kubernetes\\.io/hostname=${this.tempoHostname}`,
            ...Object.entries(nlbSourceRangeAnnotations(this.sourceRanges)).flatMap(
              ([key, value]) => [
                '--set',
                `queryFrontend.service.annotations.${key.replace(/\./g, '\\.')}=${helmSetEscape(value)}`,
              ]
            ),
          ]
        : []),
      ...(this.storageClass
        ? [
            '--set',
            `ingester.persistence.storageClass=${this.storageClass}`,
            '--set',
            `ingester.persistence.size=${this.storageSize}`,
            '--set',
            `compactor.persistence.storageClass=${this.storageClass}`,
            '--set',
            `compactor.persistence.size=${this.storageSize}`,
            '--set',
            `metricsGenerator.persistence.storageClass=${this.storageClass}`,
            '--set',
            `metricsGenerator.persistence.size=${this.storageSize}`,
          ]
        : []),
      ...(this.storageClass && !this.tempoS3
        ? [
            '--set',
            `minio.persistence.storageClass=${this.storageClass}`,
            '--set',
            `minio.persistence.size=${this.storageSize}`,
          ]
        : []),
      ...(this.tempoS3 ? tempoS3Settings(this.tempoS3).flatMap(setting => ['--set', setting]) : []),
      ...(this.kubeContext ? ['--kube-context', this.kubeContext] : []),
    ];
    await KubernetesHelper.helm(helmArgs, { spinner: this.spinner });
    await KubernetesHelper.assertHelmDeployed('tempo', this.namespace, this.kubeContext);

    // Not helm --wait: the chart creates the MinIO bucket in a hook that runs
    // after the wait, and Tempo cannot become ready without it.
    await KubernetesHelper.kubectl(
      [
        ...(this.kubeContext ? [`--context=${this.kubeContext}`] : []),
        'rollout',
        'status',
        'deployment,statefulset',
        '-l',
        'app.kubernetes.io/instance=tempo',
        '-n',
        this.namespace,
        '--timeout=300s',
      ],
      { spinner: this.spinner }
    );
    this.log('Tempo installed', 'info');
  }

  /**
   * Install Grafana Loki (log aggregation)
   */
  async installLoki() {
    this.log('Installing Grafana Loki...', 'info');

    await CommandRunner.run(
      'helm',
      ['repo', 'add', 'grafana', 'https://grafana.github.io/helm-charts'],
      { ignoreError: true }
    );
    await CommandRunner.run('helm', ['repo', 'update', 'grafana'], { ignoreError: true });

    const helmArgs = [
      'upgrade',
      '-i',
      'loki',
      'grafana/loki',
      '-n',
      this.namespace,
      '--version',
      this.lokiVersion,
      '-f',
      join(CONFIG_DIR, 'loki-values.yaml'),
      '--create-namespace',
      '--wait',
      '--set',
      `loki.limits_config.retention_period=${this.retention}`,
      '--set',
      `loki.limits_config.reject_old_samples_max_age=${this.retention}`,
      ...(this.lokiHostname
        ? [
            '--set',
            `singleBinary.service.annotations.external-dns\\.kubernetes\\.io/hostname=${this.lokiHostname}`,
            ...Object.entries(nlbSourceRangeAnnotations(this.sourceRanges)).flatMap(
              ([key, value]) => [
                '--set',
                `singleBinary.service.annotations.${key.replace(/\./g, '\\.')}=${helmSetEscape(value)}`,
              ]
            ),
          ]
        : []),
      ...this.buildNodeSelectorArgs('singleBinary'),
      ...(this.storageClass
        ? [
            '--set',
            `minio.storageClass=${this.storageClass}`,
            '--set',
            `minio.persistence.size=${this.storageSize}`,
            '--set',
            `singleBinary.persistence.storageClass=${this.storageClass}`,
            '--set',
            `singleBinary.persistence.size=${this.storageSize}`,
          ]
        : []),
      ...(this.kubeContext ? ['--kube-context', this.kubeContext] : []),
    ];
    await KubernetesHelper.helm(helmArgs, { spinner: this.spinner });
    await KubernetesHelper.assertHelmDeployed('loki', this.namespace, this.kubeContext);

    await this.waitForStatefulSet('loki', 120);
    this.log('Loki installed', 'info');
  }

  /**
   * Install Grafana Alloy (pod log scraping DaemonSet)
   */
  async installAlloy() {
    this.log('Installing Grafana Alloy for log collection...', 'info');

    const helmArgs = [
      'upgrade',
      '-i',
      'alloy',
      'grafana/alloy',
      '-n',
      this.namespace,
      '--version',
      this.alloyVersion,
      '-f',
      join(CONFIG_DIR, 'alloy-values.yaml'),
      '--create-namespace',
      '--wait',
      ...(this.kubeContext ? ['--kube-context', this.kubeContext] : []),
    ];
    await KubernetesHelper.helm(helmArgs, { spinner: this.spinner });
    await KubernetesHelper.assertHelmDeployed('alloy', this.namespace, this.kubeContext);

    await this.waitForDaemonSet('alloy', 120);
    this.log('Alloy installed', 'info');
  }

  /**
   * Build the Helm args for installing kube-prometheus-stack.
   * Extracted from installPrometheusStack() so the resulting array is unit-testable
   * without making live Helm/kubectl calls.
   */
  buildPrometheusStackHelmArgs() {
    // The datasources sidecar reloads Grafana via its admin-only API, so the reload
    // URL must carry the same admin credentials. Credentials are URL-encoded because
    // they are operator-supplied and embedded in the userinfo section of a URL.
    const reloadUser = encodeURIComponent(this.grafanaAdminUsername);
    const reloadPass = encodeURIComponent(this.grafanaAdminPassword);
    const grafanaReloadURL = `http://${reloadUser}:${reloadPass}@localhost:3000/api/admin/provisioning/datasources/reload`;

    const helmArgs = [
      'upgrade',
      '-i',
      'kube-prometheus-stack',
      'prometheus-community/kube-prometheus-stack',
      '-n',
      this.namespace,
      '--version',
      this.prometheusStackVersion,
      '-f',
      join(CONFIG_DIR, 'prometheus-values.yaml'),
      '--create-namespace',
      '--wait',
      '--timeout',
      '10m',
      // OpenShift's own cluster-monitoring-operator already owns the monitoring.coreos.com
      // CRD group - installing this chart's copy conflicts with the cluster-version-operator
      // over field ownership. Confirmed live: "Error: failed to install CRD
      // crds/crd-alertmanagerconfigs.yaml: conflict ... conflicts with cluster-version-operator".
      ...(this.openshift ? ['--skip-crds'] : []),
      // managed mode: OpenShift's own Prometheus/Alertmanager/operator (user-workload-monitoring)
      // replace these entirely - this chart installs Grafana only.
      ...(this.prometheusMode === 'managed'
        ? [
            '--set',
            'prometheus.enabled=false',
            '--set',
            'alertmanager.enabled=false',
            '--set',
            'prometheusOperator.enabled=false',
          ]
        : []),
      '--set',
      `prometheus.prometheusSpec.retention=${this.retention}`,
      '--set',
      `grafana.service.type=${this.grafanaServiceType}`,
      '--set-string',
      `grafana.adminUser=${helmSetEscape(this.grafanaAdminUsername)}`,
      '--set-string',
      `grafana.adminPassword=${helmSetEscape(this.grafanaAdminPassword)}`,
      '--set-string',
      `grafana.sidecar.datasources.reloadURL=${grafanaReloadURL}`,
      ...this.buildNodeSelectorArgs('prometheus.prometheusSpec'),
      ...this.buildNodeSelectorArgs('grafana'),
    ];

    if (this.grafanaHostname) {
      helmArgs.push(
        '--set',
        `grafana.service.annotations.external-dns\\.kubernetes\\.io/hostname=${this.grafanaHostname}`
      );
      for (const [key, value] of Object.entries(nlbSourceRangeAnnotations(this.sourceRanges))) {
        helmArgs.push(
          '--set',
          `grafana.service.annotations.${key.replace(/\./g, '\\.')}=${helmSetEscape(value)}`
        );
      }
    }
    if (this.prometheusHostname) {
      helmArgs.push(
        '--set',
        `prometheus.service.annotations.external-dns\\.kubernetes\\.io/hostname=${this.prometheusHostname}`
      );
      for (const [key, value] of Object.entries(nlbSourceRangeAnnotations(this.sourceRanges))) {
        helmArgs.push(
          '--set',
          `prometheus.service.annotations.${key.replace(/\./g, '\\.')}=${helmSetEscape(value)}`
        );
      }
    }

    if (this.storageClass) {
      helmArgs.push(
        '--set',
        `prometheus.prometheusSpec.storageSpec.volumeClaimTemplate.spec.storageClassName=${this.storageClass}`,
        '--set',
        'prometheus.prometheusSpec.storageSpec.volumeClaimTemplate.spec.resources.requests.storage=50Gi'
      );
    }

    if (this.kubeContext) {
      helmArgs.push('--kube-context', this.kubeContext);
    }

    return helmArgs;
  }

  /**
   * Determine which kube-prometheus-stack resources to wait on after install.
   * Extracted from installPrometheusStack() so it's unit-testable without live kubectl calls.
   * In managed mode buildPrometheusStackHelmArgs() disables prometheus/prometheusOperator, so
   * the operator Deployment and Prometheus StatefulSet never get created - only Grafana does.
   */
  getPrometheusStackWaitTargets() {
    const managed = this.prometheusMode === 'managed';
    const deployments = managed
      ? ['kube-prometheus-stack-grafana']
      : ['kube-prometheus-stack-operator', 'kube-prometheus-stack-grafana'];
    const statefulSets = managed ? [] : ['prometheus-kube-prometheus-stack-prometheus'];
    return { deployments, statefulSets };
  }

  /**
   * Enable OpenShift's user-workload-monitoring, cluster-wide, via a one-time,
   * idempotent patch to the openshift-monitoring/cluster-monitoring-config ConfigMap.
   * Once enabled, the platform Prometheus (Thanos-backed) discovers ServiceMonitors/
   * PodMonitors in user namespaces - this is what lets it scrape the mesh in managed mode.
   * The ConfigMap is cluster-scoped, so this only needs to run once per cluster; the
   * read-modify-write here preserves any other keys an operator may have already set.
   * A read failure other than NotFound (RBAC denial, wrong context, transient API error) aborts
   * loudly instead of falling through to an overwrite, since the merge can't be trusted blind.
   */
  async #enableUserWorkloadMonitoring() {
    this.log('Enabling OpenShift user-workload-monitoring...', 'info');
    const yaml = (await import('js-yaml')).default;
    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];

    const existingYaml = await readClusterMonitoringConfigYaml(ctxArgs);

    const alreadyEnabled =
      existingYaml.trim() && (yaml.load(existingYaml) || {}).enableUserWorkload === true;
    if (alreadyEnabled) {
      this.log('User-workload-monitoring already enabled', 'info');
      return;
    }

    const config = mergeUserWorkloadConfig(existingYaml, yaml);
    const configMapYaml = yaml.dump({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: 'cluster-monitoring-config', namespace: 'openshift-monitoring' },
      data: { 'config.yaml': yaml.dump(config) },
    });

    await CommandRunner.exec(`oc ${ctxArgs.join(' ')} apply -f -`, { input: configMapYaml });
    this.log(
      'User-workload-monitoring enabled - platform Prometheus will roll out shortly',
      'success'
    );
  }

  /**
   * Provision the ServiceAccount + ClusterRoleBinding Grafana uses to authenticate to
   * OpenShift's platform Thanos Querier, then mint a long-lived token and fetch the
   * querier's CA bundle. cluster-monitoring-view is the platform's own read-only
   * ClusterRole for the Thanos Querier API - the same one `oc adm` tooling grants
   * to human users who need query access without write/admin rights.
   * Consumed by installDatasources() to wire Grafana's Prometheus datasource to the
   * platform Thanos Querier in managed mode.
   */
  async #getThanosQuerierCredentials() {
    this.log('Provisioning Grafana ServiceAccount for Thanos Querier access...', 'info');
    const saName = 'grafana-thanos-reader';
    const crbName = `grafana-thanos-reader-${this.namespace}`;
    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];

    await this.applyResource(
      {
        apiVersion: 'v1',
        kind: 'ServiceAccount',
        metadata: { name: saName, namespace: this.namespace },
      },
      this.kubeContext
    );

    await this.applyResource(
      {
        apiVersion: 'rbac.authorization.k8s.io/v1',
        kind: 'ClusterRoleBinding',
        metadata: { name: crbName },
        subjects: [{ kind: 'ServiceAccount', name: saName, namespace: this.namespace }],
        roleRef: {
          kind: 'ClusterRole',
          name: 'cluster-monitoring-view',
          apiGroup: 'rbac.authorization.k8s.io',
        },
      },
      this.kubeContext
    );

    // 8760h (1 year) — long enough that Grafana's datasource config doesn't need a
    // token-refresh mechanism for the life of a typical demo/POC deployment.
    const tokenResult = await CommandRunner.run(
      'oc',
      [...ctxArgs, 'create', 'token', saName, '-n', this.namespace, '--duration=8760h'],
      { captureOutput: true }
    );
    const token = tokenResult.stdout.trim();
    if (!token) {
      throw new Error(
        `'oc create token' for ServiceAccount '${saName}' in '${this.namespace}' returned an empty token`
      );
    }

    const caCert = await this.#getThanosQuerierCaCert(ctxArgs);

    this.log('Thanos Querier credentials ready', 'info');
    return { token, caCert };
  }

  /**
   * Get the CA that signed the Thanos Querier's serving certificate, so Grafana can validate
   * it over TLS. OpenShift's service-ca-operator injects the cluster's serving CA bundle into
   * any ConfigMap annotated with service.beta.openshift.io/inject-cabundle - this creates that
   * ConfigMap, then delegates to waitForCaBundleConfigMap() to poll until the operator
   * populates it.
   */
  async #getThanosQuerierCaCert(ctxArgs, timeoutMs = 120000) {
    const cmName = 'thanos-querier-ca-bundle';
    await this.applyResource(
      {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name: cmName,
          namespace: this.namespace,
          annotations: { 'service.beta.openshift.io/inject-cabundle': 'true' },
        },
      },
      this.kubeContext
    );

    return waitForCaBundleConfigMap(cmName, this.namespace, ctxArgs, timeoutMs);
  }

  /**
   * Install kube-prometheus-stack (Prometheus + Grafana + Alertmanager)
   * Grafana is pre-configured with datasources for Prometheus, Tempo, and Loki.
   */
  async installPrometheusStack() {
    this.log('Installing Prometheus and Grafana (kube-prometheus-stack)...', 'info');

    await CommandRunner.run(
      'helm',
      ['repo', 'add', 'prometheus-community', 'https://prometheus-community.github.io/helm-charts'],
      { ignoreError: true }
    );
    await CommandRunner.run('helm', ['repo', 'update', 'prometheus-community'], {
      ignoreError: true,
    });

    const helmArgs = this.buildPrometheusStackHelmArgs();

    let oidcValuesFile = null;
    try {
      if (this.grafanaOidc?.enabled && this.grafanaHostname) {
        oidcValuesFile = await this.buildGrafanaOidcValuesFile();
        helmArgs.push('-f', oidcValuesFile);
      }
      await KubernetesHelper.helm(helmArgs, { spinner: this.spinner });
    } finally {
      if (oidcValuesFile) {
        try {
          await unlink(oidcValuesFile);
        } catch {
          /* ignore */
        }
      }
    }

    await KubernetesHelper.assertHelmDeployed(
      'kube-prometheus-stack',
      this.namespace,
      this.kubeContext
    );

    const { deployments, statefulSets } = this.getPrometheusStackWaitTargets();
    for (const name of deployments) {
      await this.waitForDeployment(name, 120);
    }
    for (const name of statefulSets) {
      await this.waitForStatefulSet(name, 120);
    }
    this.log('kube-prometheus-stack installed', 'info');
  }

  /**
   * Install Grafana datasources as a labeled ConfigMap.
   *
   * The sidecar (grafana-sc-datasources) is configured with initDatasources: true so it
   * runs as an init container and writes this ConfigMap to Grafana's provisioning directory
   * before Grafana starts — no reload race condition.
   *
   * Datasource URLs use the configured telemetry namespace (supports non-default namespaces).
   *
   * In managed mode, the Prometheus datasource points at OpenShift's platform Thanos Querier
   * instead of an in-cluster Prometheus, authenticating with the Bearer token and CA cert from
   * #getThanosQuerierCredentials().
   */
  async installDatasources() {
    this.log('Installing Grafana datasources...', 'info');

    const template = await readFile(join(CONFIG_DIR, 'grafana-datasources.yaml'), 'utf8');
    let content = template.replaceAll('{{TELEMETRY_NAMESPACE}}', this.namespace);

    if (this.prometheusMode === 'managed') {
      const { token, caCert } = await this.#getThanosQuerierCredentials();
      content = content
        .replaceAll(
          '{{PROMETHEUS_DATASOURCE_URL}}',
          'https://thanos-querier.openshift-monitoring.svc:9092'
        )
        .replace(
          '{{PROMETHEUS_AUTH_JSONDATA}}',
          'httpHeaderName1: Authorization\n      tlsAuthWithCACert: true'
        )
        .replace(
          '{{PROMETHEUS_AUTH_SECUREJSONDATA}}',
          `secureJsonData:\n      httpHeaderValue1: ${JSON.stringify(`Bearer ${token}`)}\n      tlsCACert: ${JSON.stringify(caCert)}`
        );
    } else {
      content = content
        .replaceAll(
          '{{PROMETHEUS_DATASOURCE_URL}}',
          `http://kube-prometheus-stack-prometheus.${this.namespace}:9090`
        )
        .replace('{{PROMETHEUS_AUTH_JSONDATA}}', '')
        .replace('{{PROMETHEUS_AUTH_SECUREJSONDATA}}', '');
    }

    await this.applyResource(
      {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name: 'grafana-datasources',
          namespace: this.namespace,
          labels: {
            grafana_datasource: '1',
            'app.kubernetes.io/managed-by': 'mesh-demo',
          },
        },
        data: {
          'datasources.yaml': content,
        },
      },
      this.kubeContext
    );

    this.log('Grafana datasources installed', 'info');
  }

  /**
   * Install Solo Istio Grafana dashboards.
   *
   * Checks addons/telemetry/dashboards/ for local JSON files first.
   * Falls back to downloading from Solo COP GitHub repository.
   * Creates ConfigMaps with label grafana_dashboard=1 — picked up automatically
   * by the Grafana sidecar in kube-prometheus-stack.
   */
  async installDashboards() {
    this.log('Installing Solo Istio Grafana dashboards...', 'info');

    // Prefer local JSON files
    if (existsSync(DASHBOARDS_DIR)) {
      const files = await readdir(DASHBOARDS_DIR);
      const jsonFiles = files.filter(f => f.endsWith('.json'));

      if (jsonFiles.length > 0) {
        for (const file of jsonFiles) {
          const name = file.replace('.json', '');
          const content = await readFile(join(DASHBOARDS_DIR, file), 'utf8');
          await this.createDashboardConfigMap(name, content);
          this.log(`Dashboard '${name}' applied from local file`, 'info');
        }
        return;
      }
    }

    // Download from Solo COP GitHub
    for (const dashboard of SOLO_COP_DASHBOARDS) {
      const url = `${SOLO_COP_GRAFANA_BASE}/${dashboard}.json`;
      try {
        const result = await CommandRunner.run('curl', ['-sSfL', url], { captureOutput: true });
        await this.createDashboardConfigMap(dashboard, result.stdout);
        this.log(`Dashboard '${dashboard}' downloaded and applied`, 'info');
      } catch (error) {
        this.log(
          `Warning: Could not install dashboard '${dashboard}' from ${url}: ${error.message}`,
          'warn'
        );
      }
    }
  }

  /**
   * Normalize a dashboard JSON string so it works when provisioned via ConfigMap.
   *
   * Two problems handled:
   *
   * 1. __inputs variables (e.g. ${DS_PROMETHEUS}) — the Grafana ConfigMap sidecar
   *    does NOT resolve __inputs, unlike the UI importer. Resolve them here by
   *    mapping each input's pluginId to the corresponding configured datasource UID.
   *
   * 2. Hardcoded datasource UIDs from community dashboards that don't match the
   *    UIDs provisioned by kube-prometheus-stack (prometheus / tempo / loki).
   */
  normalizeDashboardJson(jsonContent) {
    const PLUGIN_TO_UID = { prometheus: 'prometheus', tempo: 'tempo', loki: 'loki' };

    // Known hardcoded UIDs from community dashboards → canonical UID
    const HARDCODED_UID_MAP = {
      PBFA97CFB590B2093: 'prometheus', // Prometheus default in many exported dashboards
    };

    let json;
    try {
      json = JSON.parse(jsonContent);
    } catch {
      return jsonContent;
    }

    // Build substitution map from __inputs
    const inputMap = {};
    for (const input of json.__inputs || []) {
      if (input.type === 'datasource' && PLUGIN_TO_UID[input.pluginId]) {
        inputMap[`\${${input.name}}`] = PLUGIN_TO_UID[input.pluginId];
      }
    }

    let normalized = JSON.stringify(json);

    // Replace __inputs placeholders (e.g. "${DS_PROMETHEUS}" → "prometheus")
    for (const [placeholder, uid] of Object.entries(inputMap)) {
      normalized = normalized.replaceAll(`"${placeholder}"`, `"${uid}"`);
    }

    // Replace known hardcoded UIDs
    for (const [badUid, goodUid] of Object.entries(HARDCODED_UID_MAP)) {
      normalized = normalized.replaceAll(`"${badUid}"`, `"${goodUid}"`);
    }

    return normalized;
  }

  /**
   * Create Grafana dashboard ConfigMap.
   * kube-prometheus-stack's Grafana sidecar watches for label grafana_dashboard=1.
   */
  async createDashboardConfigMap(name, jsonContent) {
    await this.applyResource(
      {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name: `grafana-dashboard-${name}`,
          namespace: this.namespace,
          labels: {
            grafana_dashboard: '1',
            'app.kubernetes.io/managed-by': 'mesh-demo',
          },
        },
        data: {
          [`${name}.json`]: this.normalizeDashboardJson(jsonContent),
        },
      },
      this.kubeContext
    );
  }

  async cleanup() {
    if (this.mode === 'agent') {
      return this.cleanupAgent();
    }
    return this.cleanupFull();
  }

  async cleanupFull() {
    this.log('Cleaning up telemetry stack...', 'info');

    // Remove datasource ConfigMap
    await this.deleteResource('configmap', 'grafana-datasources', this.namespace, this.kubeContext);

    // Remove dashboard ConfigMaps
    const dashboardNames = [...SOLO_COP_DASHBOARDS];
    if (existsSync(DASHBOARDS_DIR)) {
      try {
        const files = await readdir(DASHBOARDS_DIR);
        for (const file of files.filter(f => f.endsWith('.json'))) {
          dashboardNames.push(file.replace('.json', ''));
        }
      } catch {
        // Ignore
      }
    }
    for (const name of [...new Set(dashboardNames)]) {
      await this.deleteResource(
        'configmap',
        `grafana-dashboard-${name}`,
        this.namespace,
        this.kubeContext
      );
    }

    // Remove Grafana HTTPS Gateway resources
    if (this.grafanaTls?.enabled && this.grafanaHostname) {
      const secretName = this.grafanaTls.secretName || 'grafana-tls';
      await this.deleteResource('HTTPRoute', 'grafana', this.namespace, this.kubeContext);
      await this.deleteResource('Gateway', 'grafana-https', this.namespace, this.kubeContext);
      await this.deleteResource('Certificate', secretName, this.namespace, this.kubeContext);
    }

    // Remove global service labels
    if (this.globalExport) {
      const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
      for (const svc of [OTEL_GATEWAY_RELEASE]) {
        try {
          await KubernetesHelper.kubectl([
            ...ctxArgs,
            'label',
            'service',
            svc,
            '-n',
            this.namespace,
            'solo.io/service-scope-',
            '--ignore-not-found=true',
          ]);
        } catch {
          /* best effort */
        }
      }
    }

    // Uninstall Helm releases (reverse install order, including OTel collectors if installed)
    const helmCtxArgs = this.kubeContext ? ['--kube-context', this.kubeContext] : [];
    const releasesToUninstall = ['alloy', 'loki', 'tempo', 'kube-prometheus-stack'];

    if (this.shouldInstallOtelCollectors) {
      releasesToUninstall.push(
        OTEL_GATEWAY_RELEASE,
        OTEL_TRACES_RELEASE,
        OTEL_LOGS_RELEASE,
        OTEL_METRICS_RELEASE
      );
    }

    for (const release of releasesToUninstall) {
      try {
        await CommandRunner.run('helm', [
          ...helmCtxArgs,
          'uninstall',
          release,
          '-n',
          this.namespace,
        ]);
      } catch (error) {
        if (!/not found|no deployed releases/i.test(error.message)) {
          this.log(`helm uninstall ${release}: ${error.message}`, 'warn');
        }
      }
    }

    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    await KubernetesHelper.kubectl([
      ...ctxArgs,
      'delete',
      'namespace',
      this.namespace,
      '--ignore-not-found=true',
    ]);
    await KubernetesHelper.kubectl([
      ...ctxArgs,
      'delete',
      'priorityclass',
      PRIORITY_CLASS,
      '--ignore-not-found=true',
    ]);

    this.log('Telemetry stack cleaned up', 'success');
  }

  async cleanupAgent() {
    this.log('Cleaning up telemetry agent...', 'info');

    const helmCtxArgs = this.kubeContext ? ['--kube-context', this.kubeContext] : [];
    for (const release of ['alloy', OTEL_METRICS_RELEASE, OTEL_LOGS_RELEASE, OTEL_TRACES_RELEASE]) {
      try {
        await CommandRunner.run('helm', [
          ...helmCtxArgs,
          'uninstall',
          release,
          '-n',
          this.namespace,
        ]);
      } catch (error) {
        if (!/not found|no deployed releases/i.test(error.message)) {
          this.log(`helm uninstall ${release}: ${error.message}`, 'warn');
        }
      }
    }

    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    await KubernetesHelper.kubectl([
      ...ctxArgs,
      'delete',
      'namespace',
      this.namespace,
      '--ignore-not-found=true',
    ]);
    await KubernetesHelper.kubectl([
      ...ctxArgs,
      'delete',
      'priorityclass',
      PRIORITY_CLASS,
      '--ignore-not-found=true',
    ]);

    this.log('Telemetry agent cleaned up', 'success');
  }

  async waitForDeployment(name, timeout = 120) {
    try {
      await KubernetesHelper.waitForDeployment(
        this.namespace,
        name,
        timeout,
        this.spinner,
        this.kubeContext
      );
    } catch (_error) {
      this.log(`Deployment ${name} may take longer to be ready`, 'warn');
    }
  }

  async waitForStatefulSet(name, timeout = 120) {
    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    try {
      await KubernetesHelper.kubectl(
        [
          ...ctxArgs,
          'rollout',
          'status',
          `statefulset/${name}`,
          '-n',
          this.namespace,
          `--timeout=${timeout}s`,
        ],
        { spinner: this.spinner }
      );
    } catch (_error) {
      this.log(`StatefulSet ${name} may take longer to be ready`, 'warn');
    }
  }

  async waitForDaemonSet(name, timeout = 120) {
    const ctxArgs = this.kubeContext ? [`--context=${this.kubeContext}`] : [];
    try {
      await KubernetesHelper.kubectl(
        [
          ...ctxArgs,
          'rollout',
          'status',
          `daemonset/${name}`,
          '-n',
          this.namespace,
          `--timeout=${timeout}s`,
        ],
        { spinner: this.spinner }
      );
    } catch (_error) {
      this.log(`DaemonSet ${name} may take longer to be ready`, 'warn');
    }
  }
}
