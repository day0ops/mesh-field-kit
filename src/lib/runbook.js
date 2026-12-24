// src/lib/runbook.js
import inquirer from 'inquirer';
import chalk from 'chalk';
import fs from 'fs';
import path from 'path';
import { load as yamlLoad } from 'js-yaml';
import { glob } from 'glob';
import { Prompts } from './prompts.js';
import { readerEnvironment, readerExportsIn, READER_VARS } from './runbook-adapters/reader-vars.js';

function _choiceName(label) {
  return '  ' + label;
}

function _separator(title) {
  return new inquirer.Separator(chalk.bold.magenta(` ${title}`));
}

function _gap() {
  return new inquirer.Separator(' ');
}

export class RunbookPicker {
  /**
   * Build a flat, category-grouped choice list for Prompts.multiSelect.
   * @param {Array} allUsecases - usecases with `_filePath` set (see listUsecases)
   * @returns {Array} choices, ready for Prompts.multiSelect
   */
  static buildUsecaseChoices(allUsecases) {
    const humanize = s => s.replace(/-/g, ' ');
    const getCategory = u => u._filePath.split('/')[3];

    const byCategory = new Map();
    for (const u of allUsecases) {
      const cat = getCategory(u);
      if (!byCategory.has(cat)) byCategory.set(cat, []);
      byCategory.get(cat).push(u);
    }

    const choices = [];
    for (const [cat, usecases] of [...byCategory.entries()].sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      if (choices.length > 0) choices.push(_gap());
      choices.push(_separator(humanize(cat)));
      for (const u of [...usecases].sort((a, b) =>
        a.metadata.name.localeCompare(b.metadata.name)
      )) {
        choices.push({ name: _choiceName(u.metadata.name), value: u.metadata.name });
      }
    }
    return choices;
  }

  async pick(options = {}) {
    // 1. Load and filter profiles
    const profiles = await this.listProfiles();
    const filtered = profiles.filter(p => p.spec?.infra && p.spec?.environment);

    if (filtered.length === 0) {
      throw new Error('No profiles with spec.infra found in config/profiles/');
    }

    // 2. Interactive profile selection
    const profileName = await Prompts.select(
      'Select a profile to generate a runbook for:',
      filtered.map(p => ({
        name: p.metadata.name,
        short: p.metadata.name,
        description: (p.metadata.description || '').trim() || null,
        value: p.metadata.name,
      }))
    );

    const profile = filtered.find(p => p.metadata.name === profileName);
    const infraProfile = await this.loadInfraProfile(profile.spec.infra);
    const environment = await this.loadEnvironment(profile.spec.environment);

    // 3. Use case selection — flat, category-grouped multiselect, pre-scoped to whichever
    // topology (single-cluster vs multi-cluster) the selected profile's infra actually has. A
    // single-cluster profile can never satisfy a multi-cluster use case's spec.clusters, and
    // vice versa, so there's nothing to ask — it's fully determined by the profile's cluster
    // count, not a separate choice.
    const scope = inferUsecaseScope(infraProfile);
    const allUsecases = usecasesInScope(await this.listUsecases(infraProfile), infraProfile);
    let selectedUsecases = [];
    if (allUsecases.length > 0) {
      console.log(
        `\nUse case scope: ${scope.replace(/-/g, ' ')} (inferred from ${infraProfile.spec?.clusters?.length || 0} cluster(s) in profile)`
      );

      const choices = RunbookPicker.buildUsecaseChoices(allUsecases);
      const selectedNames = await Prompts.multiSelect('Select use cases to include:', choices);
      selectedUsecases = allUsecases.filter(u => selectedNames.includes(u.metadata.name));
    }

    // 4. Output config — always prefix today's date (local), stripping any existing date prefix
    const _d = new Date();
    const today = [
      _d.getFullYear(),
      String(_d.getMonth() + 1).padStart(2, '0'),
      String(_d.getDate()).padStart(2, '0'),
    ].join('-');
    const baseFilename = (options.filename || profileName).replace(/^\d{4}-\d{2}-\d{2}-/, '');
    const defaultFilename = `${today}-${baseFilename}`;

    const { outputDir, filename } = await inquirer.prompt([
      {
        type: 'input',
        name: 'outputDir',
        message: 'Output directory:',
        default: options.output || 'docs/runbooks',
      },
      {
        type: 'input',
        name: 'filename',
        message: 'Filename (without file extension):',
        default: defaultFilename,
      },
    ]);

    return { profile, infraProfile, environment, usecases: selectedUsecases, outputDir, filename };
  }

  async listProfiles() {
    const files = await glob('config/profiles/*.yaml');
    const loaded = await Promise.all(
      files.map(async f => {
        try {
          return yamlLoad(await fs.promises.readFile(f, 'utf8'));
        } catch {
          return null;
        }
      })
    );
    return loaded.filter(Boolean);
  }

