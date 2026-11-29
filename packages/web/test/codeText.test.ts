import { describe, expect, it } from 'vitest';
import { validateValue, validateValueCode, type VarSpec } from '@envguardhq/core';
import { DICTS, codeText, reasonText } from '../src/i18n.js';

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

  it('joins list fields and translates a value problem ({ code, params }) without the value', () => {
    expect(codeText('sk', { error: 'The groups 1 and 6 do not match the recovery key', code: 'setup_answer_mismatch', groups: [1, 6] }, 'x')).toBe('Skupiny 1, 6 nesedia s obnovovacím kľúčom.');
    expect(codeText('en', { code: 'role_cannot_grant', scopes: ['vault:read', 'send'] }, 'x')).toBe('Your role cannot grant: vault:read, send.');
    expect(codeText('sk', { code: 'answer_invalid', key: 'MAILER', problem: { code: 'option', params: { options: 'smtp, ses' } } }, 'x')).toBe('Neplatná hodnota pre MAILER: Musí byť jedna z: smtp, ses');
    expect(codeText('sk', { code: 'answer_invalid', key: 'X', problem: { code: 'brand_new' } }, 'Invalid value for X: …')).toBe('Invalid value for X: …');
    expect(reasonText('sk', { code: 'pattern' })).toBe('Nezodpovedá požadovanému vzoru');
    expect(reasonText('en', { code: 'min_length', params: { min: 32 } })).toBe('Must be at least 32 characters');
    expect(reasonText('sk', { code: 'nope' })).toBeUndefined();
    expect(reasonText('sk', undefined)).toBeUndefined();
  });

  it('every core value-problem code has a reason_<code> text whose English matches validateValue', () => {
    const specs: [VarSpec, string][] = [
      [{ kind: 'url' }, ''], [{ kind: 'select', options: ['a', 'b'] }, 'c'], [{ kind: 'url' }, 'x'], [{ kind: 'email' }, 'x'], [{ kind: 'number' }, 'x'],
      [{ kind: 'number', min: 2 }, '1'], [{ kind: 'number', max: 2 }, '3'], [{ kind: 'port' }, '0'], [{ kind: 'boolean' }, 'x'],
      [{ kind: 'string', min: 4 }, 'abc'], [{ kind: 'string', max: 2 }, 'abc'], [{ kind: 'string', pattern: '^x' }, 'abc'],
    ];
    for (const [spec, value] of specs) {
      const p = validateValueCode(spec, value);
      expect(reasonText('en', p), JSON.stringify(p)).toBe(validateValue(spec, value));
      expect(reasonText('sk', p), JSON.stringify(p)).toBeTruthy();
    }
  });

  it('falls back to the server message for an unknown code, no code, or a missing field', () => {
    expect(codeText('sk', { error: 'Something new', code: 'brand_new_code' }, 'Something new')).toBe('Something new');
    expect(codeText('sk', { error: 'Old server' }, 'Old server')).toBe('Old server');
    expect(codeText('sk', { error: 'Too many failed attempts', code: 'login_locked' }, 'Too many failed attempts')).toBe('Too many failed attempts');
  });
});
