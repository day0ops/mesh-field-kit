import { test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { renderTests } from '../../../src/lib/runbook-adapters/usecase-test-steps.js';

const render = (tests, spec = {}, environment = { spec: {} }) =>
  renderTests({ metadata: { name: 'x' }, spec: { ...spec, tests } }, { environment }).join('\n');

const bashOk = md =>
  [...md.matchAll(/```bash\n([\s\S]*?)```/g)].every(
    m => spawnSync('bash', ['-n'], { input: m[1], encoding: 'utf8' }).status === 0
  );

test('a use case without tests renders nothing', () => {
  expect(renderTests({ spec: {} }, {})).toEqual([]);
  expect(render([{ name: 'empty', steps: [] }])).toBe('');
});

test('a test shows its name and description, with code-like words in code', () => {
  const md = render([
    {
      name: 'cluster-to-vm',
      description: 'Reach the VM through ENABLE_X=true',
      steps: [{ action: 'exec', command: 'echo hi' }],
    },
  ]);
  expect(md).toContain('**Test it**');
  expect(md).toContain('**Cluster to vm**: Reach the VM through `ENABLE_X=true`');
});

test('an exec step is its command, with the cluster context on every kubectl', () => {
  const md = render(
    [
      {
        name: 't',
        clusters: [{ name: 'east' }],
        steps: [{ action: 'exec', command: 'kubectl get a | kubectl get b' }],
      },
    ],
    {}
  );
  expect(md).toContain(
    'kubectl --context=$EAST_CONTEXT get a | kubectl --context=$EAST_CONTEXT get b'
  );
});

test('a verify becomes expectations after the command it checks, with values in code', () => {
  const md = render([
    {
      name: 't',
      steps: [
        { action: 'exec', command: 'echo hi' },
        {
          action: 'verify',
          expect: { contains: ['hi', 'there'], notContains: 'bye', exitCode: 0 },
        },
      ],
    },
  ]);
  expect(md).toContain('```bash\necho hi\n```\n\nExpect:\n\n');
  expect(md).toContain('- Output contains `hi` (ignoring case)');
  expect(md).toContain('- Output contains `there` (ignoring case)');
  expect(md).toContain('- Output does not contain `bye` (ignoring case)');
  expect(md).toContain('- Exit code is `0`');
});

test('each command gets its own expectations', () => {
  const md = render([
    {
      name: 't',
      steps: [
        { action: 'exec', command: 'echo one' },
        { action: 'verify', expect: { contains: '1' } },
        { action: 'exec', command: 'echo two' },
        { action: 'verify', expect: { contains: '2' } },
      ],
    },
  ]);
  expect(md.indexOf('echo one')).toBeLessThan(md.indexOf('contains `1`'));
  expect(md.indexOf('contains `1`')).toBeLessThan(md.indexOf('echo two'));
  expect(md.indexOf('echo two')).toBeLessThan(md.indexOf('contains `2`'));
});

test('retries and the delay between them are shown above the command', () => {
  const md = render([
    {
      name: 't',
      steps: [{ action: 'exec', command: 'echo hi', retries: 5, retryDelay: 6000 }],
    },
  ]);
  expect(md).toContain('# retry up to 5 times, 6s apart until it succeeds\necho hi');
});

test('a send-request becomes a curl against the Gateway address, found once up front', () => {
  const md = render(
    [
      {
        name: 't',
        steps: [
          {
            action: 'send-request',
            path: '/p?a=1&b=2',
            hostname: 'app.example.com',
            method: 'post',
            headers: { 'x-a': "it's" },
            body: { k: 'v' },
          },
          { action: 'verify', expect: { statusCode: 200, headers: { 'x-b': '*', 'x-c': 'v' } } },
        ],
      },
    ],
    { features: [{ name: 'gateway', config: { namespace: 'gw', gatewayName: 'edge' } }] }
  );
  expect(md).toContain('GATEWAY_ADDRESS=$(kubectl get gateway -n gw');
  expect(md.match(/GATEWAY_ADDRESS=\$\(/g)).toHaveLength(1);
  expect(md).toContain(
    `curl -si --max-time 30 -X POST "http://$GATEWAY_ADDRESS/p?a=1&b=2" -H "Host: app.example.com" -H 'x-a: it'\\''s' -d '{"k":"v"}'`
  );
  expect(md).toContain('- HTTP status is `200`');
  expect(md).toContain('- Header `x-b` is present');
  expect(md).toContain('- Header `x-c` is `v`');
  expect(bashOk(md)).toBe(true);
});

test('a send-request to an explicit address needs no Gateway lookup', () => {
  const md = render([
    { name: 't', steps: [{ action: 'send-request', address: 'example.com:8080', path: '/' }] },
  ]);
  expect(md).not.toContain('GATEWAY_ADDRESS=');
  expect(md).toContain('"http://example.com:8080/"');
});

test('verify-resource is a jsonpath get plus the value to expect', () => {
  const md = render([
    {
      name: 't',
      steps: [
        {
          action: 'verify-resource',
          kind: 'gateway',
          name: 'gw',
          namespace: 'demo',
          expect: [{ jsonpath: '{.status.conditions[0].status}', value: 'True' }],
        },
      ],
    },
  ]);
  expect(md).toContain(
    "kubectl get gateway gw -n demo -o jsonpath='{.status.conditions[0].status}'"
  );
  expect(md).toContain('- `{.status.conditions[0].status}` is `True`');
  expect(bashOk(md)).toBe(true);
});

test('istioctl-zc-endpoints and wait are shell commands', () => {
  const md = render([
    {
      name: 't',
      clusters: [{ name: 'east' }],
      steps: [
        { action: 'wait', duration: 2500 },
        { action: 'istioctl-zc-endpoints', hostname: 'a.mesh.internal' },
        { action: 'verify', expect: { contains: 'Healthy' } },
      ],
    },
  ]);
  expect(md).toContain('sleep 3');
  expect(md).toContain('istioctl zc endpoints --hostname a.mesh.internal --context=$EAST_CONTEXT');
});

test('setup and teardown are their own runnable blocks around the steps', () => {
  const md = render([
    {
      name: 't',
      setup: [
        { action: 'exec', command: 'echo setup' },
        { action: 'wait', duration: 1000 },
      ],
      steps: [{ action: 'exec', command: 'echo run' }],
      teardown: [{ action: 'exec', command: 'echo clean' }],
    },
  ]);
  expect(md).toContain('Setup:\n\n```bash\necho setup\nsleep 1\n```');
  expect(md).toContain('Teardown:\n\n```bash\necho clean\n```');
  expect(md.indexOf('echo setup')).toBeLessThan(md.indexOf('echo run'));
  expect(md.indexOf('echo run')).toBeLessThan(md.indexOf('echo clean'));
});

test('env templates in tests resolve against the reader environment', () => {
  const md = render(
    [{ name: 't', steps: [{ action: 'exec', command: 'curl https://{{env.domains.app.main}}/' }] }],
    {},
    { spec: { domains: { app: { main: 'app.${DNS_PARENT_DOMAIN}' } } } }
  );
  expect(md).toContain('curl https://app.${DNS_PARENT_DOMAIN}/');
});