  async loadInfraProfile(name) {
    const filePath = `config/infra/${name}.yaml`;
    return yamlLoad(await fs.promises.readFile(filePath, 'utf8'));
  }

  async loadEnvironment(name) {
    const filePath = `config/environments/${name}.yaml`;
    return yamlLoad(await fs.promises.readFile(filePath, 'utf8'));
  }

  async listUsecases(infraProfile) {
    const files = await glob('config/usecases/**/*.yaml');
    const clusterNames = (infraProfile.spec.clusters || []).map(c => c.name);
    const loaded = await Promise.all(
      files.map(async f => {
        try {
          const data = yamlLoad(await fs.promises.readFile(f, 'utf8'));
          if (data) {
            // Derive category from path: config/usecases/<scope>/<category>/...
            const parts = f.split('/');
            data._filePath = f;
            data._category = parts.length >= 4 ? `${parts[2]} / ${parts[3]}` : 'other';
          }
          return data;
        } catch {
          return null;
        }
      })
    );
    return loaded.filter(u => {
      if (!u || u.kind !== 'UseCase') return false;
      if (!u.spec?.clusters || u.spec.clusters.length === 0) return true;
      return u.spec.clusters.some(c => clusterNames.includes(c.name));
    });
  }
}

// A use case under config/usecases/single-cluster/ can only ever declare 0 or 1 clusters in
// spec.clusters; one under multi-cluster/ is written assuming 2+. Matching that folder to the
// profile's actual cluster count is the only sensible scope — never a user choice.
export function inferUsecaseScope(infraProfile) {
  return (infraProfile.spec?.clusters || []).length > 1 ? 'multi-cluster' : 'single-cluster';
}

/**
 * Use cases that fit a profile: those in its scope's folder, plus any written for exactly this
 * infra, such as a single-cluster use case that runs on one cluster of a multi-cluster infra.
 * @param {Array} usecases - use cases with `_filePath` set (see RunbookPicker.listUsecases)
 * @param {object} infraProfile
 * @returns {Array}
 */
export function usecasesInScope(usecases, infraProfile) {
  const scope = inferUsecaseScope(infraProfile);
  return usecases.filter(
    u => u._filePath.split('/')[2] === scope || u.spec?.infra === infraProfile.metadata.name
  );
}

export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/ /g, '-');
}

/**
 * Hands out unique heading anchors the way GitHub does: the first "steps" is `steps`, the next
 * `steps-1`, then `steps-2`. Share one instance across everything rendered into a single document.
 */
export class HeadingSlugger {
  #seen = new Map();

