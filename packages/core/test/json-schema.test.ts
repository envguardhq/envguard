import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isVersion, KINDS, loadSchema } from '../src/index.js';
import { KNOWN_FIELDS } from '../src/schema/load.js';

const json = JSON.parse(readFileSync(join(import.meta.dirname, '../../../schema/envguard-schema-v1.json'), 'utf8'));
const varDef = json.$defs.var;

describe('schema/envguard-schema-v1.json stays in sync with core', () => {
  it('lists the same kinds', () => {
    expect(varDef.properties.kind.enum).toEqual([...KINDS]);
  });

  it('uses the same variable-name rule as loadSchema', () => {
    const pattern = new RegExp(Object.keys(json.patternProperties)[0] as string);
    for (const name of ['APP_KEY', '_X', 'a1', '1A', 'MY-VAR', 'A.B', '__proto__', 'constructor', 'prototype', '__proto__x']) {
      expect(pattern.test(name), name).toBe(loadSchema(`${name}:\n  kind: string\n`).errors.length === 0);
      expect(new RegExp(json.$defs.name.pattern).test(name), name).toBe(pattern.test(name));
    }
  });

  it('uses the same version rule as isVersion', () => {
    const pattern = new RegExp(json.$defs.version.pattern);
    for (const v of ['1', '1.2', '1.30.0', 'v2.0.0', '1.0.0-rc.1', 'next', '1.2.3.4']) expect(pattern.test(v), v).toBe(isVersion(v));
  });

  it('uses the same generate rule', () => {
    const pattern = new RegExp(varDef.properties.generate.pattern);
    for (const g of ['hex:32', 'base64:32', 'base64url:16', 'alnum:24', 'uuid', 'hex', 'hex:0', 'sha:32']) {
      const ok = loadSchema(`A:\n  kind: secret\n  generate: ${g}\n`).errors.length === 0;
      expect(pattern.test(g), g).toBe(ok);
    }
  });

  it('knows every field the loader accepts', () => {
    const fields = Object.keys(varDef.properties).sort();
    expect(fields).toEqual([...KNOWN_FIELDS].sort());
  });
});
