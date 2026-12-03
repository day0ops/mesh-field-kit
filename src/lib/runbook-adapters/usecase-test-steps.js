// src/lib/runbook-adapters/usecase-test-steps.js
import { UseCaseTestRunner } from '../usecase-tests.js';
import { IstioctlHelper } from '../istioctl.js';
import { codifyProse, inlineCode } from './codify.js';
import { contextVar } from './context-var.js';
import { resolveRunbookTemplates } from './template-vars.js';

const GATEWAY_ADDRESS_VAR = '$GATEWAY_ADDRESS';

/**
 * A use case's `spec.tests` as a "Test it" section: for each test the commands the runner would
 * run (setup, steps, teardown) and what to expect from them. The commands are the runner's own,
 * so a reader sees exactly what `usecase test` checks.
 * @param {object} usecase
 * @param {{ environment?: object }} selection
 * @returns {string[]} markdown lines, empty when the use case has no tests
 */
export function renderTests(usecase, selection) {
  const tests = (usecase.spec.tests || [])
    .filter(t => t.steps?.length)
    .map(t => resolveRunbookTemplates(t, { env: selection.environment }));
  if (!tests.length) return [];

  const spec = usecase.spec;
  const lines = ['**Test it**', ''];

  const gateway = _gatewayAddressBlock(tests, spec);
  if (gateway.length) lines.push(...gateway);

  for (const test of tests) {
    const heading = `**${_sentence(test.name)}**`;
    lines.push(
      test.description ? `${heading}: ${codifyProse(test.description.trim())}` : heading,
      ''
    );

    if (test.setup?.length) {
      lines.push('Setup:', '', ..._bashBlock(_commands(test.setup, test, spec)));
    }
    lines.push(..._renderSteps(test, spec));
    if (test.teardown?.length) {
      lines.push('Teardown:', '', ..._bashBlock(_commands(test.teardown, test, spec)));
    }
  }
  return lines;
}

// The runner finds the gateway address itself when a send-request step names none. A reader sets
// the variable once, from the same lookups.
function _gatewayAddressBlock(tests, spec) {
  for (const test of tests) {
    for (const step of [...(test.setup || []), ...test.steps]) {
      if (step.action !== 'send-request' || step.address || step.autoDetectGwAddress === false) {
        continue;
      }
      const { namespace, gatewayName } = UseCaseTestRunner.gatewayTarget(step, spec);
      const [fromGateway, fromService] = UseCaseTestRunner.gatewayAddressCommands(
        namespace,
        gatewayName,
        _context(step, test, spec)
      );
      return [
        'Requests go to the Gateway address:',
        '',
        '```bash',
        `GATEWAY_ADDRESS=$(${_tidy(fromGateway)})`,
        '# if the Gateway reports no address, use its Service instead',
        `GATEWAY_ADDRESS=\${GATEWAY_ADDRESS:-$(${_tidy(fromService)})}`,
        '```',
        '',
      ];
    }
  }
  return [];
}

// Steps run in order; a verify asserts on the command before it, so each command (or run of
// commands) is followed by what to expect from it.
function _renderSteps(test, spec) {
  const out = [];
  let commands = [];
  let expectations = [];
  let source = 'command';

  const flush = () => {
    if (commands.length) out.push(..._bashBlock(commands));
    if (expectations.length) {
      out.push('Expect:', '', ...expectations.map(e => `- ${e}`), '');
    }
    commands = [];
    expectations = [];
  };

  for (const step of test.steps) {
    if (step.action === 'verify') {
      expectations.push(..._expectations(step.expect || {}, source));
      continue;
    }
    if (expectations.length) flush();
    commands.push(..._commandLines(step, test, spec));
    source = step.action === 'send-request' ? 'request' : 'command';
    if (step.action === 'verify-resource') {
      expectations.push(..._resourceExpectations(step));
    }
  }
  flush();
  return out;
}

function _commands(steps, test, spec) {
  return steps.flatMap(step => _commandLines(step, test, spec));
}

