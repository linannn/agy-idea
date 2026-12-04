#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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

function copyPluginBundle(destDir, { cleanSubdirs = false } = {}) {
  mkdirSync(join(destDir, 'assets'), { recursive: true });
  if (cleanSubdirs) {
    rmSync(join(destDir, 'src'), { recursive: true, force: true });
    rmSync(join(destDir, 'skills'), { recursive: true, force: true });
  }

  for (const file of ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md', 'README.zh-CN.md', 'LICENSE']) {
    const src = join(ROOT, file);
    if (existsSync(src)) {
      cpSync(src, join(destDir, file), { force: true });
    }
  }

  cpSync(join(ROOT, 'assets', 'logo.svg'), join(destDir, 'assets', 'logo.svg'), { force: true });
  cpSync(join(ROOT, 'src'), join(destDir, 'src'), { recursive: true, force: true });
  cpSync(join(ROOT, 'skills'), join(destDir, 'skills'), { recursive: true, force: true });

  ensureExecutable(join(destDir, 'src', 'mcp-bridge.mjs'));
  ensureExecutable(join(destDir, 'src', 'hook-runner.mjs'));
}

function installPlugin() {
  // Resolve symlinks and compare real paths so symlinked plugin dirs NEVER rmSync the source repo itself
  const sameTarget =
    pathsEqual(ROOT, PLUGIN_DIR)
    || pathsEqual(join(ROOT, 'src'), join(PLUGIN_DIR, 'src'))
    || pathsEqual(join(ROOT, 'skills'), join(PLUGIN_DIR, 'skills'));
  if (sameTarget) {
    console.log(`[install] ${PLUGIN_DIR} already resolves to source repo ${ROOT} (v${PKG_VERSION}); skipped copy`);
    process.exit(0);
  }

  copyPluginBundle(PLUGIN_DIR, { cleanSubdirs: true });
  console.log(`[install] installed agy-idea v${PKG_VERSION} to ${PLUGIN_DIR}`);
}

function validatePlugin() {
  const stageDir = mkdtempSync(join(tmpdir(), 'agy-idea-validate-'));
  let exitCode = 0;
  try {
    copyPluginBundle(stageDir);
    const res = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'agy', 'plugin', 'validate', '--strict', '.'], { cwd: stageDir, stdio: 'inherit' })
      : spawnSync('agy', ['plugin', 'validate', '--strict', '.'], { cwd: stageDir, stdio: 'inherit' });
    if (res.error) throw res.error;
    exitCode = res.status ?? 1;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
  if (exitCode !== 0) process.exit(exitCode);
}

if (process.argv.includes('--validate')) {
  validatePlugin();
} else {
  installPlugin();
}
