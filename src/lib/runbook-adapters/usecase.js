// src/lib/runbook-adapters/usecase.js
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { dump as yamlDump } from 'js-yaml';
import { resolveRunbookTemplates } from './template-vars.js';
import { manifestBlock } from './manifest.js';
import { codifyProse } from './codify.js';
import { FeatureManager } from '../../../features/index.js';
import { IngressHttpRouteFeature } from '../../../features/traffic-management/ingress-httproute/index.js';
import { contextVar } from './context-var.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

const FEATURE_BUILDERS = {
  'ingress-httproute': IngressHttpRouteFeature,
};

export class UseCaseAdapter {
  // Credentials and overrides the selected use cases' features read at deploy time.
  envVars(selection) {
    const features = (selection.usecases || []).flatMap(u => u.spec?.features || []);
    return features.flatMap(f => FeatureManager.envVars(f.name, f.config || {}));
  }
  envExports(_selection) {
    return [];
  }

  async generate(labNum, selection) {
    const { usecases = [] } = selection;
    if (usecases.length === 0) return '';

    const options = _runbookOptions(selection);
    const sections = [];
    let subIndex = 1;

    for (const usecase of usecases) {
      const heading = `### Lab ${labNum}.${subIndex} — ${usecaseName(usecase)}`;
      const content = this._renderUsecase(usecase, options);
      sections.push(`${heading}\n\n${content}`);
      subIndex++;
    }

    return `## Lab ${labNum} — Use Cases\n\n${sections.join('\n\n---\n\n')}`;
  }

  generateCleanupSections(labNum, selection, startIndex) {
    const { usecases = [] } = selection;
    if (usecases.length === 0) return [];

    const options = _runbookOptions(selection);
    return usecases.map((usecase, i) => {
      const heading = `### Lab ${labNum}.${startIndex + i} — ${usecaseName(usecase)} Cleanup`;
      return `${heading}\n\n${this._renderCleanupSteps(usecase, options)}`;
    });
  }

  _renderCleanupSteps(usecase, options) {
    const lines = [];

    const features = usecase.spec.features || [];
    if (features.length) {
      lines.push('Remove the features in reverse order of creation:');
      lines.push('');
      for (const feature of [...features].reverse()) {
        const clusterNames = (feature.clusters || []).map(c => c.name);
        const FeatureClass = FEATURE_BUILDERS[feature.name];

        if (feature.description) {
          lines.push(`**${codifyProse(feature.description)}** (\`${feature.name}\`)`);
        } else {
          lines.push(`**${feature.name}**`);
        }
        lines.push('');

        if (FeatureClass?.buildRunbook) {
          const resources = FeatureClass.buildRunbook(
            _resolveEnvTemplates(feature.config, options.env),
            options
          );
          const targets = clusterNames.length ? clusterNames : [null];
          const cmds = [];
          for (const clusterName of targets) {
            const ctxFlag = clusterName ? `--context ${contextVar(clusterName)} ` : '';
            for (const resource of resources) {
              const kind = (resource.kind || '').toLowerCase();
              const name = resource.metadata?.name;
              const nsFlag = resource.metadata?.namespace
                ? `-n ${resource.metadata.namespace} `
                : '';
              cmds.push(
                `kubectl delete ${ctxFlag}${kind} ${name} ${nsFlag}--ignore-not-found=true`
              );
            }
          }
          lines.push('```bash');
          lines.push(cmds.join('\n'));
          lines.push('```');
          lines.push('');
        } else {
          lines.push('_No generated manifest for this feature — remove it manually if needed._');
          lines.push('');
        }
      }
    }

    const apps = usecase.spec.requires?.applications || [];
    if (apps.length) {
      lines.push('Remove the prerequisite applications:');
      lines.push('');
      for (const app of [...apps].reverse()) {
        lines.push(`**${app.name}**`);
        lines.push('');
        const appPath = join(PROJECT_ROOT, 'extras', 'applications', app.name, `${app.name}.yaml`);
        let appYaml;
        try {
          appYaml = _resolveEnvTemplates(readFileSync(appPath, 'utf8').trim(), options.env);
        } catch {
          appYaml = `# ${app.name} manifest not found at ${appPath}`;
        }
        lines.push(...manifestBlock(appYaml, { verb: 'delete' }));
      }
    }

    return lines.join('\n').trimEnd();
  }

