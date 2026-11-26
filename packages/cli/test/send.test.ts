import { describe, expect, it } from 'vitest';
import { hashPassword } from '../../server/src/auth.js';
import { auditEvents, users } from '../../server/src/db/schema.js';
import { createToken } from '../../server/src/tokens.js';
import { setup } from '../../server/test/helpers.js';
import { decryptSend, unlockKey } from '../../web/src/team/sendCrypto.js';
import { run, tmpTree } from './helpers.js';

const SENTINEL = 'SENTINEL-cli-send-7f3a9c';
const REGISTRY = 'https://envguard.test';

/** envguard send against the in-process server; every request the CLI makes is recorded. */
async function world(role = 'operator') {
  const t = await setup();
  const org = await t.org('A');
  const [u] = await t.db.insert(users).values({ organizationId: org, email: 'op@example.com', name: 'Op', role, passwordHash: await hashPassword('x'.repeat(12)) }).returning({ id: users.id });
  const pat = await createToken(t.db, { organizationId: org, type: 'pat', name: 'cli', scopes: ['manifest:read'], createdByUserId: u?.id as string });
  const seen: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const body = init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('latin1') : String(init?.body ?? '');
    seen.push(`${init?.method ?? 'GET'} ${String(input)} ${JSON.stringify(init?.headers ?? {})} ${body}`);
    return t.app.request(String(input), init);
  };
  /** `answers` – what the user types at the password prompts (a terminal); without it the CLI runs without a TTY. */
  const send = (args: string[], files: Record<string, string> = { 'db.txt': `DB_PASSWORD=${SENTINEL}\n` }, token = pat.token, answers?: string[]) =>
    run(['send', ...args], {
      cwd: tmpTree(files),
      env: { ENVGUARD_REGISTRY: REGISTRY, ENVGUARD_TOKEN: token },
      fetch,
      ...(answers
        ? {
            isTTY: true,
            prompter: {
              select: async () => '',
              confirm: async () => true,
              text: async (_m: string, o: { validate: (v: string) => string | null }) => {
                const a = answers.shift() ?? '';
                const problem = o.validate(a);
                if (problem) throw new Error(`prompt refused: ${problem}`);
                return a;
              },
            },
          }
        : {}),
    });
  return { ...t, org, pat, seen, send };
}

