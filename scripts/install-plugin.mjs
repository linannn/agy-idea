#!/usr/bin/env node
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathsEqual } from '../src/discovery.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(dirname(__dirname));
const PLUGIN_DIR = resolve(join(homedir(), '.gemini', 'config', 'plugins', 'agy-idea'));
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version || '0.1.0';

function ensureExecutable(filePath) {
  if (existsSync(filePath) && process.platform !== 'win32') {
    chmodSync(filePath, 0o755);
  }
}

// Resolve symlinks and compare real paths so symlinked plugin dirs NEVER rmSync the source repo itself
const sameTarget =
  pathsEqual(ROOT, PLUGIN_DIR)
  || pathsEqual(join(ROOT, 'src'), join(PLUGIN_DIR, 'src'))
  || pathsEqual(join(ROOT, 'skills'), join(PLUGIN_DIR, 'skills'));
if (sameTarget) {
  console.log(`[install] ${PLUGIN_DIR} already resolves to source repo ${ROOT} (v${PKG_VERSION}); skipped copy`);
  process.exit(0);
}

mkdirSync(join(PLUGIN_DIR, 'assets'), { recursive: true });
rmSync(join(PLUGIN_DIR, 'src'), { recursive: true, force: true });
rmSync(join(PLUGIN_DIR, 'skills'), { recursive: true, force: true });

for (const file of ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md', 'README.zh-CN.md', 'LICENSE']) {
  const src = join(ROOT, file);
  if (existsSync(src)) {
    cpSync(src, join(PLUGIN_DIR, file), { force: true });
  }
}

cpSync(join(ROOT, 'assets', 'logo.svg'), join(PLUGIN_DIR, 'assets', 'logo.svg'), { force: true });
cpSync(join(ROOT, 'src'), join(PLUGIN_DIR, 'src'), { recursive: true, force: true });
cpSync(join(ROOT, 'skills'), join(PLUGIN_DIR, 'skills'), { recursive: true, force: true });

ensureExecutable(join(PLUGIN_DIR, 'src', 'mcp-bridge.mjs'));
ensureExecutable(join(PLUGIN_DIR, 'src', 'hook-runner.mjs'));

console.log(`[install] installed agy-idea v${PKG_VERSION} to ${PLUGIN_DIR}`);
