import { test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { heredocBody, manifestBlock } from '../../../src/lib/runbook-adapters/manifest.js';

test('heredocBody keeps reader references so the shell expands them', () => {
  expect(heredocBody('host: x.${DNS_PARENT_DOMAIN}\nctx: $EAST_CONTEXT')).toBe(
    'host: x.${DNS_PARENT_DOMAIN}\nctx: $EAST_CONTEXT'
  );
});

test('heredocBody escapes shell metacharacters that are not runbook references', () => {
  expect(heredocBody('a: $HOME `x` \\d ${lower}')).toBe('a: \\$HOME \\`x\\` \\\\d \\${lower}');
});

test('heredocBody turns <set VAR> placeholders into quoted references', () => {
  expect(heredocBody("token: '<set MY_TOKEN>'")).toBe('token: "${MY_TOKEN}"');
});

test('manifestBlock renders an unquoted kubectl apply heredoc', () => {
  expect(manifestBlock('kind: A\n').join('\n')).toBe(
    '```bash\nkubectl apply -f - <<EOF\nkind: A\nEOF\n```\n'
  );
});

test('manifestBlock adds a context flag and idempotent delete', () => {
  const md = manifestBlock('kind: A', { verb: 'delete', contextFlag: '--context $EAST_CONTEXT' });
  expect(md[1]).toBe('kubectl delete --context $EAST_CONTEXT --ignore-not-found=true -f - <<EOF');
});

test('manifestBlock output expands in bash to the original manifest', () => {
  const doc = 'a: "x $y `z` \\w"\nhost: h.${DNS_PARENT_DOMAIN}';
  const body = manifestBlock(doc).slice(2, -3).join('\n');
  const out = spawnSync('bash', ['-c', `cat <<EOF\n${body}\nEOF`], {
    env: { DNS_PARENT_DOMAIN: 'example.com' },
    encoding: 'utf8',
  });
  expect(out.stdout.trim()).toBe(doc.replace('${DNS_PARENT_DOMAIN}', 'example.com'));
});
