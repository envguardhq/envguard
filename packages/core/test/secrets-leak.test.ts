/**
 * Security rule (CLAUDE.md): a secret value never shows up in any output of core –
 * results, JSON, warnings or error messages. Every API that sees values is exercised here.
 */
import { describe, expect, it } from 'vitest';
import {
  applySync, checkEnv, compareEnvs, createFingerprinter, parse, planSync, serialize, set, validateValue, validateValueCode, warnings, type VarSpec,
} from '../src/index.js';
import { manifest, SENTINEL } from './helpers.js';

const schema = `
APP_KEY: { kind: secret, generate: base64:32, pattern: ^base64 }
DB_PASSWORD: { kind: secret, min: 100 }
SMTP_PORT: { kind: port }
MAILER: { kind: select, options: [smtp] }
$migrations:
  - { since: 1.1.0, rename: OLD_SECRET, to: NEW_SECRET }
  - { since: 1.1.0, remove: LEGACY_TOKEN }
NEW_SECRET: { kind: secret }
`;
const env = [
  `APP_KEY=${SENTINEL}`,
  `DB_PASSWORD=${SENTINEL}`,
  `SMTP_PORT=${SENTINEL}`,
  `OLD_SECRET=${SENTINEL}`,
  `LEGACY_TOKEN=${SENTINEL}`,
  `UNKNOWN=${SENTINEL}`,
  `UNKNOWN=${SENTINEL}2`,
  `BROKEN="${SENTINEL}`,
  `${SENTINEL} garbage`,
].join('\n');

const leaks = (x: unknown) => JSON.stringify(x).includes(SENTINEL);
const errorOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return `${(e as Error).name}: ${(e as Error).message}`;
  }
  return '';
};

describe('secret values never leak', () => {
  it('check, plan, warnings', async () => {
    const m = await manifest(schema, '1.1.0');
    const doc = parse(env);
    expect(leaks(warnings(doc))).toBe(false);
    expect(leaks(checkEnv(m, doc))).toBe(false);
    expect(leaks(planSync(m, doc))).toBe(false);
  });

  it('validation and sync errors', async () => {
    const m = await manifest(schema, '1.1.0');
    const doc = parse(env);
    const plan = planSync(m, doc);
    const specs: VarSpec[] = [{ kind: 'secret', min: 100 }, { kind: 'port' }, { kind: 'url' }, { kind: 'select', options: ['a'] }, { kind: 'string', pattern: '^x' }];
    for (const spec of specs) {
      expect(validateValue(spec, SENTINEL) ?? '').not.toContain(SENTINEL);
      expect(JSON.stringify(validateValueCode(spec, SENTINEL))).not.toContain(SENTINEL);
    }
    const answers = { APP_KEY: SENTINEL, DB_PASSWORD: SENTINEL, SMTP_PORT: SENTINEL, MAILER: SENTINEL };
    expect(errorOf(() => applySync(doc, plan, answers, { version: '1.1.0', date: 'd', synced: 's' }))).not.toContain(SENTINEL);
    expect(errorOf(() => set(parse(`B="${SENTINEL}\n`), 'C', `"${SENTINEL}" #`))).not.toContain(SENTINEL);
  });

  it('value comparison only shows fingerprints for secrets', async () => {
    const m = await manifest(schema, '1.1.0');
    const r = await compareEnvs(parse(env), parse(`APP_KEY=${SENTINEL}x\n`), { manifest: m, fingerprint: await createFingerprinter() });
    // secrets, the renamed secret and unknown keys are masked; non-secret values (SMTP_PORT) are shown by design
    expect(leaks(r.filter((i) => i.sensitive))).toBe(false);
    expect(r.filter((i) => leaks(i)).map((i) => i.key)).toEqual(['SMTP_PORT']);
  });

  it('the written file is the only place the value goes', async () => {
    const m = await manifest('APP_KEY: { kind: secret }\n', '1.0.0');
    const doc = parse('');
    const out = applySync(doc, planSync(m, doc), { APP_KEY: SENTINEL }, { version: '1.0.0', date: 'd', synced: 's' });
    expect(serialize(out)).toContain(SENTINEL);
  });
});
