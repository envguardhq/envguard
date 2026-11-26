import { describe, expect, it } from 'vitest';
import { changeAction, checkAction } from '../src/index.js';

describe('operator actions', () => {
  it('release diff rows', () => {
    expect(changeAction({ key: 'APP_KEY', type: 'added', kind: 'secret' }, { kind: 'secret', generate: 'base64:32' })).toBe('auto');
    expect(changeAction({ key: 'MAILER', type: 'added', kind: 'select' }, { kind: 'select', options: ['a'], default: 'a' })).toBe('decision');
    expect(changeAction({ key: 'P', type: 'added', kind: 'string' }, { kind: 'string', source: 'vault:x' })).toBe('external');
    expect(changeAction({ key: 'S', type: 'added', kind: 'url' }, { kind: 'url', required: false })).toBe('none');
    expect(changeAction({ key: 'T', type: 'changed', kind: 'number' })).toBe('none');
    expect(changeAction({ key: 'N', type: 'renamed', kind: 'string', from: 'O' })).toBe('auto');
    expect(changeAction({ key: 'L', type: 'removed', kind: 'url' })).toBe('auto');
    // becomes required (or loses its default) → someone has to provide a value
    expect(changeAction({ key: 'S', type: 'changed', kind: 'url' }, { kind: 'url' }, { kind: 'url', required: false })).toBe('decision');
    expect(changeAction({ key: 'T', type: 'changed', kind: 'number' }, { kind: 'number' }, { kind: 'number', default: 1 })).toBe('decision');
    expect(changeAction({ key: 'T', type: 'changed', kind: 'number' }, { kind: 'number', min: 3 }, { kind: 'number' })).toBe('none');
  });

  it('check items', () => {
    expect(checkAction({ key: 'A', status: 'missing', autoFix: true }, { kind: 'secret', generate: 'hex:8' })).toBe('auto');
    expect(checkAction({ key: 'A', status: 'missing' }, { kind: 'string', source: 'vault:a' })).toBe('external');
    expect(checkAction({ key: 'A', status: 'invalid' }, { kind: 'port' })).toBe('decision');
    expect(checkAction({ key: 'A', status: 'rename' })).toBe('auto');
    expect(checkAction({ key: 'A', status: 'ok' })).toBe('none');
  });
});
