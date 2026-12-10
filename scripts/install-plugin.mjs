#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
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

  for (const file of ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md', 'README.zh-CN.md', 'LICENSE']) {
    const src = join(ROOT, file);
    const dest = join(destDir, file);
    if (existsSync(src) && !pathsEqual(src, dest)) {
      cpSync(src, dest, { force: true });
    }
  }

  const srcLogo = join(ROOT, 'assets', 'logo.svg');
  const destLogo = join(destDir, 'assets', 'logo.svg');
  if (!pathsEqual(srcLogo, destLogo)) {
    cpSync(srcLogo, destLogo, { force: true });
  }

  for (const dir of ['src', 'skills']) {
    const srcSub = join(ROOT, dir);
    const destSub = join(destDir, dir);
    if (pathsEqual(srcSub, destSub)) {
      continue;
    }
    if (cleanSubdirs) {
      rmSync(destSub, { recursive: true, force: true });
    }
    cpSync(srcSub, destSub, { recursive: true, force: true });
    if (dir === 'src') {
      ensureExecutable(join(destDir, 'src', 'mcp-bridge.mjs'));
      ensureExecutable(join(destDir, 'src', 'hook-runner.mjs'));
    }
  }
}

function installPlugin() {
  // Resolve symlinks and compare real paths so symlinked plugin dirs NEVER rmSync the source repo itself
  if (pathsEqual(ROOT, PLUGIN_DIR)) {
    console.log(`[install] ${PLUGIN_DIR} already resolves to source repo ${ROOT} (v${PKG_VERSION}); skipped copy`);
    process.exit(0);
  }

  let pluginDirStat = null;
  try {
    pluginDirStat = lstatSync(PLUGIN_DIR);
  } catch {
    pluginDirStat = null;
  }
  if (pluginDirStat?.isSymbolicLink()) {
    let linkTarget = '';
    try {
      linkTarget = readlinkSync(PLUGIN_DIR);
    } catch {
      linkTarget = '';
    }
    const targetHint = linkTarget ? ` -> ${linkTarget}` : '';
    console.error(
      `[install] Refusing to overwrite symlinked plugin dir ${PLUGIN_DIR}${targetHint} from ${ROOT}. `
      + 'Remove the symlink first if you want to install a standalone copy.',
    );
    process.exit(1);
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
