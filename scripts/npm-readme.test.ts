import { describe, expect, it } from 'vitest';
// @ts-expect-error – plain .mjs script without types
import { npmReadme } from './npm-readme.mjs';

const raw = 'https://raw.githubusercontent.com/envguardhq/envguard/v1.2.3';
const blob = 'https://github.com/envguardhq/envguard/blob/v1.2.3';

describe('npmReadme (the root README for the npm page)', () => {
  it('images from the repo point at the tag on raw.githubusercontent', () => {
    expect(npmReadme('<img src=".github/assets/logo.svg" alt="EnvGuard">', 'v1.2.3')).toBe(`<img src="${raw}/.github/assets/logo.svg" alt="EnvGuard">`);
    expect(npmReadme('![Diff](docs/design/screenshots/en/Main.png)', 'v1.2.3')).toBe(`![Diff](${raw}/docs/design/screenshots/en/Main.png)`);
  });

  it('links to repo files point at the tag on github.com', () => {
    expect(npmReadme('<a href="LICENSE">x</a>', 'v1.2.3')).toBe(`<a href="${blob}/LICENSE">x</a>`);
    expect(npmReadme('[Getting started](docs/GETTING_STARTED.md) · [`ee/`](ee/)', 'v1.2.3')).toBe(`[Getting started](${blob}/docs/GETTING_STARTED.md) · [\`ee/\`](${blob}/ee/)`);
  });

  it('absolute URLs, mail and in-page anchors stay as they are', () => {
    const text = '<img src="https://img.shields.io/badge/x"> <a href="#quick-start">Q</a> [mail](mailto:a@b.c) [site](https://envguardhq.github.io/envguard/)';
    expect(npmReadme(text, 'v1.2.3')).toBe(text);
  });
});
