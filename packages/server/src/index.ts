#!/usr/bin/env node
// Community entrypoint. The Enterprise one (ee/server/src/index.ts) calls the same main() with its extension.
import { main } from './main.js';
import { nodeIo } from './node-io.js';

process.exitCode = await main(process.argv.slice(2), nodeIo());