describe('envguard send', () => {
  it('prints only the link; the server gets ciphertext only, never the key or the content', async () => {
    const t = await world();
    const r = await t.send(['db.txt', '--expires', '2d', '--views', '2']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const m = /^https:\/\/envguard\.test\/s\/([0-9a-f-]{36})#k=([A-Za-z0-9_-]{43})\n$/.exec(r.stdout);
    expect(m).not.toBeNull();
    const [, id, key] = m as unknown as [string, string, string];
    expect(t.seen).toHaveLength(1);
    expect(t.seen[0]).toMatch(/^POST https:\/\/envguard\.test\/api\/v1\/send\?hours=48&views=2 /);
    for (const s of [SENTINEL, key, 'db.txt']) expect(t.seen.join('\n')).not.toContain(s);
    const [audit] = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'send.create');
    expect(audit).toMatchObject({ actorType: 'token', actorId: t.pat.id, targetId: id });

    // the recipient (web module) opens and decrypts what the CLI encrypted
    const open = await t.app.request(`/api/v1/s/${id}/open`, { method: 'POST' });
    expect(open.status).toBe(200);
    const out = await decryptSend(new Uint8Array(await open.arrayBuffer()), key);
    expect(out.name).toBe('db.txt');
    expect(new TextDecoder().decode(out.data)).toBe(`DB_PASSWORD=${SENTINEL}\n`);
    expect([...t.responses, ...t.logs].join('\n')).not.toContain(SENTINEL);
  });

  it('a private key is limited to 1 view and 24 h and needs the extra password (terminal only)', async () => {
    const t = await world();
    const files = { 'tls.key': `-----BEGIN PRIVATE KEY-----\n${SENTINEL}\n-----END PRIVATE KEY-----\n` };
    const noTty = await t.send(['tls.key'], files);
    expect(noTty.code).toBe(2);
    expect(noTty.stderr).toMatch(/needs an extra password – run envguard send in a terminal/);
    expect((await t.send(['tls.key'], files, undefined, ['heslo cez telefon', 'iné heslo xyz'])).stderr).toMatch(/do not match/);
    const r = await t.send(['tls.key', '--expires', '7d', '--views', '3'], files, undefined, ['heslo cez telefon', 'heslo cez telefon']);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/Private key detected/);
    expect(t.seen.at(-1)).toMatch(/\?hours=24&views=1&privateKey=1&password=1 /);
    const m = /\/s\/([0-9a-f-]{36})#p=([A-Za-z0-9_-]{118})$/.exec(r.stdout.trim());
    expect(m).not.toBeNull();
    expect(r.stdout + r.stderr).not.toContain('heslo cez telefon');
    // the recipient (web module): wrong password fails locally, the right one unlocks and decrypts
    await expect(unlockKey(m?.[2] as string, 'zle heslo 12345')).rejects.toMatchObject({ name: 'WrongPassword' });
    const key = await unlockKey(m?.[2] as string, 'heslo cez telefon');
    const open = await t.app.request(`/api/v1/s/${m?.[1]}/open`, { method: 'POST' });
    expect(new TextDecoder().decode((await decryptSend(new Uint8Array(await open.arrayBuffer()), key)).data)).toContain(SENTINEL);
    expect([...t.responses, ...t.logs].join('\n')).not.toContain('heslo cez telefon');
  }, 30_000);

  it('--password on an ordinary file wraps the key too; a short password is refused', async () => {
    const t = await world();
    const before = t.seen.length;
    const short = await t.send(['db.txt', '--password'], undefined, undefined, ['kratke']);
    expect(short.code).not.toBe(0);
    expect(short.stderr).toMatch(/At least 10/); // the real prompt keeps asking; here the fake prompt gives up
    expect(t.seen.length).toBe(before); // nothing was uploaded
    const r = await t.send(['db.txt', '--password'], undefined, undefined, ['dlhe heslo 2026', 'dlhe heslo 2026']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/#p=[A-Za-z0-9_-]{118}\n$/);
    expect(t.seen.at(-1)).toMatch(/&password=1 /);
    expect((await t.send(['db.txt', '--password'])).code).toBe(2); // no terminal
  }, 30_000);

  it('usage errors, a deploy token, a viewer and no server give the right exit codes', async () => {
    const t = await world();
    expect((await t.send([])).code).toBe(2);
    expect((await t.send(['missing.txt'])).code).toBe(2);
    // a secret typed instead of a file name is never echoed back (QA-01)
    const typo = await t.send([SENTINEL]);
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain('File not found (envguard send expects a path to a file)');
    expect(typo.stderr + typo.stdout).not.toContain(SENTINEL);
    expect((await t.send(['db.txt', '--expires', '8d'])).code).toBe(2);
    expect((await t.send(['db.txt', '--views', '11'])).code).toBe(2);
    const p = await t.createProject('shop', t.org);
    const deploy = await createToken(t.db, { organizationId: t.org, type: 'deploy', name: 'd', scopes: ['manifest:read'], projectId: p.id, expiresAt: new Date('2027-01-01') });
    const r = await t.send(['db.txt'], undefined, deploy.token);
    expect(r.code).toBe(8);
    expect(r.stderr).toMatch(/personal token/);
    expect(r.stderr + r.stdout).not.toContain(SENTINEL);
    const v = await world('viewer');
    expect((await v.send(['db.txt'])).code).toBe(8);
    const none = await run(['send', 'db.txt'], { cwd: tmpTree({ 'db.txt': 'x' }), env: {} });
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/No EnvGuard server configured/);
  });
});
