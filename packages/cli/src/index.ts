#!/usr/bin/env node
import { homedir } from 'node:os';
import { main } from './main.js';
import { clackPrompter } from './prompter.js';

process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  home: homedir(),
  platform: process.platform,
  stdout: (t) => void process.stdout.write(t),
  stderr: (t) => void process.stderr.write(t),
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  now: () => new Date(),
  prompter: clackPrompter,
});
