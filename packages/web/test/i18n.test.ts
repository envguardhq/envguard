import { describe, expect, it } from 'vitest';
import { DICTS, translate } from '../src/i18n.js';
import { moveNewNameKey } from '../src/model.js';

const placeholders = (v: unknown): string[] =>
  [...new Set(JSON.stringify(v).match(/\{\w+\}/g) ?? [])].sort();

describe('i18n dictionaries', () => {
  it('sk.json and en.json have the same keys and placeholders', () => {
    expect(Object.keys(DICTS.en).sort()).toEqual(Object.keys(DICTS.sk).sort());
    for (const key of Object.keys(DICTS.sk) as (keyof typeof DICTS.sk)[]) {
      expect(placeholders(DICTS.en[key]), key).toEqual(placeholders(DICTS.sk[key]));
    }
  });

  it('plural objects cover the forms of each language', () => {
    for (const [lang, dict] of Object.entries(DICTS)) {
      const forms = new Intl.PluralRules(lang).resolvedOptions().pluralCategories.filter((c) => c !== 'many');
      for (const [key, value] of Object.entries(dict)) {
        if (typeof value === 'object') for (const f of forms) expect(value, `${lang}.${key}.${f}`).toHaveProperty(f);
      }
    }
  });

  it('formats Slovak plurals and parameters', () => {
    expect(translate('sk', 'prepAuto', { n: 1 })).toBe('1 zmenu automaticky');
    expect(translate('sk', 'prepAuto', { n: 3 })).toBe('3 zmeny automaticky');
    expect(translate('sk', 'prepAuto', { n: 7 })).toBe('7 zmien automaticky');
    expect(translate('sk', 'prepKey', { n: 1 })).toBe('1 externý kľúč');
    expect(translate('en', 'prepDec', { n: 2 })).toBe('2 decisions');
    expect(translate('sk', 'miss', { profile: 'prod' })).toBe('Chýba v prod');
    expect(translate('sk', 'ctaMissing', { profile: 'Prod', version: 'v1.28.0', n: 2, to: '1.30.0' })).toBe('Prod je na v1.28.0 – chýbajú 2 premenné pre v1.30.0');
  });

  it('names the project and environment of a vault write and the new name of a move', () => {
    for (const key of ['vaultAddTo', 'vaultNewVersionIn', 'vaultSavesTo', 'moveNewName', 'moveNewNameBare', 'navOrgGroup'] as const) {
      expect(DICTS.sk, `sk.${key}`).toHaveProperty(key);
      expect(DICTS.en, `en.${key}`).toHaveProperty(key);
    }
    expect(translate('sk', 'vaultAddTo', { project: 'acme/project-one', env: 'prod' })).toBe('Nová hodnota · acme/project-one · prod');
    expect(translate('en', 'vaultSavesTo', { project: 'acme/project-one', env: 'prod' })).toBe('Saved to project acme/project-one, environment prod.');
    expect(translate('en', 'moveNewName', { ref: 'acme/shop', old: 'shop' })).toContain('called acme/shop');
    expect(translate('en', 'moveNewNameBare', { ref: 'acme/shop', old: 'shop' })).toContain('keeps working with a warning');
    expect(moveNewNameKey({ customer: null })).toBe('moveNewNameBare');
    expect(moveNewNameKey({ customer: { slug: 'acme' } })).toBe('moveNewName');
  });
});
