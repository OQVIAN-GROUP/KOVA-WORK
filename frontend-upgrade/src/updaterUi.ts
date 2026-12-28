import { safeGetItem, safeRemoveItem, safeSetItem, type SafeStorage } from './storage.ts';

/** Payload returned by the backend `app_check_update` command. */
export interface UpdateCheckResult {
  configured: boolean;
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  notes: string | null;
  pubDate: string | null;
}

export type UpdateStatusTone = 'neutral' | 'success' | 'available' | 'warning';

export interface UpdateStatusCopy {
  tone: UpdateStatusTone;
  title: string;
  description: string;
}

export const DISMISSED_UPDATE_STORAGE_KEY = 'kova-update-dismissed-version';
const MAX_VERSION_KEY_LENGTH = 128;

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Normalizes the updater IPC response and ignores malformed fields instead of
 * letting a bad payload crash the Settings screen.
 */
export function parseUpdateCheckResult(raw: unknown): UpdateCheckResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const configured = record.configured === true;
  return {
    configured,
    updateAvailable: configured && record.updateAvailable === true,
    currentVersion: optionalText(record.currentVersion) ?? '',
    latestVersion: optionalText(record.latestVersion),
    notes: optionalText(record.notes),
    pubDate: optionalText(record.pubDate),
  };
}

export function formatUpdateVersion(version: string | null | undefined): string {
  const trimmed = typeof version === 'string' ? version.trim() : '';
  if (!trimmed) return '';
  return trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed : `v${trimmed}`;
}

/** Stable key used to remember which release the user dismissed. */
export function updateDismissKey(result: UpdateCheckResult): string {
  const version = result.latestVersion?.trim();
  return version ? version.slice(0, MAX_VERSION_KEY_LENGTH) : 'update';
}

export function shouldShowUpdateBanner(
  result: UpdateCheckResult | null,
  dismissedVersion: string | null,
): boolean {
  if (!result || !result.configured || !result.updateAvailable) return false;
  return dismissedVersion !== updateDismissKey(result);
}

/**
 * Status copy for the Updates panel and banner. Unconfigured builds surface
 * "Not configured yet" instead of an error, per issue #370.
 */
export function describeUpdateResult(
  result: UpdateCheckResult | null,
  fallbackVersion?: string | null,
): UpdateStatusCopy {
  if (!result) {
    return {
      tone: 'neutral',
      title: 'Not checked yet',
      description: 'Check GitHub Releases for a newer version of KOVA.',
    };
  }
  const current = formatUpdateVersion(result.currentVersion || fallbackVersion);

  if (!result.configured) {
    return {
      tone: 'warning',
      title: 'Not configured yet',
      description: result.notes
        ?? 'Auto-updater signing public key is not configured for this build yet.',
    };
  }

  if (result.updateAvailable) {
    const latest = formatUpdateVersion(result.latestVersion);
    return {
      tone: 'available',
      title: latest ? `Update available: ${latest}` : 'Update available',
      description: current
        ? `You're on ${current}. Install the update to finish upgrading.`
        : 'A newer version is available to install.',
    };
  }

  return {
    tone: 'success',
    title: "You're up to date",
    description: current
      ? `${current} is the latest available version.`
      : 'No newer version is available.',
  };
}

export function readDismissedUpdateVersion(storage?: SafeStorage | null): string | null {
  const stored = safeGetItem(DISMISSED_UPDATE_STORAGE_KEY, storage);
  if (!stored) return null;
  const trimmed = stored.trim();
  return trimmed ? trimmed.slice(0, MAX_VERSION_KEY_LENGTH) : null;
}

export function writeDismissedUpdateVersion(
  version: string | null,
  storage?: SafeStorage | null,
): void {
  const trimmed = typeof version === 'string' ? version.trim().slice(0, MAX_VERSION_KEY_LENGTH) : '';
  if (!trimmed) {
    safeRemoveItem(DISMISSED_UPDATE_STORAGE_KEY, storage);
    return;
  }
  safeSetItem(DISMISSED_UPDATE_STORAGE_KEY, trimmed, storage);
}