  _renderUsecase(usecase, options) {
    const lines = [];

    if (usecase.metadata.description) {
      lines.push(formatDescription(usecase.metadata.description));
      lines.push('');
    }

    if (usecase.spec.diagram) {
      lines.push('```mermaid');
      lines.push(
        usecase.spec.diagram
          .replace(/\\n/g, '<br>')
          .replace(/\s*·\s*/g, '<br>')
          .trim()
      );
      lines.push('```');
      lines.push('');
    }

    const apps = usecase.spec.requires?.applications || [];
    if (apps.length) {
      lines.push('Deploy the required applications:');
      lines.push('');
      for (const app of apps) {
        const appPath = join(PROJECT_ROOT, 'extras', 'applications', app.name, `${app.name}.yaml`);
        let appYaml;
        try {
          appYaml = _resolveEnvTemplates(readFileSync(appPath, 'utf8').trim(), options.env);
        } catch {
          appYaml = `# ${app.name} manifest not found at ${appPath}`;
        }
        lines.push(...manifestBlock(appYaml));
      }
    }

    if (usecase.spec.features?.length) {
      lines.push('Apply the features in order:');
      lines.push('');
      for (const feature of usecase.spec.features) {
        const clusterNames = (feature.clusters || []).map(c => c.name);
        const FeatureClass = FEATURE_BUILDERS[feature.name];

        if (feature.description) {
          lines.push(`**${codifyProse(feature.description)}** (\`${feature.name}\`)`);
          lines.push('');
        } else {
          lines.push(`**${feature.name}**`);
          lines.push('');
        }

        if (FeatureClass?.buildRunbook) {
          const resources = FeatureClass.buildRunbook(
            _resolveEnvTemplates(feature.config, options.env),
            options
          );
          const targets = clusterNames.length ? clusterNames : [null];
          for (const clusterName of targets) {
            const ctxFlag = clusterName ? `--context ${contextVar(clusterName)} ` : '';
            if (clusterName) lines.push(`Apply on **${clusterName}** cluster:`);
            const docs = resources.map(r => yamlDump(r, { lineWidth: -1, indent: 2 }).trimEnd());
            lines.push(...manifestBlock(docs.join('\n---\n'), { contextFlag: ctxFlag.trim() }));
          }
        } else if (feature.config && Object.keys(feature.config).length > 0) {
          lines.push('```yaml');
          lines.push(yamlDump(_resolveEnvTemplates(feature.config, options.env)).trim());
          lines.push('```');
          lines.push('');
        }
      }
    }

    return lines.join('\n');
  }

  cleanup(_selection) {
    return '';
  }
}

/**
 * Description text as runbook markdown. Descriptions are YAML free text: one paragraph, often
 * followed by a "- " list and a closing paragraph, so blank lines are added where markdown needs
 * them to keep those apart, and code-like tokens are wrapped in backticks.
 * @param {string} description
 * @returns {string}
 */
export function formatDescription(description) {
  const out = [];
  let prev = '';
  const lines = description.trim().replaceAll('{{cluster.name}}', '<cluster-name>').split('\n');
  for (const line of lines) {
    const startsList = /^- /.test(line);
    const inList = /^(- |\s)/.test(prev);
    const endsList = /^\S/.test(line) && !startsList && inList;
    if ((startsList && prev && !inList) || endsList) out.push('');
    out.push(line);
    prev = line;
  }
  return codifyProse(out.join('\n'));
}

export function usecaseName(usecase) {
  return usecase.metadata.name.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function _runbookOptions(selection) {
  return { env: selection.environment };
}

function _resolveEnvTemplates(config, env) {
  return resolveRunbookTemplates(config, { env });
}
