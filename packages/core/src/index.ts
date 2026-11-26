export { parse, serialize, getValue, warnings } from './dotenv/parse.js';
export type { EnvDocument, EnvNode, EnvWarning, Quote } from './dotenv/parse.js';
export { set, remove, commentOut, appendBlock, isDefaultMarked, encodeValue, DEFAULT_MARKER } from './dotenv/edit.js';
export type { SetOptions, BlockEntry } from './dotenv/edit.js';
export type { Kind, GenerateSpec, VarSpec, VarOverrides, Migration, Manifest } from './schema/types.js';
