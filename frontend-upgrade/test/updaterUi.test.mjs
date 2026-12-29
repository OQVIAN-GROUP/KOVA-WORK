import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DISMISSED_UPDATE_STORAGE_KEY,
  describeUpdateResult,
  formatUpdateVersion,
  parseUpdateCheckResult,
  readDismissedUpdateVersion,
  shouldShowUpdateBanner,
  updateDismissKey,
  writeDismissedUpdateVersion,
} from '../src/updaterUi.ts';

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    storage: {
      getItem(key) { return map.has(key) ? map.get(key) : null; },
      setItem(key, value) { map.set(key, String(value)); },
      removeItem(key) { map.delete(key); },
    },
  };
}

test('parseUpdateCheckResult normalizes the camelCase updater payload', () => {
  const parsed = parseUpdateCheckResult({
    configured: true,
    updateAvailable: true,
    currentVersion: ' 0.9.6 ',
    latestVersion: '0.9.7',
    notes: '  Fixes\n- smoother streaming ',
    pubDate: '2026-12-28T00:00:00Z',
  });
  assert.deepEqual(parsed, {
    configured: true,
    updateAvailable: true,
    currentVersion: '0.9.6',
    latestVersion: '0.9.7',
    notes: 'Fixes\n- smoother streaming',
    pubDate: '2026-12-28T00:00:00Z',
  });

  assert.equal(parseUpdateCheckResult(null), null);
  assert.equal(parseUpdateCheckResult('nope'), null);
  assert.equal(parseUpdateCheckResult([]), null);

  const unconfigured = parseUpdateCheckResult({
    configured: false,
    updateAvailable: true,
    currentVersion: '0.9.6',
    latestVersion: '',
    notes: 42,
  });
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.updateAvailable, false);
  assert.equal(unconfigured.latestVersion, null);
  assert.equal(unconfigured.notes, null);
  assert.equal(unconfigured.pubDate, null);
});

test('formatUpdateVersion adds a single v prefix', () => {
  assert.equal(formatUpdateVersion('0.9.7'), 'v0.9.7');
  assert.equal(formatUpdateVersion('v0.9.7'), 'v0.9.7');
  assert.equal(formatUpdateVersion(' V1.2.0 '), 'V1.2.0');
  assert.equal(formatUpdateVersion(''), '');
  assert.equal(formatUpdateVersion(null), '');
});

test('describeUpdateResult surfaces not-configured, available, and up-to-date states', () => {
  const idle = describeUpdateResult(null);
  assert.equal(idle.tone, 'neutral');
  assert.equal(idle.title, 'Not checked yet');

  const unconfigured = describeUpdateResult({
    configured: false,
    updateAvailable: false,
    currentVersion: '0.9.6',
    latestVersion: null,
    notes: 'Auto-updater signing public key not configured yet.',
    pubDate: null,
  });
  assert.equal(unconfigured.tone, 'warning');
  assert.equal(unconfigured.title, 'Not configured yet');
  assert.match(unconfigured.description, /signing public key not configured/);

  const noNotes = describeUpdateResult({
    configured: false,
    updateAvailable: false,
    currentVersion: '0.9.6',
    latestVersion: null,
    notes: null,
    pubDate: null,
  });
  assert.equal(noNotes.title, 'Not configured yet');
  assert.match(noNotes.description, /signing public key/);

  const available = describeUpdateResult({
    configured: true,
    updateAvailable: true,
    currentVersion: '0.9.6',
    latestVersion: '0.9.7',
    notes: 'Fixes',
    pubDate: null,
  });
  assert.equal(available.tone, 'available');
  assert.equal(available.title, 'Update available: v0.9.7');
  assert.match(available.description, /v0\.9\.6/);

  const upToDate = describeUpdateResult({
    configured: true,
    updateAvailable: false,
    currentVersion: '0.9.6',
    latestVersion: null,
    notes: null,
    pubDate: null,
  });
  assert.equal(upToDate.tone, 'success');
  assert.equal(upToDate.title, "You're up to date");
  assert.match(upToDate.description, /v0\.9\.6 is the latest/);
});

