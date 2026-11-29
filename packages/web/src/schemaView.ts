/** Pure view logic for the Schema Inspector (tested in test/schemaView.test.ts; components only render). */
import { compareVersions, HIDDEN, isSensitive, maskUrlPassword, resolveSpec, specYaml, type Manifest, type VarSpec } from '@envguardhq/core';
import type { Key } from './i18n.js';

export type T = (k: Key, p?: Record<string, string | number>) => string;

export interface SchemaFilters { secrets: boolean; vault: boolean; generated: boolean; isNew: boolean; deprecated: boolean }
export const NO_FILTERS: SchemaFilters = { secrets: false, vault: false, generated: false, isNew: false, deprecated: false };

/** Where a variable is required. Not called `Required`, that would shadow TypeScript's own. */
export type RequiredRule = { type: 'yes' } | { type: 'no' } | { type: 'only'; envs: string[] } | { type: 'except'; envs: string[] };
export type ValueSource =
  | { type: 'default'; text: string }
  | { type: 'defaultHidden' }
  | { type: 'generate'; spec: string }
  | { type: 'vault'; path: string }
  | { type: 'operator' };

export interface SchemaRow {
  key: string;
  spec: VarSpec;
  sensitive: boolean;
  required: RequiredRule;
  value: ValueSource;
  isNew: boolean;
  deprecated: boolean;
}

const isVault = (spec: VarSpec) => spec.source?.startsWith('vault:') ?? false;
const sorted = (xs: string[]) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** Uses core's resolveSpec for every environment named in `env`, so the text never differs from what check enforces. */
function requiredRule(spec: VarSpec): RequiredRule {
  const base = resolveSpec(spec).required !== false;
  const envs = sorted(Object.keys(spec.env ?? {}));
  const differing = envs.filter((e) => (resolveSpec(spec, e).required !== false) !== base);
  if (differing.length === 0) return { type: base ? 'yes' : 'no' };
  return { type: base ? 'except' : 'only', envs: differing };
}

/** The default as shown: hidden for a sensitive variable or a redacted manifest, a url without its password. */
function defaultText(spec: VarSpec, value: string | number | boolean): string | null {
  if (isSensitive(spec) || value === HIDDEN) return null;
  return spec.kind === 'url' ? maskUrlPassword(String(value)) : String(value);
}

/**
 * The YAML snippet of one variable with its own redaction (it does not trust the caller to have redacted):
 * sensitive defaults become HIDDEN (base and env overrides), url defaults lose their password.
 */
export function snippetYaml(key: string, spec: VarSpec): string {
  const shown = (d: string | number | boolean) => (isSensitive(spec) ? HIDDEN : spec.kind === 'url' && typeof d === 'string' ? maskUrlPassword(d) : d);
  const copy: VarSpec = { ...spec };
  if (spec.default !== undefined) copy.default = shown(spec.default);
  if (spec.env) {
    copy.env = Object.fromEntries(Object.entries(spec.env).map(([e, o]) => [e, o.default === undefined ? o : { ...o, default: shown(o.default) }]));
  }
  return specYaml(key, copy);
}

function valueSource(spec: VarSpec): ValueSource {
  if (isVault(spec)) return { type: 'vault', path: (spec.source as string).slice('vault:'.length) };
  if (spec.generate !== undefined) return { type: 'generate', spec: spec.generate };
  if (spec.default !== undefined) {
    const text = defaultText(spec, spec.default);
    return text === null ? { type: 'defaultHidden' } : { type: 'default', text };
  }
  return { type: 'operator' };
}

/** New in this version: absent from `previous`, and not the target of a rename that happened after it. */
function isNewVar(key: string, m: Manifest, previous: Manifest | undefined): boolean {
  if (!previous || Object.hasOwn(previous.vars, key)) return false;
  return !m.migrations.some((s) => 'rename' in s && s.to === key && compareVersions(s.since, previous.version) > 0);
}

export function schemaRows(m: Manifest, previous: Manifest | undefined, filters: SchemaFilters, query: string): SchemaRow[] {
  const q = query.trim().toLowerCase();
  return sorted(Object.keys(m.vars))
    .map((key): SchemaRow => {
      const spec = m.vars[key] as VarSpec;
      return {
        key, spec, sensitive: isSensitive(spec), required: requiredRule(spec), value: valueSource(spec),
        isNew: isNewVar(key, m, previous), deprecated: spec.deprecated !== undefined,
      };
    })
    .filter((r) =>
      (!filters.secrets || r.sensitive) &&
      (!filters.vault || isVault(r.spec)) &&
      (!filters.generated || r.spec.generate !== undefined) &&
      (!filters.isNew || r.isNew) &&
      (!filters.deprecated || r.deprecated) &&
      (q === '' || [r.key, r.spec.label, r.spec.description].some((s) => s?.toLowerCase().includes(q))));
}

