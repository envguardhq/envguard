import { describe, expect, it } from 'vitest';
import { DICTS, codeText } from '../src/i18n.js';

describe('server error codes (code_<code>)', () => {
  it('every mapped code has a text in sk and en', () => {
    const codes = (d: object) => Object.keys(d).filter((k) => k.startsWith('code_')).sort();
    expect(codes(DICTS.sk).length).toBeGreaterThan(10);
    expect(codes(DICTS.en)).toEqual(codes(DICTS.sk));
    for (const k of codes(DICTS.sk)) for (const lang of ['sk', 'en'] as const) expect((DICTS[lang] as Record<string, unknown>)[k], `${lang}.${k}`).toBeTruthy();
  });

  it('translates by code with the answer fields as params', () => {
    expect(codeText('sk', { error: 'The new password needs at least 12 characters', code: 'password_too_short', min: 12 }, 'x')).toBe('Nové heslo musí mať aspoň 12 znakov.');
    expect(codeText('en', { error: 'Cannot diff backwards', code: 'diff_backwards', from: '1.30.0', to: '1.29.0' }, 'x')).toBe('Cannot compare backwards: 1.30.0 is newer than 1.29.0.');
    expect(codeText('sk', { error: 'name is required', code: 'invalid_request' }, 'name is required')).toBe('Neplatná požiadavka: name is required');
  });

  it('falls back to the server message for an unknown code, no code, or a missing field', () => {
    expect(codeText('sk', { error: 'Something new', code: 'brand_new_code' }, 'Something new')).toBe('Something new');
    expect(codeText('sk', { error: 'Old server' }, 'Old server')).toBe('Old server');
    expect(codeText('sk', { error: 'Too many failed attempts', code: 'login_locked' }, 'Too many failed attempts')).toBe('Too many failed attempts');
  });
});
