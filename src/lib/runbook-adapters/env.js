// src/lib/runbook-adapters/env.js
import { contextVarName } from './context-var.js';

export class EnvAdapter {
  envVars(_selection) {
    return [];
  }

  envExports(_selection) {
    return [];
  }

  // Note: special signature — receives consolidated vars from RunbookBuilder
  generate(labNum, selection, consolidatedVars = [], consolidatedExports = []) {
    const clusters = selection?.infraProfile?.spec?.clusters || [];

    // Merge: user-supplied vars first, then computed exports not already listed
    const varNames = new Set(consolidatedVars.map(v => v.name));
    const allTableVars = [
      ...consolidatedVars,
      ...consolidatedExports
        .filter(e => !varNames.has(e.name))
        .map(e => ({
          name: e.name,
          value: e.value,
          description: e.comment || '',
          required: e.required === true,
        })),
    ];

    const table = [
      '| Variable | Value | Description | Required |',
      '|----------|-------|-------------|----------|',
      ...allTableVars.map(
        v =>
          `| \`${v.name}\` | ${v.value != null ? `\`${v.value}\`` : ''} | ${v.description} | ${v.required ? 'Yes' : 'No'} |`
      ),
    ].join('\n');

    const exportLines = _exportBlock(consolidatedVars, consolidatedExports);

    // Cluster context section — highlighted separately for clarity
    let contextSection = '';
    if (clusters.length > 0) {
      const prevLab = labNum - 1;
      const ctxLines = clusters
        .map(c => `export ${contextVarName(c.name)}="<your-${c.name}-context>"`)
        .join('\n');
      contextSection = `
### Cluster Contexts

Set one variable per cluster. If provisioned via **Lab ${prevLab}**, get values from terraform output — otherwise use your existing kubeconfig context names:

\`\`\`bash
kubectl config get-contexts  # list available contexts
\`\`\`

\`\`\`bash
${ctxLines}
\`\`\`

`;
    }

    return `## Lab ${labNum} — Environment Variables

Set all required credentials and computed values before proceeding.
${contextSection}
### All Variables

${table}

<details>
<summary>Copy-paste export block</summary>

\`\`\`bash
${exportLines}
\`\`\`

</details>`;
  }

  cleanup(_selection) {
    return '';
  }
}

// Credentials carry no value (the reader supplies it). Required ones are exported empty to be
// filled in; optional ones stay commented out so pasting the block doesn't blank a value that
// is already set in the reader's shell.
function _exportBlock(vars, exports) {
  const exported = new Set(exports.map(e => e.name));
  const credentials = vars.filter(v => !exported.has(v.name));
  const required = credentials.filter(v => v.required);
  const optional = credentials.filter(v => !v.required);

  const sections = [];
  if (required.length > 0) {
    sections.push(['# Credentials', ...required.map(v => `export ${v.name}=""`)].join('\n'));
  }
  if (optional.length > 0) {
    sections.push(
      ['# Optional credentials', ...optional.map(v => `# export ${v.name}=""`)].join('\n')
    );
  }
  const supplied = exports.filter(e => e.required);
  const computed = exports.filter(e => !e.required);
  const exportLines = list =>
    list.map(e => `${e.comment ? `# ${e.comment}\n` : ''}export ${e.name}="${e.value}"`).join('\n');
  if (supplied.length > 0) {
    sections.push(`# Replace these with your own values\n${exportLines(supplied)}`);
  }
  if (computed.length > 0) sections.push(exportLines(computed));
  return sections.join('\n\n');
}