test('shouldShowUpdateBanner respects availability, dismissal, and newer releases', () => {
  const update = {
    configured: true,
    updateAvailable: true,
    currentVersion: '0.9.6',
    latestVersion: '0.9.7',
    notes: null,
    pubDate: null,
  };
  assert.equal(shouldShowUpdateBanner(null, null), false);
  assert.equal(shouldShowUpdateBanner({ ...update, configured: false }, null), false);
  assert.equal(shouldShowUpdateBanner({ ...update, updateAvailable: false }, null), false);
  assert.equal(shouldShowUpdateBanner(update, null), true);
  assert.equal(updateDismissKey(update), '0.9.7');
  assert.equal(shouldShowUpdateBanner(update, '0.9.7'), false);
  assert.equal(shouldShowUpdateBanner(update, '0.9.6'), true);
  assert.equal(shouldShowUpdateBanner({ ...update, latestVersion: null }, 'update'), false);
  assert.equal(updateDismissKey({ ...update, latestVersion: null }), 'update');
});

test('dismissed update version persists safely through storage', () => {
  const { map, storage } = memoryStorage();
  assert.equal(readDismissedUpdateVersion(storage), null);
  writeDismissedUpdateVersion(' 0.9.7 ', storage);
  assert.equal(map.get(DISMISSED_UPDATE_STORAGE_KEY), '0.9.7');
  assert.equal(readDismissedUpdateVersion(storage), '0.9.7');
  writeDismissedUpdateVersion(null, storage);
  assert.equal(map.has(DISMISSED_UPDATE_STORAGE_KEY), false);
  assert.equal(readDismissedUpdateVersion(storage), null);

  const throwing = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
    removeItem() { throw new Error('blocked'); },
  };
  assert.equal(readDismissedUpdateVersion(throwing), null);
  assert.doesNotThrow(() => writeDismissedUpdateVersion('0.9.7', throwing));
  assert.doesNotThrow(() => writeDismissedUpdateVersion(null, throwing));
});

test('Settings wires Check for updates, the update banner, and install & restart', () => {
  const panel = readFileSync(new URL('../src/screens/settings/SettingsUpdatesPanel.tsx', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../src/screens/Settings.tsx', import.meta.url), 'utf8');
  const logic = readFileSync(new URL('../src/settingsLogic.ts', import.meta.url), 'utf8');
  const icons = readFileSync(new URL('../src/screens/work-icons.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/screens/settings-page.css', import.meta.url), 'utf8');

  assert.match(panel, /invoke<unknown>\('app_check_update'\)/);
  assert.match(panel, /invoke<boolean>\('app_install_update'\)/);
  assert.match(panel, /if \(!visible \|\| autoCheckedRef\.current\) return;/);
  assert.match(panel, /parseUpdateCheckResult\(raw\)/);
  assert.match(panel, /shouldShowUpdateBanner\(result, dismissedVersion\)/);
  assert.match(panel, /Check for updates/);
  assert.match(panel, /Install & restart/);
  assert.match(panel, /Dismiss/);
  assert.match(panel, /aria-label="Dismiss update banner"/);
  assert.match(panel, /Update installed\. Restart KOVA to finish\./);
  assert.match(panel, /export function UpdateBanner/);
  assert.match(panel, /export function UpdatesPanel/);

  assert.match(settings, /const updater = useAppUpdater\(\{ visible, fallbackVersion: meta\?\.appVersion \}\);/);
  assert.match(settings, /<UpdateBanner updater=\{updater\} \/>/);
  assert.match(settings, /activeSection === 'updates' && <UpdatesPanel updater=\{updater\} \/>/);
  assert.match(settings, /SETTINGS_GROUPS\.map/);

  assert.match(logic, /id: 'updates'/);
  assert.match(logic, /icon: 'download'/);
  assert.match(icons, /download: Download/);
  assert.match(css, /\.sp-banner--update\s*\{/);
  assert.match(css, /\.sp-update-notes\s*\{/);
});
