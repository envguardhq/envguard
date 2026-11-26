import { describe, expect, it } from 'vitest';
import { run, tmpTree } from './helpers.js';

describe('envguard schema lint', () => {
  it('warns about risky unquoted values; --strict turns warnings into exit 5; errors exit 2', async () => {
    const risky = tmpTree({ 'env.schema.yaml': 'FEATURE:\n  kind: select\n  options: [yes, no]\nZIP:\n  kind: string\n  default: 08\n' });
    const r = await run(['schema', 'lint'], { cwd: risky });
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/env\.schema\.yaml:3:\d+: warning: .*yes/);
    expect(r.stderr).toMatch(/env\.schema\.yaml:6:\d+: warning: .*08/);
    expect(r.stdout).toMatch(/2 variables, 3 warning\(s\)/);
    expect((await run(['schema', 'lint', '--strict'], { cwd: risky })).code).toBe(5);

    const clean = tmpTree({ 'env.schema.yaml': 'FEATURE:\n  kind: select\n  options: ["yes", "no"]\n' });
    expect((await run(['schema', 'lint', '--strict'], { cwd: clean })).code).toBe(0);

    const broken = tmpTree({ 'env.schema.yaml': 'FEATURE:\n  kind: nonsense\n' });
    const b = await run(['schema', 'lint'], { cwd: broken });
    expect(b.code).toBe(2);
    expect(b.stderr).toMatch(/env\.schema\.yaml:2:\d+: error/);
    expect((await run(['schema'], { cwd: clean })).code).toBe(2);
  });

  it('warns about env.<name> overrides that match no profile environment (QA-04); skipped without .envguardrc', async () => {
    const schema = 'SENTRY_DSN:\n  kind: url\n  required: false\n  env:\n    production: { required: true }\n';
    const rc = '[profile.local]\npath = ./.env\n\n[profile.live]\npath = ./live.env\nenv = prod\n';
    const dir = tmpTree({ 'env.schema.yaml': schema, '.envguardrc': rc });
    const r = await run(['schema', 'lint'], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('env.schema.yaml: warning: SENTRY_DSN: env.production matches no profile environment (local, prod)');
    expect(r.stdout).toMatch(/1 variables, 1 warning\(s\)/);
    expect((await run(['schema', 'lint', '--strict'], { cwd: dir })).code).toBe(5);

    const ok = tmpTree({ 'env.schema.yaml': schema.replace('production', 'prod'), '.envguardrc': rc });
    expect((await run(['schema', 'lint', '--strict'], { cwd: ok })).code).toBe(0);
    const bare = tmpTree({ 'env.schema.yaml': schema });
    const b = await run(['schema', 'lint', '--strict'], { cwd: bare });
    expect(b.code).toBe(0);
    expect(b.stderr).toBe('');
  });
});
