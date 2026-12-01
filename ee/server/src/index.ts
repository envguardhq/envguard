#!/usr/bin/env node
// Enterprise entrypoint: the core server plus the licence-gated extension. Without a valid licence it behaves as Community.
import sodium from 'libsodium-wrappers';
import { main, nodeIo } from '@envguardhq/server';
import { enterprise, licenseSourceFrom } from './extension.js';
import { kmsFromEnv } from './kms/index.js';
import { TRUSTED_LICENSE_KEYS } from './trusted-keys.js';

await sodium.ready;
const io = nodeIo();
process.exitCode = await main(process.argv.slice(2), io, enterprise(licenseSourceFrom(io.env, io.cwd), TRUSTED_LICENSE_KEYS, kmsFromEnv(io.env)));
