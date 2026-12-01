/**
 * Adversarial tests for the CLI side of client/project names: the one-time warning built from the server's
 * EnvGuard-Project header and the %2F proxy hint. A test that asserts a known gap is `it.fails` with `// FINDING:`.
 */
import { describe, expect, it } from 'vitest';
import { call, type Registry } from '../src/registry.js';

const TOKEN = 'egp_cli_namespace_sentinel_token_0123456789';

function registry(headers: Record<string, string>, status = 200, body = '{}') {
  const warnings: string[] = [];
  const reg: Registry = {
    url: 'https://registry.test',
    token: TOKEN,
    fetch: (async () => new Response(body, { status, headers })) as unknown as typeof fetch,
    warn: (m) => warnings.push(m),
  };
  return { reg, warnings };
}

describe('CLI warning and hint from a client/project name', () => {
  it('neither the warning nor the proxy hint carries the token', async () => {
    const w = registry({ 'EnvGuard-Project': 'acme/shop' });
    await call(w.reg, 'GET', '/api/v1/projects/shop/manifests');
    expect(w.warnings.join('\n')).toContain('acme/shop');
    expect(w.warnings.join('\n')).not.toContain(TOKEN.slice(4));
    const h = registry({}, 404, '<html>Not Found</html>');
    const e = await call(h.reg, 'GET', '/api/v1/projects/acme%2Fshop/manifests').catch((x: Error) => x);
    expect(String(e)).toContain('AllowEncodedSlashes');
    expect(String(e)).not.toContain(TOKEN.slice(4));
  });

  // NS-3 (fixed): fetch allows ESC/BEL in header values, so a malicious or compromised registry could write terminal
  // control sequences (retitle, erase the line, fake output) to the user's stderr through EnvGuard-Project. Only a
  // valid full name ([client/]slug) is shown.
  it('a header that is not a valid full name (terminal escapes) is not echoed to stderr', async () => {
    const w = registry({ 'EnvGuard-Project': '\x1b]0;pwned\x07\x1b[2Kacme/shop' });
    await call(w.reg, 'GET', '/api/v1/projects/shop/manifests');
    expect(w.warnings.join('\n')).not.toContain('\x1b');
  });

  it('an error text from the registry reaches the terminal without control characters (ESC, BEL, C1)', async () => {
    const evil = '\x1b]0;pwned\x07\x1b[2Kforged\x9b2J';
    for (const status of [400, 403, 404, 409, 423, 500]) {
      const w = registry({}, status, JSON.stringify({ error: evil, code: status === 409 ? 'approval_pending' : 'x' }));
      const e = (await call(w.reg, 'GET', '/api/v1/projects/acme%2Fshop/manifests').catch((x: Error) => x)) as Error;
      expect(e.message, String(status)).toContain('forged');
      expect(e.message, String(status)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }
  });
});
