// Renders every shipped use case for a single- and a multi-cluster profile and checks the
// result is something a reader can run: valid shell, valid YAML after expansion, no leftovers.
import { test, expect, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'child_process';
import { loadAll } from 'js-yaml';
import { RunbookPicker, RunbookBuilder, inferUsecaseScope } from '../../../src/lib/runbook.js';
import { UseCaseAdapter } from '../../../src/lib/runbook-adapters/usecase.js';

// Starting a shell per code block takes seconds, close to the 5s default on a busy machine.
setDefaultTimeout(30_000);

// Contains characters that break naive YAML interpolation (`:` and `#`).
const DUMMY = 'val:#x y';

const rendered = new Map();
const render = profileName => {
  if (!rendered.has(profileName)) rendered.set(profileName, renderOnce(profileName));
  return rendered.get(profileName);
};

async function renderOnce(profileName) {
  const picker = new RunbookPicker();
  const profile = (await picker.listProfiles()).find(p => p.metadata.name === profileName);
  const infraProfile = await picker.loadInfraProfile(profile.spec.infra);
  const environment = await picker.loadEnvironment(profile.spec.environment);
  const scope = inferUsecaseScope(infraProfile);
  const usecases = (await picker.listUsecases(infraProfile)).filter(
    u => u._filePath.split('/')[2] === scope
  );
  const { selection } = new RunbookBuilder({ profile, infraProfile, environment, usecases });
  const adapter = new UseCaseAdapter();
  const md = [
    await adapter.generate(8, selection),
    ...(await adapter.generateCleanupSections(9, selection, 1)),
  ].join('\n\n');
  return { md, usecases, environment };
}

const bashBlocks = md => [...md.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]);

for (const profileName of [
  'eks-single-cluster-mesh-with-kgateway',
  'eks-multi-cluster-peering-with-kgateway',
]) {
  test(`${profileName}: every use case renders as valid shell`, async () => {
    const { md, usecases } = await render(profileName);
    expect(usecases.length).toBeGreaterThan(10);
    const bad = bashBlocks(md).filter(
      block => spawnSync('bash', ['-n'], { input: block, encoding: 'utf8' }).status !== 0
    );
    expect(bad).toEqual([]);
  });

  test(`${profileName}: every use case with tests has a Test it section`, async () => {
    const { md, usecases } = await render(profileName);
    const withTests = usecases.filter(u => u.spec.tests?.some(t => t.steps?.length));
    expect(withTests.length).toBeGreaterThan(5);
    expect(md.match(/^\*\*Test it\*\*$/gm)).toHaveLength(withTests.length);
  });

  test(`${profileName}: every manifest heredoc expands to valid YAML`, async () => {
    const { md } = await render(profileName);
    const failures = [];
    for (const block of bashBlocks(md)) {
      for (const m of block.matchAll(/^kubectl[^\n]*<<EOF\n([\s\S]*?)\nEOF$/gm)) {
        const names = new Set([...m[1].matchAll(/\$\{?([A-Za-z_]\w*)/g)].map(x => x[1]));
        const env = {
          PATH: process.env.PATH,
          ...Object.fromEntries([...names].map(n => [n, DUMMY])),
        };
        const out = spawnSync('bash', ['-c', `cat <<EOF\n${m[1]}\nEOF`], { env, encoding: 'utf8' });
        try {
          loadAll(out.stdout);
        } catch (error) {
          failures.push(error.message.split('\n')[0]);
        }
        if (/\$\{?[A-Za-z_]/.test(out.stdout))
          failures.push(`unexpanded: ${out.stdout.slice(0, 80)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  test(`${profileName}: nothing is left unresolved or personal`, async () => {
    const { md, environment } = await render(profileName);
    expect(md).not.toMatch(/\{\{\s*(env|infra|cluster)\./);
    expect(md).not.toContain('<set ');
    const { acme, dns } = environment.spec;
    const personal = [acme.email, dns.parentZone.domain, dns.parentZone.hostedZoneId];
    expect(personal.every(Boolean)).toBe(true);
    for (const own of personal) expect(md).not.toContain(own);
  });
}
