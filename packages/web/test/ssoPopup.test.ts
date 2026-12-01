import { describe, expect, it } from 'vitest';
import { SSO_RETURN, ssoChannel, ssoResult, ssoReturnPath, ssoStart } from '../src/team/api.js';

describe('SSO re-authentication in a popup', () => {
  it('starts the reauth with the popup return page and its channel id', () => {
    const url = new URL(ssoStart('kc', 'reauth', ssoReturnPath('abc-1')), 'https://eg.test');
    expect(url.pathname).toBe('/api/v1/auth/sso/kc/start');
    expect(url.searchParams.get('reauth')).toBe('1');
    expect(url.searchParams.get('return')).toBe(`${SSO_RETURN}?n=abc-1`);
  });
  it('the return page reads the channel and the server error the callback appended', () => {
    expect(ssoResult('?n=abc-1')).toEqual({ n: 'abc-1', error: null });
    expect(ssoResult('?n=abc-1&sso_error=sso_reauth_mismatch')).toEqual({ n: 'abc-1', error: 'sso_reauth_mismatch' });
    expect(ssoChannel('abc-1')).not.toBe(ssoChannel('abc-2')); // one prompt per channel: another tab's confirmation is not this one's
  });
});
