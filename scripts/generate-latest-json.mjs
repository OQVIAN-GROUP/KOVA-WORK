#!/usr/bin/env node
/**
 * Generates Tauri v2 updater manifest `latest.json` from `.sig` files in `<dist_dir>`.
 * Zero dependencies. Skips cleanly (exit 0) when no `.sig` files are present (unsigned build).
 *
 * Usage:
 *   node scripts/generate-latest-json.mjs <tag> <owner/repo> <dist_dir>
 *   node scripts/generate-latest-json.mjs --self-test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

function platformForSig(filename) {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.appimage.sig')) return 'linux-x86_64';
  if (lower.endsWith('setup.exe.sig') || lower.endsWith('.nsis.zip.sig')) return 'windows-x86_64';
  if (lower.endsWith('.app.tar.gz.sig')) {
    return lower.includes('aarch64') || lower.includes('arm64') ? 'darwin-aarch64' : 'darwin-x86_64';
  }
  return null;
}

export function buildLatestJson(tag, repo, distDir, notes = '') {
  const version = tag.replace(/^v/, '');
  const sigFiles = walk(distDir).filter(f => f.endsWith('.sig'));
  if (sigFiles.length === 0) return null;

  const platforms = {};
  for (const sigPath of sigFiles) {
    const sigName = path.basename(sigPath);
    const platform = platformForSig(sigName);
    if (!platform) continue;
    const assetName = sigName.slice(0, -4).replace(/ /g, '.');
    const signature = fs.readFileSync(sigPath, 'utf8').trim();
    if (!signature) continue;
    platforms[platform] = {
      signature,
      url: `https://github.com/${repo}/releases/download/${tag}/${assetName}`,
    };
  }
  if (Object.keys(platforms).length === 0) return null;

  return {
    version,
    notes: notes || `KOVA AGENT ${tag}`,
    pub_date: new Date().toISOString(),
    platforms,
  };
}

function runSelfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kova-latest-json-'));
  try {
    fs.writeFileSync(path.join(tmp, 'KOVA AGENT_0.9.7_amd64.AppImage.sig'), 'sig-linux\n');
    fs.writeFileSync(path.join(tmp, 'KOVA AGENT_0.9.7_x64-setup.exe.sig'), 'sig-win\n');
    const manifest = buildLatestJson('v0.9.7', 'OQVIAN-GROUP/KOVA-WORK', tmp, 'Test notes');
    assert.ok(manifest, 'expected manifest');
    assert.equal(manifest.version, '0.9.7');
    assert.equal(manifest.notes, 'Test notes');
    assert.equal(manifest.platforms['linux-x86_64'].signature, 'sig-linux');
    assert.equal(
      manifest.platforms['linux-x86_64'].url,
      'https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/download/v0.9.7/KOVA.AGENT_0.9.7_amd64.AppImage',
    );
    assert.equal(manifest.platforms['windows-x86_64'].signature, 'sig-win');
    assert.equal(
      manifest.platforms['windows-x86_64'].url,
      'https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/download/v0.9.7/KOVA.AGENT_0.9.7_x64-setup.exe',
    );
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'kova-latest-empty-'));
    try {
      assert.equal(buildLatestJson('v0.9.7', 'OQVIAN-GROUP/KOVA-WORK', empty), null);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
    console.log('generate-latest-json self-test passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args[0] === '--self-test') {
  runSelfTest();
} else if (args.length >= 3) {
  const [tag, repo, distDir] = args;
  const manifest = buildLatestJson(tag, repo, distDir);
  if (!manifest) {
    console.log('No updater .sig files found — skipping latest.json generation (unsigned release).');
    process.exit(0);
  }
  const outPath = path.join(distDir, 'latest.json');
  fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`Generated ${outPath} for platforms: ${Object.keys(manifest.platforms).join(', ')}`);
} else {
  console.error('Usage: node scripts/generate-latest-json.mjs <tag> <owner/repo> <dist_dir> | --self-test');
  process.exit(1);
}