  slug(text) {
    const base = slugify(text);
    const count = this.#seen.get(base) || 0;
    this.#seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  }
}

/**
 * Collect the `##`-`####` headings of markdown, in order, with unique anchors. Headings inside
 * fenced code blocks (shell comments, yaml) are not headings and are skipped.
 * @param {string} content
 * @param {HeadingSlugger} [slugger] - pass a shared one when scanning a document in pieces
 */
export function scanHeadings(content, slugger = new HeadingSlugger()) {
  const entries = [];
  let inFence = false;
  for (const line of content.split('\n')) {
    if (/^```/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const heading = line.match(/^(#{2,4}) (.+)$/);
    if (heading) {
      entries.push({
        level: heading[1].length,
        text: heading[2],
        anchor: slugger.slug(heading[2]),
      });
    }
  }
  return entries;
}

function _buildToc(content) {
  const lines = scanHeadings(content).map(e => {
    const indent = '  '.repeat(e.level - 2);
    return `${indent}- [${e.text}](#${e.anchor})`;
  });
  return `## Table of Contents\n\n${lines.join('\n')}`;
}

export class RunbookBuilder {
  constructor(selection) {
    // The runbook is shared, so the environment's own values (email, DNS zone, ...) become
    // reader-supplied variables rather than being baked in.
    this.selection = { ...selection, environment: readerEnvironment(selection.environment) };
  }

  async _assemble() {
    const { InfraAdapter } = await import('./runbook-adapters/infra.js');
    const { EnvAdapter } = await import('./runbook-adapters/env.js');
    const { DiagramAdapter } = await import('./runbook-adapters/diagram.js');
    const { InstallAdapter } = await import('./runbook-adapters/install.js');
    const { AddonAdapter } = await import('./runbook-adapters/addon.js');
    const { UseCaseAdapter } = await import('./runbook-adapters/usecase.js');

    const infraAdapter = new InfraAdapter();
    const envAdapter = new EnvAdapter();
    const diagramAdapter = new DiagramAdapter();
    const installAdapter = new InstallAdapter();
    const addonAdapter = new AddonAdapter();
    const usecaseAdapter = new UseCaseAdapter();

    // Collect env vars from sync adapters (deduplicated)
    const allEnvVars = [];
    const allEnvExports = [];
    const seenVars = new Set();
    const seenExports = new Set();

    const syncAdapters = [infraAdapter, envAdapter, diagramAdapter, installAdapter, usecaseAdapter];
    for (const adapter of syncAdapters) {
      for (const v of adapter.envVars(this.selection) || []) {
        if (!seenVars.has(v.name)) {
          seenVars.add(v.name);
          allEnvVars.push(v);
        }
      }
      for (const e of adapter.envExports(this.selection) || []) {
        if (!seenExports.has(e.name)) {
          seenExports.add(e.name);
          allEnvExports.push(e);
        }
      }
    }

    // Collect from async addon sidecars
    for (const v of await addonAdapter.envVars(this.selection)) {
      if (!seenVars.has(v.name)) {
        seenVars.add(v.name);
        allEnvVars.push(v);
      }
    }
    for (const e of await addonAdapter.envExports(this.selection)) {
      if (!seenExports.has(e.name)) {
        seenExports.add(e.name);
        allEnvExports.push(e);
      }
    }

    // Generate all lab sections
    const now = new Date();
    const today = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    ].join('-');
    const timestamp = `${today} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')} (local)`;

    const header = `# Mesh Demo Runbook\n\nGenerated: ${timestamp}\n\n---\n`;
    // infra generates 3 labs: 0 (prereqs), 1 (auth), 2 (provisioning)
    const labs012 = infraAdapter.generate(0, this.selection);
    const lab4 = diagramAdapter.generate(4, this.selection);
    // Cert/trust bootstrap (cacerts secrets, SPIRE distinct roots) must exist before ANY
    // addon or mesh component installs — mirrors installer.js's real global-then-per-cluster
    // order (see InstallAdapter.generateCertSetup). Addons (Lab 6) come after, not before.
    const addonPreambles = await addonAdapter.generatePreambles(this.selection);
    const lab5 = installAdapter.generateCertSetup(5, this.selection, addonPreambles);
    const lab6 = await addonAdapter.generate(6, this.selection);
    const lab7 = installAdapter.generate(7, this.selection);
    const lab8 = await usecaseAdapter.generate(8, this.selection);

    // Lab 9 aggregates cleanup from every adapter, in reverse of install order:
    // use cases -> Istio mesh -> addons -> infrastructure (terraform destroy).
    let cleanupIndex = 1;
    const cleanupSections = [];

    const usecaseCleanup = await usecaseAdapter.generateCleanupSections(
      9,
      this.selection,
      cleanupIndex
    );
    cleanupSections.push(...usecaseCleanup);
    cleanupIndex += usecaseCleanup.length;

    const installCleanup = installAdapter.generateCleanupSections(9, this.selection, cleanupIndex);
    cleanupSections.push(...installCleanup);
    cleanupIndex += installCleanup.length;

    const addonCleanup = await addonAdapter.generateCleanupSections(
      9,
      this.selection,
      cleanupIndex
    );
    cleanupSections.push(...addonCleanup);
    cleanupIndex += addonCleanup.length;

    const infraCleanup = infraAdapter.generateCleanupSections(9, this.selection, cleanupIndex);
    cleanupSections.push(...infraCleanup);

    const contextNote = usecaseAdapter.contextNote(this.selection);
    const lab9 = cleanupSections.length
      ? `## Lab 9 — Cleanup\n\n${contextNote ? `${contextNote}\n\n` : ''}${cleanupSections.join('\n\n---\n\n')}`
      : '';

    // Built last: which reader-supplied variables to list depends on what the other labs use.
    const readerNames = new Set(READER_VARS.map(v => v.name));
    const lab3 = envAdapter.generate(3, this.selection, allEnvVars, [
      ...readerExportsIn([labs012, lab4, lab5, lab6, lab7, lab8, lab9].join('\n')),
      ...allEnvExports.filter(e => !readerNames.has(e.name)),
    ]);

    const body = [labs012, lab3, lab4, lab5, lab6, lab7, lab8, lab9].filter(Boolean).join('\n\n');
    const toc = _buildToc(body);
    const content = [header, toc, body].join('\n\n');

    return { content };
  }

  async build() {
    const { content } = await this._assemble();

    const { outputDir, filename } = this.selection;
    fs.mkdirSync(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, `${filename}.md`);
    fs.writeFileSync(outputPath, content, 'utf8');

    const lineCount = content.split('\n').length;
    console.log(`\nRunbook written to ${outputPath} (${lineCount} lines)`);
    return outputPath;
  }

  async buildHtml() {
    const { content } = await this._assemble();
    const { HtmlRenderer } = await import('./runbook-html.js');
    const html = new HtmlRenderer().render(content, this.selection);

    const { outputDir, filename } = this.selection;
    fs.mkdirSync(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, `${filename}.html`);
    fs.writeFileSync(outputPath, html, 'utf8');

    const lineCount = html.split('\n').length;
    console.log(`\nRunbook written to ${outputPath} (${lineCount} lines)`);
    return outputPath;
  }
}
