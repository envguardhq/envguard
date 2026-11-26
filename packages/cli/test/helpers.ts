import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Io } from '../src/io.js';
import { main } from '../src/main.js';

/** A fresh temp directory with the given files (outside the repo, so no real .envguardrc is found). */
export function tmpTree(files: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'envguard-test-')));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI in-process with a fake environment. */
export async function run(argv: string[], over: Partial<Io> = {}): Promise<RunResult> {
  let stdout = '';
  let stderr = '';
  const root = over.cwd ?? tmpTree();
  const io: Io = {
    cwd: root,
    env: {},
    home: join(root, '__home__'),
    platform: process.platform,
    isTTY: false,
    now: () => new Date('2026-11-26T01:00:00Z'),
    ...over,
    stdout: (t) => void (stdout += t),
    stderr: (t) => void (stderr += t),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr };
}
