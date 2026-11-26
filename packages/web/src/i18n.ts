/** Tiny i18n: flat JSON dictionaries (sk.json, en.json), {placeholders} and plural objects via Intl.PluralRules. */
import en from './i18n/en.json';
import sk from './i18n/sk.json';

export type Lang = 'sk' | 'en';
export const DICTS = { sk, en } as const;
export type Key = keyof typeof sk;
type Plural = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };

export function translate(lang: Lang, key: Key, params: Record<string, string | number> = {}): string {
  const entry = (DICTS[lang] as Record<string, string | Plural>)[key] ?? (DICTS.sk as Record<string, string | Plural>)[key] ?? key;
  const text = typeof entry === 'string' ? entry : (entry[new Intl.PluralRules(lang).select(Number(params.n ?? 0))] ?? entry.other);
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (params[name] !== undefined ? String(params[name]) : all));
}

const STORAGE = 'envguard.lang';

export function initialLang(): Lang {
  const saved = globalThis.localStorage?.getItem(STORAGE);
  if (saved === 'sk' || saved === 'en') return saved;
  return /^(sk|cs)\b/i.test(globalThis.navigator?.language ?? '') ? 'sk' : 'en';
}

export function saveLang(lang: Lang): void {
  globalThis.localStorage?.setItem(STORAGE, lang);
}
