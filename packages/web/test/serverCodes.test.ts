import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STATUS_CODES } from '../../server/src/http.js';
import { DICTS } from '../src/i18n.js';

/**
 * QA-08: every error code envguard-server can answer has a `code_<code>` text in sk.json and en.json – except codes
 * only a token (CLI / API) or the `envguard-server` command can get. Each exception says why.
 */
const CLI_ONLY: Record<string, string> = {
  token_invalid: 'only with an Authorization: Bearer header – the web signs in with a cookie',
  token_scope_missing: 'only for a token principal (a user gets forbidden_permission)',
  token_wrong_project: 'only for a token bound to a project',
  token_wrong_env: 'only for a token bound to an environment',
  token_env_unbound: 'GET …/vault/values is for envguard sync with a deploy token',
  deploy_token_required: 'GET …/vault/values is for envguard sync with a deploy token',
  invalid_paths: 'GET …/vault/values is for envguard sync with a deploy token',
  personal_token_required: 'only for a token principal on /send (envguard send)',
  session_required: 'only for a token on a web-only route',
  manifest_too_large: 'manifests are published by the CLI (envguard export), the web only reads them',
  manifest_invalid: 'manifests are published by the CLI',
  manifest_wrong_project: 'manifests are published by the CLI',
  manifest_conflict: 'manifests are published by the CLI',
  snapshot_too_large: 'snapshots are written by envguard sync, the web only reads them',
  key_file_damaged: 'only from `envguard-server recover`',
  authorization_pending: 'device sign-in polling – only envguard login --device asks',
  slow_down: 'device sign-in polling – only envguard login --device asks',
  expired_token: 'device sign-in polling – only envguard login --device asks',
  access_denied: 'device sign-in polling – only envguard login --device asks',
};

const SRCS = [join(__dirname, '../../server/src'), join(__dirname, '../../../ee/server/src')];
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));

function serverCodes(): Set<string> {
  const codes = new Set<string>(Object.values(STATUS_CODES));
  for (const file of SRCS.flatMap(files)) {
    const src = readFileSync(file, 'utf8');
    // { code: 'x' } and { code: cond ? 'x' : 'y' } (not the condition's own literal: `p.kind === 'token' ?`)
    for (const m of src.matchAll(/\bcode: ([^,}\n]+)/g)) for (const l of m[1]!.matchAll(/(?<!==\s*)'([a-z0-9_]+)'(?!\s*\?)/g)) codes.add(l[1]!);
    // new VaultError(status, message, 'code', extra?) – the snake_case literal right before `,` or `)`
    for (const line of src.split('\n')) {
      const at = line.indexOf('new VaultError(');
      if (at >= 0) for (const l of line.slice(at).matchAll(/'([a-z0-9_]+)'(?=\s*[,)])/g)) codes.add(l[1]!);
    }
  }
  return codes;
}

describe('server error codes have web texts (QA-08)', () => {
  const codes = serverCodes();

  it('the extraction finds all three shapes', () => {
    for (const c of ['project_exists', 'token_scope_missing', 'not_signed_in', 'setup_answer_mismatch', 'vault_not_enabled', 'conflict', 'invalid_value']) expect(codes, c).toContain(c);
  });

  it('every code reachable from the web has code_<code> in sk.json and en.json', () => {
    const missing = [...codes].filter((c) => !(c in CLI_ONLY)).flatMap((c) => (['sk', 'en'] as const).filter((l) => !(`code_${c}` in DICTS[l])).map((l) => `${l}: code_${c}`));
    expect(missing).toEqual([]);
  });

  it('exceptions are real codes without a text (no stale entries)', () => {
    for (const c of Object.keys(CLI_ONLY)) {
      expect(codes, c).toContain(c);
      expect(`code_${c}` in DICTS.sk, c).toBe(false);
    }
  });
});
