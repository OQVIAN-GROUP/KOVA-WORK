import { findMatchingFolder } from './folderPaths.ts';
import { safeGetItem, safeRemoveItem, safeSetItem, type SafeStorage } from './storage.ts';

export const WORKSPACE_PROJECTS_CHANGED_EVENT = 'kova:workspace-projects-changed';
const KEY = 'kova-workspace-projects-v1';
const LEGACY_LAST_FOLDER_KEY = 'kova-last-folder';
const MIGRATION_KEY = 'kova-workspace-projects-migrated-v1';
type Projects = { paths: string[]; selected: string };
type ProjectMap = Record<string, Projects>;

function readProjects(storage?: SafeStorage | null): ProjectMap | null {
  const raw = safeGetItem(KEY, storage);
  if (raw === null) return null;
  const result: ProjectMap = Object.create(null);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    for (const [id, value] of Object.entries(parsed)) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !value || typeof value !== 'object') continue;
      const entry = value as Partial<Projects>;
      const paths = Array.isArray(entry.paths) ? entry.paths.filter((path): path is string => typeof path === 'string' && Boolean(path.trim())) : [];
      result[id] = { paths, selected: typeof entry.selected === 'string' ? findMatchingFolder(paths, entry.selected) ?? '' : '' };
    }
  } catch { /* Ignore malformed stored data. */ }
  return result;
}

function writeProjects(projects: ProjectMap, storage?: SafeStorage | null) {
  const wrote = safeSetItem(KEY, JSON.stringify(projects), storage);
  if (wrote && typeof window !== 'undefined') {
    window.dispatchEvent(new Event(WORKSPACE_PROJECTS_CHANGED_EVENT));
  }
  return wrote;
}

export function loadWorkspaceProjects(workspaceId: string, storage?: SafeStorage | null): string[] {
  return readProjects(storage)?.[workspaceId]?.paths ?? [];
}

export function loadWorkspaceProject(workspaceId: string, storage?: SafeStorage | null): string {
  return readProjects(storage)?.[workspaceId]?.selected ?? '';
}

export function addWorkspaceProject(workspaceId: string, path: string, storage?: SafeStorage | null) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId) || !path.trim()) return;
  const projects = readProjects(storage) ?? Object.create(null) as ProjectMap;
  const entry = projects[workspaceId] ?? { paths: [], selected: '' };
  const selected = findMatchingFolder(entry.paths, path) ?? path.trim();
  projects[workspaceId] = { paths: entry.paths.includes(selected) ? entry.paths : [...entry.paths, selected], selected };
  writeProjects(projects, storage);
}

export function migrateLegacyWorkspaceProject(workspaceId: string, trustedPaths: readonly string[], storage?: SafeStorage | null): string[] {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId) || trustedPaths.length === 0) return loadWorkspaceProjects(workspaceId, storage);
  if (safeGetItem(MIGRATION_KEY, storage) === '1') return loadWorkspaceProjects(workspaceId, storage);
  const projects = readProjects(storage);
  if (projects?.[workspaceId]) {
    safeSetItem(MIGRATION_KEY, '1', storage);
    safeRemoveItem(LEGACY_LAST_FOLDER_KEY, storage);
    return loadWorkspaceProjects(workspaceId, storage);
  }

  const legacy = safeGetItem(LEGACY_LAST_FOLDER_KEY, storage)?.trim() ?? '';
  const canonical = findMatchingFolder(trustedPaths, legacy);
  if (!canonical) return loadWorkspaceProjects(workspaceId, storage);

  const next = projects ?? Object.create(null) as ProjectMap;
  next[workspaceId] = { paths: [canonical], selected: canonical };
  if (writeProjects(next, storage)) {
    safeSetItem(MIGRATION_KEY, '1', storage);
    safeRemoveItem(LEGACY_LAST_FOLDER_KEY, storage);
  }
  return [canonical];
}

export function selectWorkspaceProject(workspaceId: string, path: string, storage?: SafeStorage | null): boolean {
  const projects = readProjects(storage);
  const entry = projects?.[workspaceId];
  const selected = entry && findMatchingFolder(entry.paths, path);
  if (!projects || !entry || !selected) return false;
  projects[workspaceId] = { ...entry, selected };
  writeProjects(projects, storage);
  return true;
}