// A step as shell lines: any retry budget as a comment above the command it applies to.
function _commandLines(step, test, spec) {
  const context = _context(step, test, spec);
  const retry = _retryComment(step);
  const lines = retry ? [retry] : [];

  switch (step.action) {
    case 'exec': {
      const command = step.command || step.cmd || '';
      // Same context injection as the runner: every kubectl in the command gets the flag.
      lines.push(
        context && command.startsWith('kubectl ') && !command.includes('--context')
          ? command.replaceAll('kubectl ', `kubectl --context=${context} `)
          : command
      );
      break;
    }
    case 'send-request':
      lines.push(_curl(step));
      break;
    case 'verify-resource': {
      const contextFlag = context ? `--context ${context} ` : '';
      for (const check of step.expect || []) {
        lines.push(
          `kubectl ${contextFlag}get ${step.kind} ${step.name} -n ${step.namespace || 'default'} -o jsonpath=${_shq(check.jsonpath)}`
        );
      }
      break;
    }
    case 'istioctl-zc-endpoints':
      lines.push(
        IstioctlHelper.zcEndpointsCommand({
          service: step.service,
          serviceNamespace: step.serviceNamespace || step.namespace,
          hostname: step.hostname,
          context,
        })
      );
      break;
    case 'wait':
      lines.push(`sleep ${Math.max(1, Math.ceil((step.duration || 1000) / 1000))}`);
      break;
    default:
      lines.push(`# unsupported test action: ${step.action}`);
  }
  return lines.map(_tidy);
}

function _curl(step) {
  const address = step.address || GATEWAY_ADDRESS_VAR;
  const method = (step.method || 'GET').toUpperCase();
  const parts = [
    'curl',
    '-si',
    '--max-time',
    String(UseCaseTestRunner.parseTimeoutSecs(step.timeout)),
  ];
  if (method !== 'GET') parts.push('-X', method);
  parts.push(`"http://${address}${step.path || '/'}"`);
  if (step.hostname) parts.push('-H', `"Host: ${step.hostname}"`);
  for (const [key, value] of Object.entries(step.headers || {})) {
    parts.push('-H', _shq(`${key}: ${value}`));
  }
  if (step.body) {
    parts.push('-d', _shq(typeof step.body === 'string' ? step.body : JSON.stringify(step.body)));
  }
  return parts.join(' ');
}

function _retryComment(step) {
  if (step.retries === undefined) return null;
  const delay =
    step.retryDelay === undefined
      ? ''
      : `, ${UseCaseTestRunner.parseTimeoutSecs(step.retryDelay)}s apart`;
  return `# retry up to ${step.retries} times${delay} until it succeeds`;
}

// Text matches in the runner ignore case, so an expectation is met by any capitalization.
function _expectations(expect, source) {
  const noun = source === 'request' ? 'Response' : 'Output';
  const bullets = [];
  if (expect.statusCode !== undefined) {
    bullets.push(`HTTP status is ${inlineCode(expect.statusCode)}`);
  }
  if (expect.status === 'success') bullets.push('Status is success (2xx)');
  else if (expect.status === 'error') bullets.push('Status is an error (4xx or 5xx)');
  else if (typeof expect.status === 'number') {
    bullets.push(`HTTP status is ${inlineCode(expect.status)}`);
  }
  for (const item of [expect.contains ?? []].flat()) {
    bullets.push(`${noun} contains ${inlineCode(item)} (ignoring case)`);
  }
  for (const item of [expect.notContains ?? []].flat()) {
    bullets.push(`${noun} does not contain ${inlineCode(item)} (ignoring case)`);
  }
  if (expect.exitCode !== undefined) bullets.push(`Exit code is ${inlineCode(expect.exitCode)}`);
  for (const [key, value] of Object.entries(expect.headers || {})) {
    bullets.push(
      value === '*'
        ? `Header ${inlineCode(key)} is present`
        : `Header ${inlineCode(key)} is ${inlineCode(value)}`
    );
  }
  return bullets;
}

function _resourceExpectations(step) {
  return (step.expect || []).map(
    check => `${inlineCode(check.jsonpath)} is ${inlineCode(check.value)}`
  );
}

// Context variable of the step's cluster: the step, else the test, else the use case.
function _context(step, test, spec) {
  const name = (step.clusters || test.clusters || spec.clusters)?.[0]?.name;
  return name ? contextVar(name) : null;
}

function _bashBlock(commands) {
  return commands.length ? ['```bash', ...commands, '```', ''] : [];
}

// Commands are built as `kubectl ${contextFlag} get ...`, which leaves a double space when
// there is no context.
function _tidy(command) {
  return command.replace(/\b(kubectl|istioctl|helm) {2,}/g, '$1 ').trimEnd();
}

// Single-quote a value for the shell.
function _shq(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function _sentence(name = 'unnamed test') {
  const humanized = name.replace(/-/g, ' ');
  return humanized.charAt(0).toUpperCase() + humanized.slice(1);
}
