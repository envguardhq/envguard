import { describe, expect, it } from 'vitest';
import { compareEnvs, createFingerprinter, maskUrlPassword, parse } from '../src/index.js';
import { manifest } from './helpers.js';

const schema = `
APP_KEY: { kind: secret }
APP_ENV: { kind: select, options: [local, production] }
PAYMENT_API_KEY: { kind: string, source: vault:payments/gateway }
LOG_LEVEL: { kind: string, required: false }
`;

describe('compareEnvs', () => {
  it('compares values, masking secrets, vault values and unknown keys', async () => {
    const m = await manifest(schema);
    const fp = await createFingerprinter(new Uint8Array(32));
    const r = await compareEnvs(parse('APP_KEY=same\nAPP_ENV=local\nPAYMENT_API_KEY=sk_1\nEXTRA=x\n'), parse('APP_KEY=same\nAPP_ENV=production\nLOG_LEVEL=\n'), {
      manifest: m,
      fingerprint: fp,
    });
    expect(r).toEqual([
      { key: 'APP_KEY', kind: 'secret', sensitive: true, same: true, left: { state: 'set', fingerprint: await fp('same') }, right: { state: 'set', fingerprint: await fp('same') } },
      { key: 'APP_ENV', kind: 'select', sensitive: false, same: false, left: { state: 'set', value: 'local' }, right: { state: 'set', value: 'production' } },
      { key: 'PAYMENT_API_KEY', kind: 'string', sensitive: true, same: false, left: { state: 'set', fingerprint: await fp('sk_1') }, right: { state: 'missing' } },
      { key: 'LOG_LEVEL', kind: 'string', sensitive: false, same: false, left: { state: 'missing' }, right: { state: 'empty', value: '' } },
      { key: 'EXTRA', sensitive: true, same: false, left: { state: 'set', fingerprint: await fp('x') }, right: { state: 'missing' } },
    ]);
  });

  it('works without a manifest (everything is masked)', async () => {
    const fp = await createFingerprinter();
    const r = await compareEnvs(parse('A=1\n'), parse('A=1\n'), { fingerprint: fp });
    expect(r).toEqual([{ key: 'A', sensitive: true, same: true, left: { state: 'set', fingerprint: await fp('1') }, right: { state: 'set', fingerprint: await fp('1') } }]);
  });
});

describe('passwords inside URLs', () => {
  it('are masked like in the Inspector design, but still compared', async () => {
    const m = await manifest('DATABASE_URL: { kind: url }\n');
    const fp = await createFingerprinter();
    const [item] = await compareEnvs(parse('DATABASE_URL=postgres://shop:hunter2@localhost:5432/shop\n'), parse('DATABASE_URL=postgres://shop:other@localhost:5432/shop\n'), { manifest: m, fingerprint: fp });
    expect(item).toMatchObject({ same: false, left: { value: 'postgres://shop:•••@localhost:5432/shop' }, right: { value: 'postgres://shop:•••@localhost:5432/shop' } });
    expect(JSON.stringify(item)).not.toMatch(/hunter2|other/);
  });

  it('leaves URLs without a password alone', async () => {
    const m = await manifest('A: { kind: url }\n');
    const [item] = await compareEnvs(parse('A=https://user@shop.sk/x\n'), parse(''), { manifest: m, fingerprint: await createFingerprinter() });
    expect(item?.left.value).toBe('https://user@shop.sk/x');
  });
});

describe('maskUrlPassword edge cases', () => {
  it.each([
    ['postgres://shop:p@ss@db/shop', 'postgres://shop:•••@db/shop'],
    ['postgres://shop:pa/ss@db/shop', 'postgres://shop:•••@db/shop'],
    ['postgres://shop:secret@db:5432/shop?sslmode=require', 'postgres://shop:•••@db:5432/shop?sslmode=require'],
    ['https://shop.sk/register?email=a@b.sk', 'https://shop.sk/register?email=a@b.sk'],
    ['https://shop.sk/#a@b', 'https://shop.sk/#a@b'],
    ['https://ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789@github.com/x.git', 'https://•••@github.com/x.git'],
    ['ssh://deploy@app1.example.com/srv', 'ssh://deploy@app1.example.com/srv'],
    ['redis://:onlypass@cache:6379', 'redis://:•••@cache:6379'],
    ['not a url', 'not a url'],
  ])('%s → %s', (input, expected) => {
    expect(maskUrlPassword(input)).toBe(expected);
  });
});
