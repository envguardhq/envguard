import { describe, expect, it } from 'vitest';
// @ts-expect-error – plain .mjs script without types
import { nextVersion } from './next-version.mjs';

describe('nextVersion (automatic release on push to main)', () => {
  it('first release: the version in package.json as it is', () => {
    expect(nextVersion('0.1.0', [])).toEqual({ version: '0.1.0', bump: false });
  });

  it('already released: next patch after the highest release', () => {
    expect(nextVersion('0.1.0', ['v0.1.0'])).toEqual({ version: '0.1.1', bump: true });
    expect(nextVersion('0.1.9', ['v0.1.9', 'v0.1.10', 'v0.1.2'])).toEqual({ version: '0.1.11', bump: true });
  });

  it('a version set by hand above the latest release is released as it is (minor / major)', () => {
    expect(nextVersion('0.2.0', ['v0.1.7'])).toEqual({ version: '0.2.0', bump: false });
    expect(nextVersion('1.0.0-rc.1', ['v0.9.3'])).toEqual({ version: '1.0.0-rc.1', bump: false });
    expect(nextVersion('1.0.0', ['v1.0.0-rc.2'])).toEqual({ version: '1.0.0', bump: false });
  });

  it('refuses an unreleased version below the latest release (the image tag latest must never go back)', () => {
    expect(() => nextVersion('0.1.5', ['v0.2.0'])).toThrow(/not above the latest release 0.2.0/);
    expect(() => nextVersion('1.0.0-rc.1', ['v1.0.0'])).toThrow(/not above/);
  });

  it('after a pre-release the next version is set by hand', () => {
    expect(() => nextVersion('1.0.0-rc.1', ['v1.0.0-rc.1'])).toThrow(/pre-release/);
  });

  it('ignores tags that are not versions and refuses a broken version', () => {
    expect(nextVersion('0.1.0', ['v0.1.0', 'night-build', 'vX'])).toEqual({ version: '0.1.1', bump: true });
    expect(() => nextVersion('1.2', [])).toThrow(/not a version/);
  });
});
