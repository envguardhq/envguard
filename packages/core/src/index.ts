export { parse, serialize, getValue, warnings } from './dotenv/parse.js';
export type { EnvDocument, EnvNode, EnvWarning, Quote } from './dotenv/parse.js';
export { set, remove, commentOut, appendBlock, isDefaultMarked, encodeValue, readHeader, writeHeader, DEFAULT_MARKER, UnsafeEditError } from './dotenv/edit.js';
export type { SetOptions, BlockEntry, EnvHeader } from './dotenv/edit.js';
export type { Kind, GenerateSpec, VarSpec, VarOverrides, Migration, Manifest } from './schema/types.js';
export { loadSchema } from './schema/load.js';
export type { Schema, SchemaProblem, LoadResult } from './schema/load.js';
export { validateValue, resolveSpec } from './schema/validate.js';
export { compareVersions, isVersion } from './semver.js';
