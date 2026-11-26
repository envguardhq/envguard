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

/**
 * A server answer's `code` in the user's language (QA-08): the `code_<code>` text with the answer's fields as
 * {params} (`{error}` is the server's English message). Falls back to `fallback` (the server's `error`) when the code
 * has no text or the text needs a field the answer lacks.
 */
export function codeText(lang: Lang, data: Record<string, unknown>, fallback: string): string {
  const key = `code_${String(data.code)}`;
  if (typeof data.code !== 'string' || !(key in DICTS.sk)) return fallback;
  const params: Record<string, string | number> = { error: fallback };
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string' || typeof v === 'number') params[k] = v;
    else if (Array.isArray(v) && v.every((x) => typeof x === 'string' || typeof x === 'number')) params[k] = v.join(', '); // groups: [1, 6]
    else if (v && typeof v === 'object') {
      const r = reasonText(lang, v); // problem: { code, params } from core's validateValueCode
      if (r !== undefined) params[k] = r;
    }
  }
  const text = translate(lang, key as Key, params);
  return /\{\w+\}/.test(text) ? fallback : text;
}

/** Why a value is invalid (core's validateValueCode `{ code, params }`) as the `reason_<code>` text; undefined if unknown. */
export function reasonText(lang: Lang, problem: unknown): string | undefined {
  const p = problem as { code?: unknown; params?: Record<string, string | number> } | null;
  const key = `reason_${String(p?.code)}`;
  if (typeof p?.code !== 'string' || !(key in DICTS.sk)) return undefined;
  const text = translate(lang, key as Key, p.params ?? {});
  return /\{\w+\}/.test(text) ? undefined : text;
}

const STORAGE = 'envguard.lang';

/** The saved language (or the browser's) – also the current one, since every switch is saved (saveLang). */
export function initialLang(): Lang {
  const saved = globalThis.localStorage?.getItem(STORAGE);
  if (saved === 'sk' || saved === 'en') return saved;
  return /^(sk|cs)\b/i.test(globalThis.navigator?.language ?? '') ? 'sk' : 'en';
}

export function saveLang(lang: Lang): void {
  globalThis.localStorage?.setItem(STORAGE, lang);
}
