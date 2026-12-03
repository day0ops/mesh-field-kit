import { test, expect } from 'bun:test';
import { HtmlRenderer } from '../../src/lib/runbook-html.js';

const render = md => new HtmlRenderer().render(md, {});

test('inline code inside a blockquote gets a fill distinct from the blockquote background', () => {
  const html = render('# T\n\nGenerated: now\n\n## Lab 1 — A\n\n> note with `code`\n');
  expect(html).toMatch(/blockquote code\s*{\s*background:\s*var\(--surface\)/);
});

test('repeated headings across labs get unique ids matching the nav links', () => {
  const html = render(
    '# T\n\nGenerated: now\n\n## Lab 1 — A\n\n### Steps\n\n## Lab 2 — B\n\n### Steps\n'
  );
  expect(html).toContain('<h3 id="steps">');
  expect(html).toContain('<h3 id="steps-1">');
  expect(html).toContain('href="#steps"');
  expect(html).toContain('href="#steps-1"');
});
