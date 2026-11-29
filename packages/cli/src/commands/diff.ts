/**
 * envguard diff – three modes (docs/ANALYSIS.md → Príkaz diff):
 *   diff --from old.json [--to new.json]   version vs. version (manifests only; --to defaults to the project manifest)
 *   diff <profile>                         local vs. profile (values)
 *   diff <profileA> <profileB>             profile vs. profile
 * Sensitive values are never printed: only SET / EMPTY / MISSING and whether both sides match – except with --reveal
 * (interactive terminal, confirmed, recorded in the server's audit log before anything is shown).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { hostname } from 'node:os';
import pc from 'picocolors';
import { compareEnvs, createFingerprinter, DiffBackwardsError, diffManifests, getValue, isVersion, parse as parseEnv, parseManifest, type CompareItem, type Manifest, type SideValue } from '@envguardhq/core';
import { parse } from '../args.js';
import { context, type Context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';
import { call, fetchManifest, registryOf } from '../registry.js';
import { loadManifest, openTarget } from '../target.js';

export const help = 'Compare versions or environments (secrets masked)';
export const usage = 'Usage: envguard diff --from <manifest|version> [--to …] | diff <profile> | diff <profileA> <profileB>';

const v = (version: string) => (version.startsWith('v') ? version : `v${version}`);

/** A manifest file, or – when no such file exists and the value is a version – that version from the registry. */
async function manifestFile(ctx: Context, value: string): Promise<Manifest> {
  const file = resolve(ctx.io.cwd, value);
  if (!existsSync(file)) {
    const reg = isVersion(value) ? registryOf(ctx) : undefined;
    const project = ctx.config.values.get('project')?.value;
    if (reg && project) return fetchManifest(reg, project, value);
    throw new CliError(ExitCode.ManifestNotFound, `Manifest not found: ${value} (pass a manifest file, or a version with a registry configured)`);
  }
  try {
    return parseManifest(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new CliError(ExitCode.ManifestNotFound, `${value}: ${(e as Error).message}`);
  }
}

const fmt = (x: unknown) => (x === undefined ? '–' : typeof x === 'string' ? x : JSON.stringify(x));

function releaseDiff(io: Io, from: Manifest, to: Manifest, json: boolean): number {
  let d;
  try {
    d = diffManifests(from, to);
  } catch (e) {
    throw new CliError(ExitCode.Usage, e instanceof DiffBackwardsError ? `${e.message} (swap --from and --to)` : (e as Error).message);
  }
  if (json) {
    io.stdout(`${JSON.stringify(d, null, 2)}\n`);
    return ExitCode.Ok;
  }
  const c = pc.createColors(io.isTTY && !io.env.NO_COLOR);
  const width = Math.max(14, ...d.changes.map((x) => (x.from ?? x.key).length + 1));
  io.stdout(`${c.cyan('◆')} EnvGuard · ${d.project}  ${v(d.fromVersion)} → ${v(d.toVersion)}\n\n`);
  for (const ch of d.changes) {
    const fields = ch.fields?.map((f) => `${f.field}: ${fmt(f.before)} → ${fmt(f.after)}`).join(', ');
    const row = (sym: string, key: string, rest: string) => io.stdout(`  ${sym} ${key.padEnd(width)} ${ch.type.padEnd(8)} ${rest}`.trimEnd() + '\n');
    if (ch.type === 'added') row(c.green('+'), ch.key, ch.kind);
    if (ch.type === 'changed') row(c.yellow('~'), ch.key, fields ?? '');
    if (ch.type === 'renamed') row(c.blue('→'), ch.from ?? '', `→ ${ch.key}${ch.since ? ` (since ${v(ch.since)})` : ''}${fields ? ` · ${fields}` : ''}`);
    if (ch.type === 'removed') row(c.red('-'), ch.key, [ch.since ? `since ${v(ch.since)}` : '', ch.reason ?? ''].filter(Boolean).join(' · '));
  }
  const s = d.summary;
  io.stdout(`\n  ${s.added} added · ${s.changed} changed · ${s.renamed} renamed · ${s.removed} removed · ${s.unchanged} unchanged\n`);
  return ExitCode.Ok;
}

function side(s: SideValue): string {
  if (s.state === 'missing') return 'MISSING';
  if (s.state === 'empty') return 'EMPTY';
  return s.value ?? 'SET';
}

async function envDiff(ctx: Context, left: string, right: string, manifest: Manifest | undefined, json: boolean, reveal: boolean): Promise<number> {
  const a = openTarget(ctx, left);
  const b = openTarget(ctx, right);
  const [ta, tb] = await Promise.all([a.driver.read(), b.driver.read()]);
  const [da, db] = [parseEnv(ta.text), parseEnv(tb.text)];
  const items = await compareEnvs(da, db, { ...(manifest ? { manifest } : {}), fingerprint: await createFingerprinter() });
  const io = ctx.io;
  const revealed = new Set<string>();
  if (reveal) {
    // --reveal (docs/ANALYSIS.md → Bezpečnosť): interactive terminal only, confirmed, recorded in the audit log first
    const keys = items.filter((i) => i.sensitive && !i.same && (i.left.state === 'set' || i.right.state === 'set')).map((i) => i.key);
    if (!keys.length) io.stderr('Nothing to reveal: no secret differs.\n');
    else if (await (io.prompter as NonNullable<Io['prompter']>).confirm(`Show ${keys.length} secret value(s) in plain text? (${keys.join(', ')})`, false)) {
      const reg = registryOf(ctx);
      if (reg) {
        const envs = [...new Set([a.env, b.env])];
        await call(reg, 'POST', `/api/v1/projects/${encodeURIComponent(ctx.config.values.get('project')?.value ?? manifest?.project ?? '')}/reveals`, { envs, keys, host: hostname() });
      } else {
        io.stderr('warning: no registry configured – this reveal is not recorded in any audit log\n');
      }
      for (const k of keys) revealed.add(k);
      for (const i of items) {
        if (!revealed.has(i.key)) continue;
        if (i.left.state === 'set') i.left = { ...i.left, value: getValue(da, i.key) as string };
        if (i.right.state === 'set') i.right = { ...i.right, value: getValue(db, i.key) as string };
      }
    }
  }
  if (json) {
    io.stdout(`${JSON.stringify({ left: { profile: left, target: a.driver.describe() }, right: { profile: right, target: b.driver.describe() }, items }, null, 2)}\n`);
    return ExitCode.Ok;
  }
  const c = pc.createColors(io.isTTY && !io.env.NO_COLOR);
  const kw = Math.max(14, ...items.map((i) => i.key.length + 1));
  const lw = Math.max(left.length, ...items.map((i) => side(i.left).length)) + 2;
  io.stdout(`${c.cyan('◆')} EnvGuard · ${left} ↔ ${right}\n`);
  io.stdout(`  ${left.padEnd(8)} ${a.driver.describe()}\n  ${right.padEnd(8)} ${b.driver.describe()}\n\n`);
  io.stdout(`    ${'KEY'.padEnd(kw)} ${left.toUpperCase().padEnd(lw)} ${right.toUpperCase()}\n`);
  const mark = (i: CompareItem) => (i.same ? c.green('=') : c.yellow('≠'));
  for (const i of items) io.stdout(`  ${mark(i)} ${i.key.padEnd(kw)} ${side(i.left).padEnd(lw)} ${side(i.right)}${i.sensitive && !i.same && i.left.state === 'set' && i.right.state === 'set' ? c.dim('  (values differ)') : ''}\n`);
  const diff = items.filter((i) => !i.same).length;
  const note = revealed.size ? ` · ${revealed.size} secret value(s) revealed` : items.some((i) => i.sensitive) ? ' · secrets are shown only as SET' : '';
  io.stdout(`\n  ${diff} different · ${items.length - diff} same${note}\n`);
  return ExitCode.Ok;
}

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts, positionals } = parse(args, { from: { type: 'string' }, to: { type: 'string' }, manifest: { type: 'string' }, json: { type: 'boolean' }, reveal: { type: 'boolean' } }, { positionals: true });
  if (opts.reveal && opts.json) throw new CliError(ExitCode.Usage, '--reveal never goes with --json – secret values are not written to machine output');
  if (opts.reveal && (!io.isTTY || !io.prompter)) throw new CliError(ExitCode.Usage, '--reveal works only in an interactive terminal');
  if (opts.reveal && opts.from !== undefined) throw new CliError(ExitCode.Usage, '--reveal compares environments (envguard diff <profile> --reveal), not versions');
  const ctx = context(io);
  if (opts.from !== undefined) {
    if (positionals.length) throw new CliError(ExitCode.Usage, 'Use either --from/--to (versions) or profile names, not both');
    const to = opts.to !== undefined ? await manifestFile(ctx, opts.to) : await loadManifest(ctx, opts.manifest);
    return releaseDiff(io, await manifestFile(ctx, opts.from), to, Boolean(opts.json));
  }
  if (positionals.length === 0 || positionals.length > 2) {
    throw new CliError(ExitCode.Usage, 'Usage: envguard diff --from old.json [--to new.json] | envguard diff <profile> | envguard diff <profileA> <profileB>');
  }
  const [left, right] = positionals.length === 1 ? ['local', positionals[0] as string] : (positionals as [string, string]);
  let manifest: Manifest | undefined;
  try {
    manifest = await loadManifest(ctx, opts.manifest);
  } catch (e) {
    if (opts.manifest) throw e;
    manifest = undefined; // no project manifest yet: every value is treated as sensitive
  }
  return envDiff(ctx, left, right, manifest, Boolean(opts.json), Boolean(opts.reveal));
}
