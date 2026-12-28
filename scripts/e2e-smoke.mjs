#!/usr/bin/env node
/**
 * Zero-dependency launch-readiness smoke check for KOVA WORK.
 * Checks installed CLIs on PATH, local model endpoints, and boolean presence
 * of common provider API keys (never prints secret values).
 */
import { execFileSync } from 'node:child_process';

const CLIS = ['codex', 'claude', 'gemini', 'opencode', 'git', 'rg', 'bwrap', 'sandbox-exec'];
const LOCAL_ENDPOINTS = [
  { name: 'Ollama', url: 'http://127.0.0.1:11434/api/tags' },
  { name: 'LM Studio', url: 'http://127.0.0.1:1234/v1/models' },
];
const ENV_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'];

function hasCli(bin) {
  try {
    // `which` does not exist on Windows; `where.exe` is the built-in lookup.
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function probeUrl(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return `OK (${res.status})`;
  } catch {
    return 'OFFLINE';
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  console.log('=== KOVA WORK Launch-Readiness Smoke Check ===');
  console.log('\nCLIs on PATH:');
  for (const bin of CLIS) {
    console.log(`  ${hasCli(bin) ? '[OK]' : '[--]'} ${bin}`);
  }
  console.log('\nLocal Model Endpoints:');
  for (const ep of LOCAL_ENDPOINTS) {
    console.log(`  ${ep.name}: ${await probeUrl(ep.url)} (${ep.url})`);
  }
  console.log('\nProvider Env Keys (presence only):');
  for (const key of ENV_KEYS) {
    const set = Boolean(process.env[key] && process.env[key].trim());
    console.log(`  ${set ? '[SET]' : '[--]'} ${key}`);
  }
  console.log('\nDone.');
}

main();
