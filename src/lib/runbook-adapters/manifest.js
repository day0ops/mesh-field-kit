// src/lib/runbook-adapters/manifest.js

// Dry-run placeholder for a value read from an env var, e.g. `token: <set MY_TOKEN>`.
const ENV_PLACEHOLDER = /(['"]?)<set ([A-Z][A-Z0-9_]*)>\1/g;

// References the runbook itself writes for the reader's shell to fill in: `${NAME}` (with an
// optional `//pattern/replacement` or `:-default` expansion) and a cluster's `$<NAME>_CONTEXT`.
const SHELL_REF = /\$\{[A-Z][A-Z0-9_]*(?:(?:\/\/|:-)[^}]*)?\}|\$[A-Z][A-Z0-9_]*_CONTEXT\b/g;

/**
 * Escape manifest text for an unquoted heredoc: the shell expands only the references the
 * runbook wrote (see SHELL_REF) and `<set VAR>` placeholders, and every other `$`, backtick
 * and backslash stays literal.
 * @param {string} text
 * @returns {string}
 */
export function heredocBody(text) {
  const refs = [];
  const keep = ref => `\uE000${refs.push(ref) - 1}\uE000`;
  return text
    .replace(ENV_PLACEHOLDER, (_, _quote, name) => keep(`"\${${name}}"`))
    .replace(SHELL_REF, keep)
    .replace(/[\\$`]/g, '\\$&')
    .replace(/\uE000(\d+)\uE000/g, (_, i) => refs[Number(i)]);
}

/**
 * Render a manifest as a runnable `kubectl <verb> -f -` heredoc.
 * @param {string} yamlDoc
 * @param {{ verb?: string, contextFlag?: string }} [opts] - `contextFlag` is e.g. `--context $EAST_CONTEXT`
 * @returns {string[]} markdown lines, ending with a blank line
 */
export function manifestBlock(yamlDoc, { verb = 'apply', contextFlag = '' } = {}) {
  const flags = [contextFlag, verb === 'delete' ? '--ignore-not-found=true' : '']
    .filter(Boolean)
    .join(' ');
  const cmd = `kubectl ${verb}${flags ? ` ${flags}` : ''} -f - <<EOF`;
  return ['```bash', cmd, heredocBody(yamlDoc.trim()), 'EOF', '```', ''];
}
