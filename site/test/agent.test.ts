import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_CODES } from '../src/data/exit-codes.ts';
import { mdPath, absoluteUrl } from '../src/lib/markdown.ts';

const site = fileURLToPath(new URL('..', import.meta.url));
const dist = join(site, 'dist');
const docsSrc = join(site, 'src', 'content', 'docs');
const read = (p: string) => readFileSync(join(dist, p), 'utf8');
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
/** Prose only: fenced code blocks removed. */
const prose = (md: string) => md.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '');

const missing = !existsSync(join(dist, 'docs')) && 'dist/ missing – run `pnpm site:build` first';

describe('AI-agent outputs in dist/', { skip: missing }, () => {
  const pages = walk(join(dist, 'docs'))
    .filter((f) => f.endsWith('/index.html'))
    .map((f) => relative(dist, dirname(f)));
  const mdFiles = () => pages.map((p) => ({ page: p, md: read(mdPath(p)) }));

  test('llms.txt and llms-full.txt exist', () => {
    assert.ok(existsSync(join(dist, 'llms.txt')));
    assert.ok(existsSync(join(dist, 'llms-full.txt')));
  });

  test('every docs page has a sibling .md', () => {
    assert.ok(pages.length > 30, `found ${pages.length} pages`);
    for (const p of pages) assert.ok(existsSync(join(dist, mdPath(p))), `${mdPath(p)} for ${p}`);
  });

  test('llms.txt links every page .md with an absolute URL', () => {
    const llms = read('llms.txt');
    for (const p of pages) assert.ok(llms.includes(`](${absoluteUrl('/' + mdPath(p))})`), p);
  });

  test('llms-full.txt contains every docs page title', () => {
    const full = read('llms-full.txt');
    const titles = walk(docsSrc)
      .filter((f) => f.endsWith('.mdx'))
      .map((f) => readFileSync(f, 'utf8').match(/^title: (.+)$/m)![1]);
    assert.equal(titles.length, pages.length);
    for (const t of titles) assert.ok(full.includes(`\n# ${t}\n`) || full.startsWith(`# ${t}\n`), t);
  });

  test('no .md has MDX imports, components or root-relative links outside code', () => {
    for (const { page, md } of mdFiles()) {
      const text = prose(md);
      assert.doesNotMatch(text, /^import /m, page);
      assert.doesNotMatch(text, /<Code|<ExitCodes|=\{/, page);
      assert.doesNotMatch(text, /\]\(\/(?!\/)/, page);
    }
  });

  test('example page .md inlines its ?raw files', () => {
    const md = read(mdPath('docs/examples/shop-backend'));
    const schema = readFileSync(join(site, 'examples', 'shop-backend', 'env.schema.yaml'), 'utf8').trimEnd();
    assert.ok(md.includes('```yaml title="env.schema.yaml"\n' + schema + '\n```'));
  });

  test('exit-code pages carry every exit code meaning', () => {
    for (const page of ['docs/reference/exit-codes', 'docs/guides/ai-agents']) {
      const md = read(mdPath(page));
      for (const { code, meaning } of EXIT_CODES) assert.ok(md.includes(`| \`${code}\` | ${meaning} |`), `${page}: ${code}`);
    }
  });

  test('schema/v1.json is byte-identical to the repository schema', () => {
    const published = readFileSync(join(dist, 'schema', 'v1.json'));
    const source = readFileSync(join(site, '..', 'schema', 'envguard-schema-v1.json'));
    assert.ok(published.equals(source));
  });
});
