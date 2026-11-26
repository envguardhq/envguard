/** Warns about unquoted YAML values whose meaning depends on the YAML version or loses its spelling. */
import { isPair, isScalar, isSeq, parseDocument, LineCounter, visit, Scalar } from 'yaml';
import type { SchemaProblem } from './load.js';
import type { VarSpec } from './types.js';

const YAML11_BOOL = /^(y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF)$/;

function pathOf(ancestors: readonly unknown[], node: unknown): string {
  let out = '';
  ancestors.forEach((a, i) => {
    if (isPair(a) && isScalar(a.key)) out += (out ? '.' : '') + String(a.key.value);
    if (isSeq(a)) out += `[${a.items.indexOf((ancestors[i + 1] ?? node) as never)}]`;
  });
  return out;
}

export function lintSchema(text: string): SchemaProblem[] {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, version: '1.2' });
  const out: SchemaProblem[] = [];
  visit(doc, {
    Scalar(key, node, ancestors) {
      if (key === 'key' || node.type !== Scalar.PLAIN || !node.range) return;
      const src = text.slice(node.range[0], node.range[1]).trim();
      let message: string | undefined;
      if (typeof node.value === 'string' && YAML11_BOOL.test(src)) {
        message = `Unquoted ${src} is a string here but a boolean in YAML 1.1 tools; write "${src}"`;
      } else if (typeof node.value === 'number' && String(node.value) !== src) {
        message = `Unquoted ${src} is read as the number ${node.value}; quote it to keep the text`;
      }
      if (!message) return;
      const { line, col } = lineCounter.linePos(node.range[0]);
      out.push({ line, col, path: pathOf(ancestors, node), message });
    },
  });
  return out;
}

export interface EnvOverrideWarning {
  key: string;
  env: string;
  message: string;
}

/**
 * `env.<name>` overrides whose name is none of the known environments (in the CLI: each profile's `env =`, else its
 * name) – such an override never applies. With no known environment (no .envguardrc profiles) nothing is checked.
 */
export function unknownEnvOverrides(vars: Record<string, VarSpec>, envs: readonly string[]): EnvOverrideWarning[] {
  if (!envs.length) return [];
  const known = new Set(envs);
  const list = [...known].sort().join(', ');
  return Object.keys(vars)
    .sort()
    .flatMap((key) => Object.keys(vars[key]?.env ?? {}).filter((env) => !known.has(env)).map((env) => ({ key, env, message: `env.${env} matches no profile environment (${list})` })));
}
