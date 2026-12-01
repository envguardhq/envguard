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

  // FINDING (Info, NS-3): the warning prints the server's EnvGuard-Project value as is. Fetch allows ESC/BEL in header
  // values, so a malicious or compromised registry can write terminal control sequences (retitle, erase the line, fake
  // output) to the user's stderr. Only a valid full name ([client/]slug) should be shown.
  it.fails('a header that is not a valid full name (terminal escapes) is not echoed to stderr', async () => {
    const w = registry({ 'EnvGuard-Project': '\x1b]0;pwned\x07\x1b[2Kacme/shop' });
    await call(w.reg, 'GET', '/api/v1/projects/shop/manifests');
    expect(w.warnings.join('\n')).not.toContain('\x1b');
  });
});
