#!/usr/bin/env node
import { existsSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const dir = import.meta.dirname;
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const res = spawnSync(npmCmd, ['ci', '--prefix', 'npm', '--workspaces=false', '--ignore-scripts', '--no-audit', '--no-fund'], {
  cwd: dir,
  stdio: 'inherit',
  shell: process.platform === 'win32'
});
if (res.status !== 0) process.exit(res.status ?? 1);

const linkPath = join(dir, 'node_modules');
const targetPath = join(dir, 'npm', 'node_modules');
if (!existsSync(linkPath)) {
  symlinkSync(process.platform === 'win32' ? targetPath : 'npm/node_modules', linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}
