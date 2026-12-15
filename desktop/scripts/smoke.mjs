#!/usr/bin/env node
// Exercise a fresh packaged application on each native build host, without touching personal app data.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const release = join(root, 'desktop', 'release');
const exe = {
  darwin: join(release, 'mac-arm64', 'D365FO Agent.app', 'Contents', 'MacOS', 'D365FO Agent'),
  win32: join(release, 'win-unpacked', 'D365FO Agent.exe'),
  linux: join(release, 'linux-unpacked', 'd365fo-agent'),
}[process.platform];
if (!exe || !existsSync(exe)) throw new Error(`No packaged application found for ${process.platform}/${process.arch}. Build the desktop app first.`);
const result = spawnSync(process.execPath, [join(root, 'desktop', 'e2e', 'run.mjs')], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    E2E_APP: exe,
    E2E_OUT: process.env.E2E_OUT || join(release, 'smoke'),
    E2E_MODEL: process.env.E2E_MODEL || 'false',
  },
});
process.exit(result.status ?? 1);
