import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getValue, parse } from '@envguardhq/core';
import { localSh, SENTINEL, serve, serverLog, uiProject } from './ui-helpers.js';

const ANSWER = 'answer-sentinel-0b7e';
const prodFile = (dir: string) => join(dir, 'srv/.env');

describe('POST /api/sync/plan', () => {
  it('describes what sync will do, without values or etag', async () => {
    const dir = await uiProject();
    const { post } = await serve(dir, localSh());
    const r = await post('/api/sync/plan', { profile: 'prod' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      profile: 'prod', confirm: true, fromVersion: '1.2.0', toVersion: '1.30.0', upToDate: false,
      renames: [{ from: 'MAIL_HOST', to: 'SMTP_HOST', since: '1.18.0' }],
      removals: [{ key: 'LEGACY_CACHE', since: '1.30.0', reason: 'Replaced by Redis' }],
      generate: [],
    });
    expect(r.body.ask.map((a: { key: string; sensitive: boolean; default: string | null }) => [a.key, a.sensitive, a.default])).toEqual([
      ['MAILER', false, 'smtp'],
      ['PAYMENT_API_KEY', true, null],
    ]);
    expect(r.body.planId).toMatch(/^[\w-]{22}$/);
    expect(JSON.stringify(r.body)).not.toMatch(new RegExp(`${SENTINEL}|etag|[0-9a-f]{64}`));
  });
});

describe('POST /api/sync/apply', () => {
  it('checks confirmation and answers on the server, keeps the plan on 400s, writes once', async () => {
    const dir = await uiProject();
    const { post, get } = await serve(dir, localSh());
    const before = readFileSync(prodFile(dir), 'utf8');
    const { planId } = (await post('/api/sync/plan', { profile: 'prod' })).body;
    const answers = { MAILER: 'ses', PAYMENT_API_KEY: `sk_live_${ANSWER}` };

    expect((await post('/api/sync/apply', { planId, answers })).status).toBe(400); // no confirmation
    expect((await post('/api/sync/apply', { planId, answers, confirm: 'staging' })).status).toBe(400);
    expect((await post('/api/sync/apply', { planId, answers: { MAILER: 'ses' }, confirm: 'prod' })).body.error).toBe('Needs input: PAYMENT_API_KEY');
    expect((await post('/api/sync/apply', { planId, answers: { ...answers, EVIL: 'x' }, confirm: 'prod' })).body.error).toBe('Unknown answer: EVIL');
    const invalid = await post('/api/sync/apply', { planId, answers: { ...answers, MAILER: ANSWER }, confirm: 'prod' });
    expect([invalid.status, invalid.body.error]).toEqual([400, 'Invalid value for MAILER: Must be one of: smtp, ses']);
    expect(invalid.body).toMatchObject({ code: 'answer_invalid', key: 'MAILER', problem: { code: 'option', params: { options: 'smtp, ses' } } });
    expect(JSON.stringify(invalid.body)).not.toContain(ANSWER);
    expect((await post('/api/sync/apply', { planId, answers, confirm: 'prod', updateDefaults: ['APP_KEY'] })).status).toBe(400);
    expect(readFileSync(prodFile(dir), 'utf8')).toBe(before);

    const ok = await post('/api/sync/apply', { planId, answers, confirm: 'prod', profile: 'local' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, written: true, backup: expect.stringMatching(/^\.env\.bak\./), check: { exitCode: 0 } });
    const doc = parse(readFileSync(prodFile(dir), 'utf8'));
    expect([getValue(doc, 'MAILER'), getValue(doc, 'SMTP_HOST'), getValue(doc, 'PAYMENT_API_KEY')]).toEqual(['ses', 'mail', `sk_live_${ANSWER}`]);
    expect(readdirSync(join(dir, 'srv')).filter((f) => f.includes('.bak.'))).toHaveLength(1);
    expect(readFileSync(join(dir, '.env'), 'utf8')).not.toContain('ses'); // the plan's profile, not the body's

    expect((await post('/api/sync/apply', { planId, answers, confirm: 'prod' })).status).toBe(410);
    const compare = await get('/api/compare?right=prod');
    for (const text of [JSON.stringify(ok.body), JSON.stringify(compare.body), serverLog.join('')]) {
      expect(text).not.toContain(ANSWER);
      expect(text).not.toContain(SENTINEL);
    }
  });

  it('returns 409 when the file changed after the plan', async () => {
    const dir = await uiProject();
    const { post } = await serve(dir, localSh());
    const { planId } = (await post('/api/sync/plan', { profile: 'prod' })).body;
    writeFileSync(prodFile(dir), `${readFileSync(prodFile(dir), 'utf8')}X=1\n`);
    const r = await post('/api/sync/apply', { planId, answers: { MAILER: 'ses', PAYMENT_API_KEY: 'k' }, confirm: 'prod' });
    expect(r.status).toBe(409);
    expect(r.body.error).toContain('changed since it was read');
  });

  it('local profile: no confirmation needed; an up-to-date file is not rewritten', async () => {
    const dir = await uiProject();
    const { post } = await serve(dir);
    const plan = (await post('/api/sync/plan', { profile: 'local' })).body;
    expect(plan).toMatchObject({ upToDate: true, confirm: false, ask: [] });
    expect((await post('/api/sync/apply', { planId: plan.planId, answers: {} })).body).toEqual({ ok: true, written: false });
  });

  it('unknown plan or profile', async () => {
    const dir = await uiProject();
    const { post } = await serve(dir);
    expect((await post('/api/sync/apply', { planId: 'nope' })).status).toBe(410);
    expect((await post('/api/sync/plan', { profile: 'nope' })).status).toBe(400);
    expect((await post('/api/sync/plan', {})).status).toBe(400);
  });
});