/** `since:` wins; else the oldest of `history` holding the variable (or an older name of it, through renames). */
export function sinceVersion(key: string, m: Manifest, history: Manifest[]): string | null {
  const since = m.vars[key]?.since;
  if (since !== undefined) return since;
  if (history.length < 2) return null;
  const names = new Set([key]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of m.migrations) {
      if ('rename' in s && names.has(s.to) && !names.has(s.rename)) { names.add(s.rename); grew = true; }
    }
  }
  const oldest = [...history]
    .sort((a, b) => compareVersions(a.version, b.version))
    .find((h) => [...names].some((n) => Object.hasOwn(h.vars, n)));
  return oldest?.version ?? null;
}

function requiredText(r: RequiredRule, t: T): string {
  switch (r.type) {
    case 'yes': return t('schemaRequiredYes');
    case 'no': return t('schemaRequiredNo');
    case 'only': return t('schemaRequiredOnly', { envs: r.envs.join(', ') });
    default: return t('schemaRequiredExcept', { envs: r.envs.join(', ') });
  }
}

function generateText(g: string, t: T): string {
  if (g === 'uuid') return t('schemaGenUuid');
  const [enc = '', n = '0'] = g.split(':');
  return enc === 'alnum' ? t('schemaGenChars', { n: Number(n) }) : t('schemaGenBytes', { enc, n: Number(n) });
}

function rangeText(spec: VarSpec, t: T): string | null {
  const { min, max } = spec;
  if (min === undefined && max === undefined) return null;
  // validateValue: number and port compare the value, string and secret the length; other kinds ignore min/max
  const key = spec.kind === 'number' || spec.kind === 'port' ? 'schemaRange' : spec.kind === 'string' || spec.kind === 'secret' ? 'schemaRangeLen' : null;
  if (key === null) return null;
  const part = min !== undefined && max !== undefined ? 'Between' : min !== undefined ? 'Min' : 'Max';
  return t(`${key}${part}` as Key, { min: min ?? '', max: max ?? '' });
}

/** `vault` (only on the vault row) is the path on its own, so the screen can show it prominently. */
export type RuleLine = { label: string; text: string; vault?: string };

export function ruleLines(key: string, spec: VarSpec, t: T): RuleLine[] {
  void key;
  const lines: RuleLine[] = [];
  const add = (label: Key, text: string | null | undefined) => { if (text !== null && text !== undefined) lines.push({ label: t(label), text }); };
  add('schemaRuleType', spec.source !== undefined ? `${spec.kind} · ${t('schemaRuleTypeMasked')}` : spec.kind);
  add('schemaRuleRequired', requiredText(requiredRule(spec), t));
  if (spec.default !== undefined) add('schemaRuleDefault', defaultText(spec, spec.default) ?? t('schemaDefaultHidden'));
  add('schemaRuleOptions', spec.options?.join(', '));
  add('schemaRulePattern', spec.pattern);
  add('schemaRuleRange', rangeText(spec, t));
  add('schemaRuleGenerated', spec.generate && generateText(spec.generate, t));
  if (isVault(spec)) {
    const path = (spec.source as string).slice('vault:'.length);
    lines.push({ label: t('schemaRuleVault'), text: t('schemaRuleVaultText', { path }), vault: path });
  }
  add('schemaRulePlaceholder', spec.placeholder);
  add('schemaRuleHint', spec.hint);
  add('schemaRuleDeprecated', spec.deprecated);
  return lines;
}

export function overrideLines(spec: VarSpec, t: T): { env: string; text: string }[] {
  return sorted(Object.keys(spec.env ?? {})).map((env) => {
    const o = (spec.env as NonNullable<VarSpec['env']>)[env] ?? {};
    const parts: string[] = [];
    if (o.required !== undefined) parts.push(t(o.required ? 'schemaOverrideRequired' : 'schemaOverrideOptional'));
    if (o.default !== undefined) parts.push(t('schemaOverrideDefault', { value: defaultText(spec, o.default) ?? t('schemaDefaultHidden') }));
    return { env, text: parts.join('; ') };
  });
}

/** A known version or the latest, a known variable or the first: a stale or hand-written link never errors. */
export function pickSelection(versions: string[], keys: string[], wanted: { version?: string | null; var?: string | null }): { version: string; key: string | null } {
  const latest = [...versions].sort(compareVersions).at(-1) ?? '';
  const version = wanted.version && versions.includes(wanted.version) ? wanted.version : latest;
  const key = wanted.var && keys.includes(wanted.var) ? wanted.var : keys[0] ?? null;
  return { version, key };
}
