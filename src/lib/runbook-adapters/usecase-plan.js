// src/lib/runbook-adapters/usecase-plan.js
import { UseCaseManager } from '../usecase.js';
import { FeatureManager } from '../feature.js';
import { recordSteps } from '../common.js';
import { TemplateResolver } from '../template-resolver.js';
import { resolveRunbookTemplates } from './template-vars.js';
import { contextVar } from './context-var.js';

/**
 * @typedef {{command: string, input?: string}} Step - a shell command, with the stdin it gets
 * @typedef {{name: string, context: string}} ClusterRef - `context` is the reader's `$<NAME>_CONTEXT`
 */

/**
 * Steps that deploy a use case, mirroring UseCaseManager.deploy(): prerequisite applications,
 * then each feature in order. Every step is recorded by running the real feature code against
 * the reader's cluster variables, so nothing here can drift from what the CLI does.
 * @param {object} usecase
 * @param {{ environment?: object, infraProfile?: object }} selection
 * @returns {Promise<{ applications: Array<{app: object, clusters: ClusterRef[], steps: Step[]}>, features: Array<{feature: object, clusters: ClusterRef[], steps: Step[]}> }>}
 */
export async function planDeploy(usecase, selection) {
  const { spec } = usecase;
  const env = selection.environment;

  const applications = [];
  for (const app of spec.requires?.applications || []) {
    const entry = typeof app === 'string' ? { name: app } : app;
    const clusters = _appClusters(entry, spec);
    const loaded = await UseCaseManager.loadApplication(
      entry.name,
      entry.namespace || null,
      _templateContext(env)
    );
    const steps = [];
    for (const cluster of clusters.length ? clusters : [null]) {
      steps.push(
        ...(await recordSteps(() =>
          UseCaseManager.installApplication({
            ...loaded,
            context: cluster?.context || null,
            dataplaneMode: entry.dataplaneMode || 'ambient',
            quiet: true,
          })
        ))
      );
    }
    applications.push({ app: entry, clusters, steps });
  }

  const features = [];
  for (const feature of spec.features || []) {
    const clusters = _featureClusters(feature);
    const steps = await _planFeature(feature, clusters, usecase, env, false);
    features.push({ feature, clusters, steps });
  }
  return { applications, features };
}

/**
 * Steps that clean a use case up, mirroring UseCaseManager.cleanup(): features in reverse order,
 * then the applications in reverse order, then the namespaces those applications pinned.
 * @returns {Promise<{ features: Array<{feature: object, clusters: ClusterRef[], steps: Step[], keptByDefault: boolean}>, applications: Array<{app: object, clusters: ClusterRef[], steps: Step[]}>, namespaces: Step[] }>}
 */
export async function planCleanup(usecase, selection) {
  const { spec } = usecase;
  const env = selection.environment;

  const features = [];
  for (const feature of [...(spec.features || [])].reverse()) {
    const clusters = _featureClusters(feature);
    const steps = await _planFeature(feature, clusters, usecase, env, true);
    // The CLI leaves certificates in place unless forced: re-issuing one is slow and rate-limited.
    features.push({ feature, clusters, steps, keptByDefault: feature.name === 'certificate' });
  }

  const applications = [];
  const namespaces = new Map();
  for (const app of [...(spec.requires?.applications || [])].reverse()) {
    const entry = typeof app === 'string' ? { name: app } : app;
    const clusters = _appClusters(entry, spec);
    const namespace = await UseCaseManager.resolveApplicationNamespace(
      entry.name,
      entry.namespace || null,
      spec.namespace
    );
    const { resources } = await UseCaseManager.loadApplication(
      entry.name,
      namespace,
      _templateContext(env)
    );
    const steps = [];
    for (const cluster of clusters.length ? clusters : [null]) {
      const context = cluster?.context || null;
      steps.push(
        ...(await recordSteps(() => UseCaseManager.removeApplication({ resources, context })))
      );
      if (entry.namespace) namespaces.set(`${context}:${entry.namespace}`, { entry, context });
    }
    applications.push({ app: entry, clusters, steps });
  }

  const namespaceSteps = [];
  for (const { entry, context } of namespaces.values()) {
    namespaceSteps.push(
      ...(await recordSteps(() =>
        UseCaseManager.deleteApplicationNamespace(entry.namespace, context, { quiet: true })
      ))
    );
  }
  return { features, applications, namespaces: namespaceSteps };
}

async function _planFeature(feature, clusters, usecase, env, cleanup) {
  const config = { ...resolveRunbookTemplates(feature.config || {}, { env }) };
  if (clusters.length) config.clusterContexts = clusters;
  try {
    return await FeatureManager.plan(feature.name, config, {
      cleanup,
      namespace: usecase.spec.namespace,
    });
  } catch (error) {
    throw new Error(
      `Cannot plan feature '${feature.name}' of use case '${usecase.metadata.name}': ${error.message}`
    );
  }
}

function _templateContext(env) {
  return TemplateResolver.buildContext({ name: '' }, env);
}

// Applications target their own clusters, else the use case's; with neither they go to the
// current kube context (as the CLI does).
function _appClusters(app, spec) {
  const named = app.clusters || spec.clusters;
  return (named || []).map(c => ({ name: c.name, context: contextVar(c.name) }));
}

// A feature only gets explicit clusters when it names them; otherwise it runs against the
// current kube context, as it does under the CLI.
function _featureClusters(feature) {
  return (feature.clusters || []).map(c => ({ name: c.name, context: contextVar(c.name) }));
}
