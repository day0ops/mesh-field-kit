import { test, expect } from 'bun:test';
import { codifyProse, inlineCode } from '../../../src/lib/runbook-adapters/codify.js';

test.each([
  ['set ENABLE_WORKLOAD_CLAIMS=true now', 'set `ENABLE_WORKLOAD_CLAIMS=true` now'],
  ['use PILOT_ENABLE_CA_CRL here', 'use `PILOT_ENABLE_CA_CRL` here'],
  ['label solo.io/service-scope=global.', 'label `solo.io/service-scope=global`.'],
  [
    'annotation ambient.istio.io/bypass-inbound-capture on',
    'annotation `ambient.istio.io/bypass-inbound-capture` on',
  ],
  ['claims solo.io.security-claims/* only', 'claims `solo.io.security-claims/*` only'],
  ['from 169.254.169.111:80 server', 'from `169.254.169.111:80` server'],
  ['value spire.multiRoot: true', 'value `spire.multiRoot`: true'],
  ['also peerCaCrl.enabled on', 'also `peerCaCrl.enabled` on'],
  ['rewrites /api/<service> down', 'rewrites `/api/<service>` down'],
  ['see https://example.com/a/b#c.', 'see `https://example.com/a/b#c`.'],
  ['repo github.com/day0ops/acme-bank today', 'repo `github.com/day0ops/acme-bank` today'],
])('codifyProse wraps %s', (input, expected) => {
  expect(codifyProse(input)).toBe(expected);
});

test('codifyProse leaves plain prose, existing code, links and HTML alone', () => {
  const text = 'Plain words, e.g. a `quoted_thing` and [a link](http://x.y/z) and <br> tags.';
  expect(codifyProse(text)).toBe(text);
});

test('codifyProse leaves fenced code blocks untouched', () => {
  const text = '```bash\nexport A_B=1\n```';
  expect(codifyProse(text)).toBe(text);
});

test('codifyProse returns falsy input as is', () => {
  expect(codifyProse('')).toBe('');
  expect(codifyProse(undefined)).toBeUndefined();
});

test('inlineCode uses a longer fence when the value contains backticks', () => {
  expect(inlineCode('a`b')).toBe('``a`b``');
  expect(inlineCode('plain')).toBe('`plain`');
});
