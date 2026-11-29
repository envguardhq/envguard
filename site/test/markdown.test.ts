import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toMarkdown } from '../src/lib/markdown.ts';

test('toMarkdown keeps fenced code unchanged, MDX-looking lines and inner fences included', () => {
  const fenced = ['````md', "import x from 'y'", "import z from 'w?raw';", '<Foo />', '{a}', '```', '[a](/docs/x/)', '```', '````'].join('\n');
  const body = `Intro.\n\n${fenced}\n\nEnd.`;
  assert.equal(toMarkdown(body, 'src/x.mdx'), body);
});

test('toMarkdown makes base-less prose links absolute', () => {
  assert.equal(toMarkdown('See [SSH](/docs/guides/ssh/).', 'src/x.mdx'), 'See [SSH](https://envguardhq.github.io/envguard/docs/guides/ssh/).');
});

test('toMarkdown fails on an MDX component it cannot export', () => {
  assert.throws(() => toMarkdown('Text\n\n<Unknown />\n', 'src/x.mdx'), /Unknown/);
});
