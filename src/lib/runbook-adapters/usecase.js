// src/lib/runbook-adapters/usecase.js
import { FeatureManager } from '../../../features/index.js';
import { codifyProse } from './codify.js';
import { heredocBody } from './manifest.js';
import { planDeploy, planCleanup } from './usecase-plan.js';
import { renderTests } from './usecase-test-steps.js';
import { contextVar } from './context-var.js';

export class UseCaseAdapter {
  // Credentials and overrides the selected use cases' features read at deploy time.
  envVars(selection) {
    const features = (selection.usecases || []).flatMap(u => u.spec?.features || []);
    return features.flatMap(f => FeatureManager.envVars(f.name, f.config || {}));
  }
  envExports(_selection) {
    return [];
  }

  /**
   * Note for a single-cluster profile: features and applications that name no cluster run
   * against the current kubectl context (as they do under the CLI), so point it at the demo
   * cluster first. Empty for profiles with several clusters, where use cases name theirs.
   */
  contextNote(selection) {
    const clusters = selection.infraProfile?.spec?.clusters || [];
    if (clusters.length !== 1 || !(selection.usecases || []).length) return '';
    return [
      'Use case commands that name no cluster run against your current kubectl context. Point it at the demo cluster first:',
      '',
      '```bash',
      `kubectl config use-context "${contextVar(clusters[0].name)}"`,
      '```',
    ].join('\n');
  }

  async generate(labNum, selection) {
    const { usecases = [] } = selection;
    if (usecases.length === 0) return '';

    const sections = [];
    let subIndex = 1;
    for (const usecase of usecases) {
      const heading = `### Lab ${labNum}.${subIndex} — ${usecaseName(usecase)}`;
      sections.push(`${heading}\n\n${await this._renderUsecase(usecase, selection)}`);
      subIndex++;
    }

    const intro = this.contextNote(selection);
    return `## Lab ${labNum} — Use Cases\n\n${intro ? `${intro}\n\n` : ''}${sections.join('\n\n---\n\n')}`;
  }

  async generateCleanupSections(labNum, selection, startIndex) {
    const { usecases = [] } = selection;
    const sections = [];
    for (const [i, usecase] of usecases.entries()) {
      const heading = `### Lab ${labNum}.${startIndex + i} — ${usecaseName(usecase)} Cleanup`;
      sections.push(`${heading}\n\n${await this._renderCleanup(usecase, selection)}`);
    }
    return sections;
  }

  async _renderCleanup(usecase, selection) {
    const plan = await planCleanup(usecase, selection);
    const lines = [];

    if (plan.features.length) {
      lines.push('Remove the features in reverse order of creation:', '');
      for (const { feature, clusters, steps, keptByDefault } of plan.features) {
        lines.push(_featureLabel(feature), '');
        if (keptByDefault) {
          lines.push(
            '_The CLI keeps this certificate unless cleanup is forced, since re-issuing it is slow. Run these to remove it._',
            ''
          );
        }
        lines.push(..._renderSteps(steps, clusters, 'Nothing to remove.'));
      }
    }

    if (plan.applications.length) {
      lines.push('Remove the prerequisite applications:', '');
      for (const { app, clusters, steps } of plan.applications) {
        lines.push(`**${app.name}**`, '', ..._renderSteps(steps, clusters));
      }
      if (plan.namespaces.length) {
        lines.push('Delete the namespaces they were deployed into:', '');
        lines.push(..._renderSteps(plan.namespaces, []));
      }
    }

    return lines.join('\n').trimEnd();
  }

  async _renderUsecase(usecase, selection) {
    const plan = await planDeploy(usecase, selection);
    const lines = [];

    if (usecase.metadata.description) {
      lines.push(formatDescription(usecase.metadata.description), '');
    }

    if (usecase.spec.diagram) {
      lines.push(
        '```mermaid',
        usecase.spec.diagram
          .replace(/\\n/g, '<br>')
          .replace(/\s*·\s*/g, '<br>')
          .trim(),
        '```',
        ''
      );
    }

    if (plan.applications.length) {
      lines.push('Deploy the required applications:', '');
      for (const { app, clusters, steps } of plan.applications) {
        lines.push(`**${app.name}**`, '', ..._renderSteps(steps, clusters));
      }
    }

    if (plan.features.length) {
      lines.push('Apply the features in order:', '');
      for (const { feature, clusters, steps } of plan.features) {
        lines.push(_featureLabel(feature), '');
        for (const note of [feature.notes ?? []].flat()) {
          lines.push(`> **Note:** ${codifyProse(note)}`, '');
        }
        lines.push(..._renderSteps(steps, clusters, 'No commands to run.'));
      }
    }

    lines.push(...renderTests(usecase, selection));

    return lines.join('\n').trimEnd();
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

function _featureLabel(feature) {
  return feature.description
    ? `**${codifyProse(feature.description)}** (\`${feature.name}\`)`
    : `**${feature.name}**`;
}

// Context variable a command targets, if any: `--context $EAST_CONTEXT` or `--context=$EAST_CONTEXT`.
const CONTEXT_FLAG = /--(?:kube-)?context[= ](\$[A-Z0-9_]+_CONTEXT)/;

/**
 * Recorded steps as bash blocks. Consecutive commands for the same cluster share a block, a
 * command that takes stdin ends its block as a heredoc, and for a feature on several clusters
 * each block is labeled with the cluster its commands target.
 */
function _renderSteps(steps, clusters, emptyText = '') {
  if (!steps.length) return emptyText ? [`_${emptyText}_`, ''] : [];

  const clusterByVar = new Map(clusters.map(c => [c.context, c.name]));
  const runs = [];
  for (const step of steps) {
    const cluster = clusterByVar.get(step.command.match(CONTEXT_FLAG)?.[1]) ?? null;
    const last = runs.at(-1);
    if (last && last.cluster === cluster && !last.closed) {
      last.steps.push(step);
    } else {
      runs.push({ cluster, steps: [step], closed: false });
    }
    if (step.input !== undefined) runs.at(-1).closed = true;
  }

  const lines = [];
  for (const run of runs) {
    if (clusters.length > 1 && run.cluster) lines.push(`On **${run.cluster}**:`, '');
    lines.push('```bash');
    for (const step of run.steps) lines.push(..._commandLines(step));
    lines.push('```', '');
  }
  return lines;
}

function _commandLines({ command, input }) {
  const cmd = command.replace(/\b(kubectl|helm|istioctl) {2,}/g, '$1 ').trimEnd();
  return input === undefined ? [cmd] : [`${cmd} <<EOF`, heredocBody(input.trimEnd()), 'EOF'];
}
