/**
 * Read-only helpers for showing a manifest (Schema Inspector): redaction of sensitive defaults
 * and the env.schema.yaml text of one variable. Pure, no I/O.
 */
import { Document, Scalar } from 'yaml';
import { isSensitive } from '../diff/compare.js';
import type { Manifest, VarSpec } from './types.js';

export const HIDDEN = '•••';

/** Copy of the manifest where secret and vault-sourced variables show no default (base spec nor env overrides). */
export function redactSensitiveDefaults(m: Manifest): Manifest {
  const vars = Object.create(null) as Manifest['vars'];
  for (const [name, spec] of Object.entries(m.vars)) {
    if (!isSensitive(spec)) {
      vars[name] = spec;
      continue;
    }
    const copy: VarSpec = { ...spec };
    if (copy.default !== undefined) copy.default = HIDDEN;
    if (spec.env) {
      copy.env = Object.fromEntries(
        Object.entries(spec.env).map(([e, o]) => [e, o.default === undefined ? o : { ...o, default: HIDDEN }]),
      );
    }
    vars[name] = copy;
  }
  return { ...m, vars };
}

// New VarSpec fields must be listed here, otherwise specYaml drops them.
const ORDER = [
  'kind', 'label', 'description', 'hint', 'placeholder', 'required', 'default', 'options',
  'pattern', 'min', 'max', 'generate', 'source', 'since', 'deprecated', 'env',
] as const;

/** The env.schema.yaml text of one variable; a `default` equal to HIDDEN is marked `# hidden`. */
export function specYaml(key: string, spec: VarSpec): string {
  const ordered: Record<string, unknown> = {};
  for (const field of ORDER) if (spec[field] !== undefined) ordered[field] = spec[field];
  const doc = new Document({ [key]: ordered });
  const hide = (path: string[]) => {
    const def = doc.getIn(path, true);
    if (def instanceof Scalar && def.value === HIDDEN) {
      def.type = Scalar.QUOTE_DOUBLE;
      def.comment = ' hidden';
    }
  };
  hide([key, 'default']);
  for (const env of Object.keys(spec.env ?? {})) hide([key, 'env', env, 'default']);
  return doc.toString();
}
