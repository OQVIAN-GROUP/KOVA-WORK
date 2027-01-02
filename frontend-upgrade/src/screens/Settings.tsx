import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { EmptyState, LoadingSkeleton } from '../UiStates';
import { Icon, IconTile } from './work-icons';
import MagicBento from '../components/MagicBento';
import PerformanceSettings from '../PerformanceSettings';
import WorkspaceBundle from './WorkspaceBundle';
import { ModelRouterPanel } from './settings/SettingsModelsPanels';
import { TrustedReposPanel, CliRuntimePanel, SchedulesPanel } from './settings/SettingsHarnessPanels';
import { SettingsHooksEditor } from './HarnessTools';
import { EngineSessionsMemoryPanel } from './settings/SettingsEnginePanel';
import { LocalServersPanel, IntegrationsPanel, ExtensionsSettingsPanel } from './settings/SettingsServicesPanels';
import { SettingsGatewayPanel } from './settings/SettingsGatewayPanel';
import { SecretVaultPanel, ContextCachePanel } from './settings/SettingsStoragePanels';
import { UpdateBanner, UpdatesPanel, useAppUpdater } from './settings/SettingsUpdatesPanel';
import { previewWorkspaceInvoke } from '../previewWorkspaces';
import { parseWorkspaceSnapshot, type WorkspaceRecord } from '../workspace';
import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  defaultReading, readReadingPreferences, saveReadingPreferences,
  applyReducedMotion,
  applyTheme,
  cloneSettings,
  diffSettingsPatch,
  filterSettingsSections,
  formatBytes,
  formatEnvLines,
  formatFallbackProvidersInput,
  formatSettingsHash,
  formatUpdatedTimestamp,
  normalizeAppSettings,
  parseEnvLines,
  parseFallbackProvidersInput,
  parseSettingsMeta,
  parseSettingsSectionFromHash,
  persistBrowserPreferences,
  readBrowserSettings,
  resetSettingsSection,
  validateAppSettings,
  type AppSettings,
  type CustomProviderConfig,
  type CustomProviderProtocol,
  type NotificationSeverity,
  type PermissionModeSetting,
  type ReasoningEffort,
  type ResettableSectionId,
  type SearchProvider,
  type SettingsMeta,
  type SettingsSectionId,
  type ThemeMode,
} from '../settingsLogic';
import {
  CAPABILITY_CATALOG,
  defaultCapabilities,
  loadCapabilities,
  saveCapabilities,
  type CapabilitiesState,
  type CapabilityGroup,
} from '../capabilities';
import {
  TOAST_CATEGORY_META,
  emitToast,
  loadToastPrefs,
  saveToastPrefs,
  type ToastPrefs,
} from '../toastLogic';
import {
  DEFAULT_SYSTEM_PROMPT,
  MAX_PROMPT_PART_CHARS,
  isAllowedPromptFile,
  loadSystemPromptConfig,
  saveSystemPromptConfig,
  type SystemPromptConfig,
} from '../systemPrompt';
import './settings-page.css';

export interface SettingsProps {
  visible: boolean;
  activeWorkspaceId: string | null;
  botEnabled: boolean;
  sidebarHidden: boolean;
  onBotEnabledChange: (enabled: boolean) => void;
  onSidebarHiddenChange: (hidden: boolean) => void;
  onRunSetupWizard?: () => void;
  onNavigate: (page: string) => void;
  onBack?: () => void;
}

interface IntentPolicy {
  sandboxEnabled: boolean;
  allowNetwork: boolean;
  maxFileWrites: number | null;
  deniedPaths: string[];
  deniedCommandPatterns: string[];
}

const DEFAULT_INTENT_POLICY: IntentPolicy = {
  sandboxEnabled: false,
  allowNetwork: true,
  maxFileWrites: null,
  deniedPaths: ['.env', '.env.*', '.git/config', '.git/hooks/', '.ssh/', 'id_rsa', 'id_ed25519', '*.pem', '*.key'],
  deniedCommandPatterns: ['git push --force', 'git push -f', 'git reset --hard', 'rm -rf /', 'rm -rf ~', 'chmod 777', 'sudo '],
};

function CapabilitiesSheet({
  onBotEnabledChange,
}: {
  onBotEnabledChange: (enabled: boolean) => void;
}) {
  const [caps, setCaps] = useState<CapabilitiesState>(() => loadCapabilities());
  const [toastPrefs, setToastPrefs] = useState<ToastPrefs>(() => loadToastPrefs());
  const [promptCfg, setPromptCfg] = useState<SystemPromptConfig>(() => loadSystemPromptConfig());
  const [promptErr, setPromptErr] = useState('');
  const mdInputRef = useRef<HTMLInputElement>(null);
  const policyAvailable = isTauri();
  const [policy, setPolicy] = useState<IntentPolicy>(DEFAULT_INTENT_POLICY);
  const [policyNotice, setPolicyNotice] = useState('');
  const [policyError, setPolicyError] = useState('');

  useEffect(() => {
    if (!policyAvailable) return;
    let cancelled = false;
    invoke<IntentPolicy>('governor_policy_get')
      .then((p) => { if (!cancelled) setPolicy({ ...DEFAULT_INTENT_POLICY, ...p }); })
      .catch((e) => { if (!cancelled) setPolicyError(String(e)); });
    return () => { cancelled = true; };
  }, [policyAvailable]);

  async function savePolicy(next: IntentPolicy) {
    setPolicy(next);
    setPolicyError('');
    setPolicyNotice('');
    try {
      const saved = await invoke<IntentPolicy>('governor_policy_set', { policy: next });
      setPolicy({ ...DEFAULT_INTENT_POLICY, ...saved });
      setPolicyNotice('Saved');
    } catch (e) {
      setPolicyError(String(e));
    }
  }

  const groups: CapabilityGroup[] = ['Workbench', 'Agent & Tools', 'Interface'];

  function updatePromptCfg(next: SystemPromptConfig) {
    setPromptCfg(next);
    saveSystemPromptConfig(next);
  }

  function handleLoadMdFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!isAllowedPromptFile(file.name)) {
      setPromptErr('Choose a .md, .markdown, or .txt file.');
      return;
    }
    const MAX_MD_FILE_BYTES = 256 * 1024;
    if (file.size > MAX_MD_FILE_BYTES) {
      setPromptErr('Prompt file must be 256 KB or smaller.');
      return;
    }
    setPromptErr('');
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result.slice(0, MAX_PROMPT_PART_CHARS) : '';
      updatePromptCfg({
        ...promptCfg,
        mdEnabled: true,
        mdFilename: file.name,
        mdPrompt: text,
      });
    };
    reader.onerror = () => setPromptErr('Could not read the selected file.');
    reader.readAsText(file);
  }

  function update(next: CapabilitiesState) {
    setCaps(next);
    saveCapabilities(next);
  }

  function updateToast(next: ToastPrefs) {
    setToastPrefs(next);
    saveToastPrefs(next);
  }

  return (
    <div className="sp-stack">
      <section className="sp-sheet" aria-label="Tool access mode">
        <div className="sp-sheet-head">
          <div>
            <h2>Tool access</h2>
            <p>Every turn mounts all enabled built-in, skill, browser, web, and MCP tools.</p>
          </div>
          <button
            type="button"
            className="sp-btn"
            onClick={() => {
              const reset = defaultCapabilities();
              update(reset);
              onBotEnabledChange(reset.floatingAssistant);
            }}
          >
            Reset defaults
          </button>
        </div>
        <ul className="sp-rows">
          <li className="sp-row">
            <div className="sp-row-label">
              <span className="sp-row-title">Loading policy</span>
              <p className="sp-row-desc">Toggle individual capabilities below to enable or disable specific tool groups</p>
            </div>
            <div className="sp-row-control">
              <span className="sp-provenance">Always full</span>
            </div>
          </li>
        </ul>
      </section>

      {groups.map((groupName) => (
        <section key={groupName} className="sp-sheet" aria-label={`${groupName} capabilities`}>
          <div className="sp-sheet-head">
            <div>
              <h2>{groupName}</h2>
              <p>Enable or disable individual {groupName.toLowerCase()} features immediately</p>
            </div>
          </div>
          <ul className="sp-rows">
            {CAPABILITY_CATALOG.filter((item) => item.group === groupName).map((item) => (
              <li key={item.id} className="sp-row">
                <div className="sp-row-label">
                  <label className="sp-row-title" htmlFor={`sp-cap-${item.id}`}>{item.label}</label>
                  <p className="sp-row-desc">{item.description}</p>
                </div>
                <div className="sp-row-control">
                  <SwitchControl
                    id={`sp-cap-${item.id}`}
                    checked={Boolean(caps[item.id])}
                    label={item.label}
                    onChange={(enabled) => {
                      const next = { ...caps, [item.id]: enabled };
                      update(next);
                      if (item.id === 'floatingAssistant') onBotEnabledChange(enabled);
                    }}
                  />
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <section className="sp-sheet" aria-label="Safety and intent contract">
        <div className="sp-sheet-head">
          <div>
            <h2>Safety &amp; intent contract</h2>
            <p>Runtime guardrails enforced on every tool call, even in Bypass mode.</p>
          </div>
          <button
            type="button"
            className="sp-btn"
            disabled={!policyAvailable}
            onClick={() => void savePolicy(DEFAULT_INTENT_POLICY)}
          >
            Reset defaults
          </button>
        </div>
        <ul className="sp-rows">
          <li className="sp-row">
            <div className="sp-row-label">
              <label className="sp-row-title" htmlFor="sp-policy-sandbox">Linux bwrap sandbox</label>
              <p className="sp-row-desc">Isolate run_command with bubblewrap (read-only root, writable repo only; Linux only, falls back if bwrap is absent).</p>
            </div>
            <div className="sp-row-control">
              <SwitchControl
                id="sp-policy-sandbox"
                checked={policy.sandboxEnabled}
                label="Linux bwrap sandbox"
                onChange={(v) => { if (policyAvailable) void savePolicy({ ...policy, sandboxEnabled: v }); }}
              />
            </div>
          </li>
          <li className="sp-row">
            <div className="sp-row-label">
              <label className="sp-row-title" htmlFor="sp-policy-network">Allow network tools</label>
              <p className="sp-row-desc">Permit web_search, web_fetch, and browser tools during runs.</p>
            </div>
            <div className="sp-row-control">
              <SwitchControl
                id="sp-policy-network"
                checked={policy.allowNetwork}
                label="Allow network tools"
                onChange={(v) => { if (policyAvailable) void savePolicy({ ...policy, allowNetwork: v }); }}
              />
            </div>
          </li>
          <li className="sp-row">
            <div className="sp-row-label">
              <label className="sp-row-title" htmlFor="sp-policy-writes">File write approval limit</label>
              <p className="sp-row-desc">Force manual approval after N file mutations in a single run (leave blank for unlimited).</p>
            </div>
            <div className="sp-row-control">
              <input
                id="sp-policy-writes"
                type="number"
                min={1}
                placeholder="Unlimited"
                disabled={!policyAvailable}
                defaultValue={policy.maxFileWrites ?? ''}
                key={policy.maxFileWrites ?? 'none'}
                style={{ width: 96 }}
                onBlur={(e) => {
                  const raw = e.target.value.trim();
                  const n = raw === '' ? null : Math.max(1, Math.floor(Number(raw)));
                  if (n !== null && !Number.isFinite(n)) return;
                  if (n !== policy.maxFileWrites) void savePolicy({ ...policy, maxFileWrites: n });
                }}
              />
            </div>
          </li>
          <li className="sp-row">
            <div className="sp-row-label">
              <label className="sp-row-title" htmlFor="sp-policy-paths">Protected paths</label>
              <p className="sp-row-desc">Comma-separated globs or prefixes denied for file mutations (max 64).</p>
            </div>
            <div className="sp-row-control">
              <input
                id="sp-policy-paths"
                type="text"
                disabled={!policyAvailable}
                defaultValue={policy.deniedPaths.join(', ')}
                key={`paths-${policy.deniedPaths.join('|')}`}
                style={{ width: 260 }}
                onBlur={(e) => {
                  const next = Array.from(new Set(e.target.value.split(',').map((x) => x.trim()).filter(Boolean))).slice(0, 64);
                  if (next.join('|') !== policy.deniedPaths.join('|')) void savePolicy({ ...policy, deniedPaths: next });
                }}
              />
            </div>
          </li>
          <li className="sp-row">
            <div className="sp-row-label">
              <label className="sp-row-title" htmlFor="sp-policy-cmds">Blocked command patterns</label>
              <p className="sp-row-desc">Comma-separated substrings blocked in run_command (max 64).</p>
            </div>
            <div className="sp-row-control">
              <input
                id="sp-policy-cmds"
                type="text"
                disabled={!policyAvailable}
                defaultValue={policy.deniedCommandPatterns.join(', ')}
                key={`cmds-${policy.deniedCommandPatterns.join('|')}`}
                style={{ width: 260 }}
                onBlur={(e) => {
                  const next = Array.from(new Set(e.target.value.split(',').map((x) => x.trim()).filter(Boolean))).slice(0, 64);
                  if (next.join('|') !== policy.deniedCommandPatterns.join('|')) void savePolicy({ ...policy, deniedCommandPatterns: next });
                }}
              />
            </div>
          </li>
        </ul>
        {!policyAvailable && <p className="sp-row-desc" style={{ padding: '0 16px 12px' }}>Open the desktop app to edit runtime policy.</p>}
        {policyNotice && <p className="sp-row-desc" role="status" style={{ padding: '0 16px 12px' }}>{policyNotice}</p>}
        {policyError && <p className="sp-row-desc" role="alert" style={{ padding: '0 16px 12px' }}>{policyError}</p>}
      </section>

      <section className="sp-sheet" aria-label="Notifications and toasts">
        <div className="sp-sheet-head">
          <div>
            <h2>Notifications &amp; toasts</h2>
            <p>Choose which events show toast alerts in KOVA-WORK</p>
          </div>
          <button
            type="button"
            className="sp-btn"
            onClick={() => emitToast({
              category: 'product_updates',
              title: 'Kits, Capabilities & Toasts ready',
              body: 'Sample notification — adjust any category below.',
            })}
          >
            Preview toast
          </button>
        </div>
        <ul className="sp-rows">
          {TOAST_CATEGORY_META.map((cat) => (
            <li key={cat.id} className="sp-row">
              <div className="sp-row-label">
                <label className="sp-row-title" htmlFor={`sp-toast-${cat.id}`}>{cat.label}</label>
                <p className="sp-row-desc">{cat.description}</p>
              </div>
              <div className="sp-row-control">
                <SwitchControl
                  id={`sp-toast-${cat.id}`}
                  checked={toastPrefs[cat.id]}
                  label={cat.label}
                  onChange={(enabled) => updateToast({ ...toastPrefs, [cat.id]: enabled })}
                />
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="sp-sheet" aria-label="System prompt">
        <div className="sp-sheet-head">
          <div>
            <h2>System prompt</h2>
            <p>Customize base instructions sent on every engine run. Turn off to use KOVA&apos;s calm default.</p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="sp-btn"
              onClick={() => updatePromptCfg({ ...promptCfg, customPrompt: DEFAULT_SYSTEM_PROMPT })}
            >
              Reset default
            </button>
            <SwitchControl
              id="sp-custom-sys-enabled"
              checked={promptCfg.customEnabled}
              label="Use custom system prompt"
              onChange={(enabled) => updatePromptCfg({ ...promptCfg, customEnabled: enabled })}
            />
          </div>
        </div>
        <div style={{ padding: '12px 16px', display: 'grid', gap: 8 }}>
          <textarea
            aria-label="Custom system prompt"
            value={promptCfg.customPrompt}
            maxLength={MAX_PROMPT_PART_CHARS}
            rows={5}
            spellCheck={false}
            onChange={(e) => updatePromptCfg({ ...promptCfg, customPrompt: e.target.value })}
            style={{
              width: '100%',
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px solid var(--sp-hairline, var(--line))',
              background: 'var(--sp-recessed-bg, var(--surface))',
              color: 'var(--sp-ink, var(--text))',
              fontFamily: 'var(--font-mono)',
              fontSize: 12,
              lineHeight: 1.5,
              resize: 'vertical',
            }}
          />
          <span style={{ fontSize: 11, color: 'var(--sp-ink-muted, var(--muted))' }}>
            {promptCfg.customEnabled ? 'Active override' : 'Disabled (using default)'} · {promptCfg.customPrompt.length} / {MAX_PROMPT_PART_CHARS} chars
          </span>
        </div>
      </section>

      <section className="sp-sheet" aria-label="Markdown file prompt">
        <div className="sp-sheet-head">
          <div>
            <h2>.md file prompt</h2>
            <p>Attach a Markdown instructions file (for example AGENTS.md, CLAUDE.md, or notes.md) appended to every run.</p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              ref={mdInputRef}
              type="file"
              accept=".md,.markdown,.txt"
              hidden
              onChange={handleLoadMdFile}
            />
            <button type="button" className="sp-btn" onClick={() => mdInputRef.current?.click()}>
              Load .md file…
            </button>
            {promptCfg.mdPrompt && (
              <button
                type="button"
                className="sp-btn"
                onClick={() => updatePromptCfg({ ...promptCfg, mdFilename: '', mdPrompt: '' })}
              >
                Clear
              </button>
            )}
            <SwitchControl
              id="sp-md-prompt-enabled"
              checked={promptCfg.mdEnabled}
              label="Include .md file prompt"
              onChange={(enabled) => updatePromptCfg({ ...promptCfg, mdEnabled: enabled })}
            />
          </div>
        </div>
        <div style={{ padding: '12px 16px', display: 'grid', gap: 8 }}>
          {promptErr && (
            <p role="alert" style={{ margin: 0, fontSize: 12, color: 'var(--danger)' }}>{promptErr}</p>
          )}
          <textarea
            aria-label="Markdown file prompt"
            placeholder="Load a .md file above or paste Markdown instructions here…"
            value={promptCfg.mdPrompt}
            maxLength={MAX_PROMPT_PART_CHARS}
            rows={6}
            spellCheck={false}
            onChange={(e) => updatePromptCfg({ ...promptCfg, mdPrompt: e.target.value })}
            style={{
              width: '100%',
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px solid var(--sp-hairline, var(--line))',
              background: 'var(--sp-recessed-bg, var(--surface))',
              color: 'var(--sp-ink, var(--text))',
              fontFamily: 'var(--font-mono)',
              fontSize: 12,
              lineHeight: 1.5,
              resize: 'vertical',
            }}
          />
          <span style={{ fontSize: 11, color: 'var(--sp-ink-muted, var(--muted))' }}>
            {promptCfg.mdFilename ? `${promptCfg.mdFilename} · ` : ''}{promptCfg.mdPrompt.length} / {MAX_PROMPT_PART_CHARS} chars
          </span>
        </div>
      </section>
    </div>
  );
}

interface AuditStatsSummary {
  totalEvents: number;
  earliestMs: number | null;
  latestMs: number | null;
  byCategory: Record<string, number>;
}

function parseAuditStatsSummary(raw: unknown): AuditStatsSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.totalEvents !== 'number' || !Number.isFinite(obj.totalEvents)) return null;
  const byCategory: Record<string, number> = {};
  if (obj.byCategory && typeof obj.byCategory === 'object' && !Array.isArray(obj.byCategory)) {
    for (const [key, val] of Object.entries(obj.byCategory as Record<string, unknown>)) {
      if (typeof val === 'number' && Number.isFinite(val)) byCategory[key] = val;
    }
  }
  return {
    totalEvents: obj.totalEvents,
    earliestMs: typeof obj.earliestMs === 'number' && Number.isFinite(obj.earliestMs) ? obj.earliestMs : null,
    latestMs: typeof obj.latestMs === 'number' && Number.isFinite(obj.latestMs) ? obj.latestMs : null,
    byCategory,
  };
}

function SwitchControl({
  id,
  checked,
  label,
  disabled,
  onChange,
}: {
  id: string;
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      className="sp-switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

function SegmentedControl<T extends string>({
  groupLabel,
  options,
  value,
  disabled,
  onChange,
}: {
  groupLabel: string;
  options: { value: T; label: string }[];
  value: T;
  disabled?: boolean;
  onChange: (next: T) => void;
}) {
  return (
    <div className="sp-segmented" role="group" aria-label={groupLabel}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          className="sp-seg-btn"
          aria-pressed={value === opt.value}
          disabled={disabled}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export default function Settings({
  visible,
  activeWorkspaceId,
  botEnabled,
  sidebarHidden,
  onBotEnabledChange,
  onSidebarHiddenChange,
  onRunSetupWizard,
  onNavigate,
  onBack,
}: SettingsProps) {
  const available = isTauri();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(
    () => parseSettingsSectionFromHash(window.location.hash) ?? 'general',
  );
  const [savedReading, setSavedReading] = useState(readReadingPreferences);
  const [reading, setReading] = useState(savedReading);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [notice, setNotice] = useState('');

  const [saved, setSaved] = useState<AppSettings>(() => readBrowserSettings());
  const [draft, setDraft] = useState<AppSettings>(() => readBrowserSettings());
  const [fallbackText, setFallbackText] = useState(() => formatFallbackProvidersInput(readBrowserSettings().fallbackProviders));
  const [envText, setEnvText] = useState(() => formatEnvLines(readBrowserSettings().env));
  const [envParseError, setEnvParseError] = useState('');
  const [newProvider, setNewProvider] = useState<{
    id: string;
    baseUrl: string;
    protocol: CustomProviderProtocol;
    vaultKeyRef: string;
    defaultModel: string;
  }>({ id: '', baseUrl: '', protocol: 'openai', vaultKeyRef: '', defaultModel: '' });
  const [customProviderError, setCustomProviderError] = useState('');

  const [meta, setMeta] = useState<SettingsMeta | null>(null);
  const [auditStats, setAuditStats] = useState<AuditStatsSummary | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
  const [workspaceError, setWorkspaceError] = useState('');
  const [confirmReset, setConfirmReset] = useState<ResettableSectionId | 'all' | null>(null);
  const updater = useAppUpdater({ visible, fallbackVersion: meta?.appVersion });

  useEffect(() => {
    setSaved(prev => ({ ...prev, showFloatingAgent: botEnabled }));
    setDraft(prev => ({ ...prev, showFloatingAgent: botEnabled }));
  }, [botEnabled]);
  const initialSidebarRef = useRef(sidebarHidden);
  const loadSeqRef = useRef(0);
  const metaSeqRef = useRef(0);
  const resetTriggerRefs = useRef<Partial<Record<ResettableSectionId | 'all', HTMLButtonElement | null>>>({});
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  const navBtnRefs = useRef<Partial<Record<SettingsSectionId, HTMLButtonElement | null>>>({});

  const syncNumericInputs = useCallback((next: AppSettings) => {
    setFallbackText(formatFallbackProvidersInput(next.fallbackProviders));
    setEnvText(formatEnvLines(next.env));
    setEnvParseError('');
  }, []);

  const refreshMeta = useCallback(() => {
    if (!available) return;
    const seq = ++metaSeqRef.current;
    invoke<unknown>('settings_meta')
      .then((raw) => {
        if (seq === metaSeqRef.current) setMeta(parseSettingsMeta(raw));
      })
      .catch(() => {});
  }, [available]);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError('');
    setWorkspaceError('');
    try {
      if (available) {
        const [rawSettings, rawMeta, rawWs, rawAudit] = await Promise.allSettled([
          invoke<unknown>('settings_get'),
          invoke<unknown>('settings_meta'),
          invoke<unknown>('workspace_list'),
          invoke<unknown>('audit_stats'),
        ]);
        if (seq !== loadSeqRef.current) return;

        if (rawSettings.status === 'fulfilled') {
          const normalized = normalizeAppSettings(rawSettings.value);
          setSaved(normalized);
          setDraft(cloneSettings(normalized));
          syncNumericInputs(normalized);
          applyTheme(normalized.theme);
          applyReducedMotion(normalized.reducedMotion);
          persistBrowserPreferences(normalized);
        } else {
          setLoadError(String(rawSettings.reason));
        }

        if (rawMeta.status === 'fulfilled') {
          setMeta(parseSettingsMeta(rawMeta.value));
        }

        if (rawAudit.status === 'fulfilled') {
          setAuditStats(parseAuditStatsSummary(rawAudit.value));
        }

        if (rawWs.status === 'fulfilled') {
          try {
            setWorkspaces(parseWorkspaceSnapshot(rawWs.value).snapshot.workspaces);
          } catch (reason) {
            setWorkspaceError(String(reason));
          }
        } else {
          setWorkspaceError(String(rawWs.reason));
        }
      } else {
        const local = readBrowserSettings();
        local.sidebarDefaultHidden = initialSidebarRef.current;
        setSaved(local);
        setDraft(cloneSettings(local));
        syncNumericInputs(local);
        applyTheme(local.theme);
        applyReducedMotion(local.reducedMotion);

        try {
          const snap = await previewWorkspaceInvoke('workspace_list');
          if (seq !== loadSeqRef.current) return;
          setWorkspaces(parseWorkspaceSnapshot(snap).snapshot.workspaces);
        } catch (reason) {
          if (seq !== loadSeqRef.current) return;
          setWorkspaceError(String(reason));
        }
        setMeta(null);
        setAuditStats(null);
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [available, syncNumericInputs]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!visible) return;
    const fromHash = parseSettingsSectionFromHash(window.location.hash);
    if (fromHash) setActiveSection(fromHash);
  }, [visible]);

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseSettingsSectionFromHash(window.location.hash);
      if (parsed) setActiveSection(parsed);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    const btn = navBtnRefs.current[activeSection];
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [activeSection]);

  useEffect(() => {
    if (!confirmReset) return;
    confirmCancelRef.current?.focus();
    const target = confirmReset;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setConfirmReset(null);
        resetTriggerRefs.current[target]?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [confirmReset]);

  function selectSection(section: SettingsSectionId) {
    setActiveSection(section);
    setSearchQuery('');
    setConfirmReset(null);
    setNotice('');
    setSaveError('');
    const nextHash = formatSettingsHash(section);
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash);
    }
  }

  function updateDraft(updater: (prev: AppSettings) => AppSettings) {
    setNotice('');
    setSaveError('');
    setDraft((prev) => updater(prev));
  }

  const errors = useMemo(() => validateAppSettings(draft), [draft]);
  const hasValidationError = Object.keys(errors).length > 0 || Boolean(envParseError);
  const { patch, count: configCount } = useMemo(() => diffSettingsPatch(saved, draft), [saved, draft]);
  const dirtyCount = configCount + Number(reading.size !== savedReading.size) + Number(reading.spacing !== savedReading.spacing) + Number(reading.density !== savedReading.density);
  const isDirty = dirtyCount > 0;

  const filteredSections = useMemo(() => filterSettingsSections(searchQuery), [searchQuery]);
  const activeMeta = SETTINGS_SECTIONS.find((s) => s.id === activeSection) ?? SETTINGS_SECTIONS[0];
  const activeGroupLabel = SETTINGS_GROUPS.find((g) => g.id === activeMeta.group)?.label ?? 'App';

  function applyLiveShellEffects(next: AppSettings) {
    applyTheme(next.theme);
    applyReducedMotion(next.reducedMotion);
    onBotEnabledChange(next.showFloatingAgent);
    onSidebarHiddenChange(next.sidebarDefaultHidden);
  }

  async function handleSave() {
    if (saving || !isDirty || hasValidationError || Boolean(loadError)) return;
    setSaving(true);
    setSaveError('');
    setNotice('');
    try {
      let persisted: AppSettings;
      if (!configCount) {
        persisted = saved;
      } else if (available) {
        const res = await invoke<unknown>('settings_update', { patch });
        persisted = normalizeAppSettings(res);
      } else {
        persisted = cloneSettings({
          ...draft,
          defaultRelaySender: draft.defaultRelaySender.trim(),
          defaultWorkspaceId: draft.defaultWorkspaceId?.trim() || null,
        });
      }
      saveReadingPreferences(reading);
      setSavedReading(reading);
      persistBrowserPreferences(persisted);
      applyLiveShellEffects(persisted);
      setSaved(persisted);
      setDraft(cloneSettings(persisted));
      syncNumericInputs(persisted);
      setNotice('Settings saved');
      refreshMeta();
    } catch (reason) {
      setSaveError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  function handleDiscard() {
    setReading(savedReading);
    setDraft(cloneSettings(saved));
    syncNumericInputs(saved);
    applyLiveShellEffects(saved);
    setSaveError('');
    setNotice('Unsaved changes discarded');
  }

  async function handleConfirmedReset(target: ResettableSectionId | 'all') {
    if (saving) return;
    setSaving(true);
    setSaveError('');
    setNotice('');
    try {
      let next: AppSettings;
      if (available) {
        const args = target === 'all' ? {} : { section: target };
        const res = await invoke<unknown>('settings_reset', args);
        next = normalizeAppSettings(res);
      } else {
        next = resetSettingsSection(saved, target);
      }
      if (target === 'appearance' || target === 'all') {
        saveReadingPreferences(defaultReading);
        setReading(defaultReading);
        setSavedReading(defaultReading);
      }
      persistBrowserPreferences(next);
      applyLiveShellEffects(next);
      setSaved(next);
      setDraft(cloneSettings(next));
      syncNumericInputs(next);
      setConfirmReset(null);
      setNotice(target === 'all' ? 'All settings restored to defaults' : 'Section restored to defaults');
      refreshMeta();
    } catch (reason) {
      setSaveError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  function renderConfirmStrip(target: ResettableSectionId | 'all', label: string) {
    if (confirmReset !== target) return null;
    return (
      <div className="sp-confirm" role="region" aria-label={`Confirm reset for ${label}`}>
        <span>Reset {label} back to default values? Unrelated keys in config.json stay untouched</span>
        <div className="sp-confirm-actions">
          <button
            ref={confirmCancelRef}
            type="button"
            className="sp-btn"
            disabled={saving}
            onClick={() => {
              setConfirmReset(null);
              resetTriggerRefs.current[target]?.focus();
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            className="sp-btn sp-btn--danger"
            disabled={saving}
            onClick={() => void handleConfirmedReset(target)}
          >
            {saving ? 'Resetting' : 'Confirm reset'}
          </button>
        </div>
      </div>
    );
  }

  function renderSectionHeader(resetTarget?: ResettableSectionId, resetLabel?: string) {
    if (!resetTarget || !resetLabel) return null;
    return (
      <div className="sp-sheet-head">
        <div>
          <h2 id={`sp-heading-${activeSection}`}>{resetLabel}</h2>
        </div>
        <button
          ref={(el) => {
            resetTriggerRefs.current[resetTarget] = el;
          }}
          type="button"
          className="sp-btn sp-btn--quiet"
          disabled={saving}
          onClick={() => setConfirmReset(resetTarget)}
        >
          Reset defaults
        </button>
      </div>
    );
  }

  function renderResetAction(target: ResettableSectionId) {
    return (
      <button
        ref={(el) => {
          resetTriggerRefs.current[target] = el;
        }}
        type="button"
        className="sp-btn sp-btn--quiet"
        disabled={saving}
        onClick={() => setConfirmReset(target)}
      >
        Reset defaults
      </button>
    );
  }

  const showSaveBar = visible && isDirty && !loading;
  const headerResetTarget: ResettableSectionId | null =
    activeSection === 'general' || activeSection === 'appearance' || activeSection === 'workspaces' || activeSection === 'harness'
      ? activeSection
      : null;

  return (
    <div className="sp-shell" data-bot-visible={botEnabled}>
      <nav className="sp-sidebar" aria-label="Settings sections">
        <div className="sp-sidebar-top">
          {onBack && (
            <button type="button" className="sp-back-btn" onClick={onBack}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M15 18 9 12l6-6" />
              </svg>
              <span>Back to app</span>
            </button>
          )}
          <div className="sp-sidebar-title">
            <strong>Settings</strong>
          </div>
          <div className="sp-search-wrap">
            <span className="sp-search-icon" aria-hidden="true">
              <Icon name="search" size={14} strokeWidth={1.7} />
            </span>
            <input
              type="search"
              className="sp-search-input"
              value={searchQuery}
              placeholder="Search settings"
              aria-label="Search settings sections"
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </div>
        </div>

        <div className="sp-nav-groups">
          {SETTINGS_GROUPS.map(group => {
            const items = filteredSections.filter(item => item.group === group.id);
            return items.length > 0 && (
              <div key={group.id} className="sp-nav-group" role="group" aria-label={group.label}>
                <div className="sp-nav-group-label">{group.label}</div>
                {items.map(item => (
                  <button key={item.id} ref={el => { navBtnRefs.current[item.id] = el; }}
                    type="button" className="sp-nav-btn" onClick={() => selectSection(item.id)}
                    aria-current={activeSection === item.id ? 'page' : undefined}>
                    <Icon name={item.icon} size={16} strokeWidth={1.6} />
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            );
          })}
          {filteredSections.length === 0 && (
            <p className="sp-nav-empty" role="status">No matching sections</p>
          )}
        </div>
      </nav>

      <main key={activeSection} className="sp-canvas" aria-labelledby="sp-page-title">
        <div className="sp-canvas-inner">
          <header className="sp-header">
            <div className="sp-header-copy">
              <nav className="sp-crumb" aria-label="Settings breadcrumb">
                <span>Settings</span>
                <span className="sp-crumb-sep" aria-hidden="true">/</span>
                <span>{activeGroupLabel}</span>
                <span className="sp-crumb-sep" aria-hidden="true">/</span>
                <span aria-current="location">{activeMeta.label}</span>
              </nav>
              <h1 id="sp-page-title">{activeMeta.label}</h1>
              <p>{activeMeta.description}</p>
            </div>
            <div className="sp-header-actions">
              {headerResetTarget && renderResetAction(headerResetTarget)}
              <span className="sp-runtime-tag">
                {available ? 'Desktop runtime' : 'Browser preview'}
              </span>
            </div>
          </header>

          <UpdateBanner updater={updater} />

          {!available && (
            <div className="sp-banner" role="status">
              <span>Preferences save in this browser. Open the desktop app to manage local services and credentials.</span>
            </div>
          )}

          {loadError && (
            <div className="sp-banner sp-banner--error" role="alert">
              <span>{loadError}</span>
              <button type="button" className="sp-btn" onClick={() => void loadAll()}>
                Retry
              </button>
            </div>
          )}

          {saveError && (
            <div className="sp-banner sp-banner--error" role="alert">
              <span>{saveError}</span>
            </div>
          )}

          {notice && !saveError && (
            <div className="sp-banner sp-banner--success" role="status">
              <span>{notice}</span>
            </div>
          )}

          <div className="sp-main">
          {loading && ['general', 'appearance', 'workspaces', 'notifications', 'harness', 'about'].includes(activeSection) ? (
            <section className="sp-sheet sp-inline-pad" aria-label="Loading settings">
              <LoadingSkeleton label="Loading settings" count={4} variant="row" />
            </section>
          ) : (
            <>
              {activeSection === 'performance' && <PerformanceSettings />}
              {activeSection === 'appearance' && (
                <section className="sp-sheet" aria-label="Appearance settings">
                  <div className="sp-sheet-head"><h2>Color theme</h2></div>
                  <div className="sp-theme-cards" role="radiogroup" aria-label="Theme preset">
                    {([
                      ['system', 'System', 'Matches OS theme'],
                      ['light', 'Light', 'Warm paper canvas'],
                      ['dark', 'Dark', 'Deep matte charcoal'],
                    ] as Array<[ThemeMode, string, string]>).map(([modeId, label, desc]) => (
                      <button
                        key={modeId}
                        type="button"
                        role="radio"
                        aria-checked={draft.theme === modeId}
                        className="sp-theme-card"
                        data-preview={modeId}
                        disabled={saving}
                        onClick={() => {
                          applyTheme(modeId);
                          updateDraft((prev) => ({ ...prev, theme: modeId }));
                        }}
                      >
                        <span className="sp-theme-swatch" aria-hidden="true">
                          <span className="sp-theme-swatch-side" />
                          <span className="sp-theme-swatch-main" />
                        </span>
                        <span className="sp-theme-card-label">{label}</span>
                        <span className="sp-theme-card-desc">{desc}</span>
                      </button>
                    ))}
                  </div>
                  <div className="sp-sheet-head"><h2>Reading comfort</h2></div>
                  <div className="sp-reading-sample" data-chat-size={reading.size} data-chat-spacing={reading.spacing}>
                    <span>Chat preview</span>
                    <p>The build is ready for review.<br />Open the preview to check your changes.</p>
                  </div>
                  <ul className="sp-rows">
                    <li className="sp-row">
                      <span className="sp-row-title">Settings density</span>
                      <SegmentedControl groupLabel="Settings density" value={reading.density} disabled={saving}
                        options={[{value:'compact', label:'Compact'}, {value:'default', label:'Default'}, {value:'roomy', label:'Roomy'}]}
                        onChange={density => setReading({ ...reading, density })} />
                    </li>
                    <li className="sp-row">
                      <span className="sp-row-title">Chat text size</span>
                      <SegmentedControl groupLabel="Chat text size" value={reading.size} disabled={saving}
                        options={[{value:'small', label:'14 px'}, {value:'default', label:'16 px (default)'}, {value:'large', label:'18 px'}]}
                        onChange={size => setReading({ ...reading, size })} />
                    </li>
                    <li className="sp-row">
                      <span className="sp-row-title">Line spacing</span>
                      <SegmentedControl groupLabel="Line spacing" value={reading.spacing} disabled={saving}
                        options={[{value:'compact', label:'Compact'}, {value:'default', label:'Default'}, {value:'relaxed', label:'Relaxed'}]}
                        onChange={spacing => setReading({ ...reading, spacing })} />
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-reduced-motion">Reduce motion</label>
                        <p className="sp-row-desc">Disable interface transitions and micro-animations inside KOVA</p>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-reduced-motion"
                          checked={draft.reducedMotion}
                          label="Reduce motion"
                          disabled={saving}
                          onChange={(next) => {
                            applyReducedMotion(next);
                            updateDraft((prev) => ({ ...prev, reducedMotion: next }));
                          }}
                        />
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-sidebar-default">Collapse sidebar by default</label>
                        <p className="sp-row-desc">Start with the compact sidebar</p>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-sidebar-default"
                          checked={draft.sidebarDefaultHidden}
                          label="Collapse sidebar by default"
                          disabled={saving}
                          onChange={(next) => {
                            onSidebarHiddenChange(next);
                            updateDraft((prev) => ({ ...prev, sidebarDefaultHidden: next }));
                          }}
                        />
                      </div>
                    </li>

                  </ul>
                  {renderConfirmStrip('appearance', 'Appearance')}
                </section>
              )}

              {activeSection === 'general' && (
                <>
                  <MagicBento columns={3} gap={12} radius={16} rowHeight={124}
                    className="sp-shortcuts" enableStars={false} enableTilt={false} enableMagnetism={false}
                    textAutoHide={false} disableAnimations={draft.reducedMotion} glowColor="#608aff"
                    items={SETTINGS_SECTIONS.filter(item => ['appearance', 'models', 'workspaces'].includes(item.id)).map(item => ({
                      id: item.id, title: item.label, onClick: () => selectSection(item.id),
                      content: <div className="sp-shortcut">
                        <IconTile name={item.icon} variant="elevated" size="sm" />
                        <strong>{item.label}</strong>
                        <span>{item.id === 'appearance' ? 'Theme and reading comfort' : item.id === 'models' ? 'Providers and sign-in' : 'Startup preferences'}</span>
                      </div>,
                    }))} />
                  <section className="sp-sheet" aria-label="General settings">
                    <div className="sp-sheet-head"><h2>Agent &amp; identity</h2></div>
                    <ul className="sp-rows">
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-agent">Floating agent</label>
                        <p className="sp-row-desc">Keep the KOVA shortcut available across the app.</p>
                      </div>
                      <SwitchControl id="sp-agent" checked={draft.showFloatingAgent} label="Floating agent"
                        disabled={saving} onChange={showFloatingAgent => updateDraft(prev => ({ ...prev, showFloatingAgent }))} />
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-auto-compact">Auto-compact threshold</label>
                        <p className="sp-row-desc">Trigger structured context compaction when occupancy reaches this percent (50–95%)</p>
                      </div>
                      <div className="sp-row-control">
                        <div className="sp-control-inline">
                          <input
                            id="sp-auto-compact"
                            className="sp-input sp-input--num"
                            type="number"
                            min={50}
                            max={95}
                            value={draft.autoCompactThresholdPct}
                            disabled={saving}
                            aria-invalid={Boolean(errors.autoCompactThresholdPct)}
                            aria-describedby={errors.autoCompactThresholdPct ? 'sp-err-compact' : undefined}
                            onChange={(event) => {
                              const parsed = Number(event.target.value);
                              if (Number.isFinite(parsed)) {
                                updateDraft((prev) => ({ ...prev, autoCompactThresholdPct: Math.round(parsed) }));
                              }
                            }}
                          />
                          <span className="sp-unit">%</span>
                        </div>
                        {errors.autoCompactThresholdPct && (
                          <p id="sp-err-compact" className="sp-field-error" role="alert">{errors.autoCompactThresholdPct}</p>
                        )}
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-reasoning-effort">Default reasoning effort</label>
                        <p className="sp-row-desc">Preferred thinking depth for models that support adjustable reasoning</p>
                      </div>
                      <div className="sp-row-control">
                        <select
                          id="sp-reasoning-effort"
                          className="sp-select"
                          value={draft.defaultReasoningEffort}
                          disabled={saving}
                          onChange={(event) => updateDraft((prev) => ({
                            ...prev,
                            defaultReasoningEffort: event.target.value as ReasoningEffort,
                          }))}
                        >
                          <option value="auto">Auto</option>
                          <option value="low">Low</option>
                          <option value="medium">Medium</option>
                          <option value="high">High</option>
                        </select>
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-search-provider">Preferred web search provider</label>
                        <p className="sp-row-desc">Fallback order starts with Vault keys unless a specific provider is selected</p>
                      </div>
                      <div className="sp-row-control">
                        <select
                          id="sp-search-provider"
                          className="sp-select"
                          value={draft.preferredSearchProvider}
                          disabled={saving}
                          onChange={(event) => updateDraft((prev) => ({
                            ...prev,
                            preferredSearchProvider: event.target.value as SearchProvider,
                          }))}
                        >
                          <option value="auto">Auto (Vault → Exa MCP → DDG)</option>
                          <option value="exa-mcp">Exa Public MCP (zero-key)</option>
                          <option value="brave">Brave Search</option>
                          <option value="tavily">Tavily</option>
                          <option value="exa">Exa API</option>
                        </select>
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-permission-mode">Default permission mode</label>
                        <p className="sp-row-desc">Initial tool approval policy for new runs when no override is selected</p>
                      </div>
                      <div className="sp-row-control">
                        <select
                          id="sp-permission-mode"
                          className="sp-select"
                          value={draft.defaultPermissionMode}
                          disabled={saving}
                          onChange={(event) => updateDraft((prev) => ({
                            ...prev,
                            defaultPermissionMode: event.target.value as PermissionModeSetting,
                          }))}
                        >
                          <option value="bypass">Bypass (full execution)</option>
                          <option value="accept_edits">Accept edits</option>
                          <option value="ask">Ask before edits/commands</option>
                          <option value="manual">Manual</option>
                          <option value="plan">Plan (read-only)</option>
                        </select>
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-auxiliary-model">Auxiliary model</label>
                        <p className="sp-row-desc">Optional lighter model for planning and compaction (leave blank to use active model)</p>
                      </div>
                      <div className="sp-row-control">
                        <input
                          id="sp-auxiliary-model"
                          className="sp-input"
                          type="text"
                          value={draft.auxiliaryModel ?? ''}
                          maxLength={160}
                          placeholder="Leave blank to use active model"
                          disabled={saving}
                          aria-invalid={Boolean(errors.auxiliaryModel)}
                          onChange={(event) => {
                            const val = event.target.value;
                            updateDraft((prev) => ({
                              ...prev,
                              auxiliaryModel: val.trim() ? val : null,
                            }));
                          }}
                        />
                        {errors.auxiliaryModel && (
                          <p className="sp-field-error" role="alert">{errors.auxiliaryModel}</p>
                        )}
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-fallback-providers">Fallback providers</label>
                        <p className="sp-row-desc">Comma-separated fallback order (supports <code>provider</code> or <code>provider:model</code>, max 8)</p>
                      </div>
                      <div className="sp-row-control">
                        <input
                          id="sp-fallback-providers"
                          className="sp-input"
                          type="text"
                          value={fallbackText}
                          placeholder="openrouter-api, gemini-api:gemini-2.5-flash"
                          disabled={saving}
                          aria-invalid={Boolean(errors.fallbackProviders)}
                          onChange={(event) => {
                            const raw = event.target.value;
                            setFallbackText(raw);
                            updateDraft((prev) => ({
                              ...prev,
                              fallbackProviders: parseFallbackProvidersInput(raw),
                            }));
                          }}
                        />
                        {errors.fallbackProviders && (
                          <p className="sp-field-error" role="alert">{errors.fallbackProviders}</p>
                        )}
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-relay-sender">Default relay sender name</label>
                        <p className="sp-row-desc">Pre-filled author name when composing messages in Shared Office Relay chat</p>
                      </div>
                      <div className="sp-row-control">
                        <input
                          id="sp-relay-sender"
                          className="sp-input"
                          type="text"
                          value={draft.defaultRelaySender}
                          maxLength={64}
                          placeholder="Your name"
                          disabled={saving}
                          aria-invalid={Boolean(errors.defaultRelaySender)}
                          aria-describedby={errors.defaultRelaySender ? 'sp-err-sender' : undefined}
                          onChange={(event) => updateDraft((prev) => ({ ...prev, defaultRelaySender: event.target.value }))}
                        />
                        {errors.defaultRelaySender && (
                          <p id="sp-err-sender" className="sp-field-error" role="alert">{errors.defaultRelaySender}</p>
                        )}
                      </div>
                    </li>

                    {onRunSetupWizard && (
                      <li className="sp-row">
                        <div className="sp-row-label">
                          <span className="sp-row-title">Setup wizard</span>
                          <p className="sp-row-desc">Re-open first-run onboarding to review provider keys and defaults</p>
                        </div>
                        <div className="sp-row-control">
                          <button type="button" className="sp-btn" onClick={onRunSetupWizard}>
                            Run setup wizard
                          </button>
                        </div>
                      </li>
                    )}
                  </ul>
                    {renderConfirmStrip('general', 'General')}
                  </section>
                </>
              )}

              {activeSection === 'updates' && <UpdatesPanel updater={updater} />}

              {activeSection === 'capabilities' && (
                <CapabilitiesSheet onBotEnabledChange={onBotEnabledChange} />
              )}

              {activeSection === 'workspaces' && (
                <section className="sp-sheet" aria-label="Workspace settings">
                  {workspaceError && (
                    <div className="sp-inline-pad">
                      <div className="sp-banner sp-banner--error" role="alert">
                        <span>{workspaceError}</span>
                        <button type="button" className="sp-btn" onClick={() => void loadAll()}>Retry</button>
                      </div>
                    </div>
                  )}
                  <ul className="sp-rows">
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <span className="sp-row-title">Active workspace</span>
                        <p className="sp-row-desc">Use the workspace shortcuts on the left rail to switch or create workspaces</p>
                      </div>
                      <div className="sp-row-control">
                        <span className="sp-mono">
                          {workspaces.find((w) => w.id === activeWorkspaceId)?.name ?? activeWorkspaceId ?? 'None selected'}
                        </span>
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-default-ws">Default workspace on startup</label>
                        <p className="sp-row-desc">Preferred workspace ID saved for desktop startup initialization</p>
                      </div>
                      <div className="sp-row-control">
                        <select
                          id="sp-default-ws"
                          className="sp-select"
                          value={draft.defaultWorkspaceId ?? ''}
                          disabled={saving}
                          aria-invalid={Boolean(errors.defaultWorkspaceId)}
                          aria-describedby={errors.defaultWorkspaceId ? 'sp-err-ws' : undefined}
                          onChange={(event) => updateDraft((prev) => ({
                            ...prev,
                            defaultWorkspaceId: event.target.value || null,
                          }))}
                        >
                          <option value="">Last active workspace</option>
                          {workspaces.map((ws) => (
                            <option key={ws.id} value={ws.id}>
                              {ws.name} ({ws.kind})
                            </option>
                          ))}
                          {draft.defaultWorkspaceId && !workspaces.some((ws) => ws.id === draft.defaultWorkspaceId) && (
                            <option value={draft.defaultWorkspaceId}>
                              {draft.defaultWorkspaceId} (unavailable)
                            </option>
                          )}
                        </select>
                        {errors.defaultWorkspaceId && (
                          <p id="sp-err-ws" className="sp-field-error" role="alert">{errors.defaultWorkspaceId}</p>
                        )}
                      </div>
                    </li>
                  </ul>
                  {workspaces.length === 0 && !workspaceError && (
                    <div className="sp-inline-pad">
                      <EmptyState
                        title="No workspaces available"
                        description="Create a workspace from the plus button on the left navigation rail"
                      />
                    </div>
                  )}
                  {renderConfirmStrip('workspaces', 'Workspaces')}
                </section>
              )}

              {activeSection === 'notifications' && (
                <>
                  <section className="sp-sheet" aria-labelledby="sp-heading-notifications">
                    {renderSectionHeader('notifications', 'Notifications')}
                    <ul className="sp-rows">
                      <li className="sp-row">
                        <div className="sp-row-label">
                          <label className="sp-row-title" htmlFor="sp-notif-enabled">In-app notifications</label>
                          <p className="sp-row-desc">Surface task failures, approvals, and budget warnings in Activity center</p>
                        </div>
                        <div className="sp-row-control">
                          <SwitchControl
                            id="sp-notif-enabled"
                            checked={draft.notifications.enabled}
                            label="In-app notifications"
                            disabled={saving}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              notifications: { ...prev.notifications, enabled: next },
                            }))}
                          />
                        </div>
                      </li>

                      <li className="sp-row">
                        <div className="sp-row-label">
                          <label className="sp-row-title" htmlFor="sp-notif-sound">Alert sound</label>
                          <p className="sp-row-desc">Play a brief tone for notifications that meet your minimum severity</p>
                        </div>
                        <div className="sp-row-control">
                          <SwitchControl
                            id="sp-notif-sound"
                            checked={draft.notifications.sound}
                            label="Alert sound"
                            disabled={saving || !draft.notifications.enabled}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              notifications: { ...prev.notifications, sound: next },
                            }))}
                          />
                        </div>
                      </li>

                      <li className="sp-row">
                        <div className="sp-row-label">
                          <span className="sp-row-title">Minimum severity</span>
                          <p className="sp-row-desc">Filter lower-priority events from interrupting your current task</p>
                        </div>
                        <div className="sp-row-control">
                          <SegmentedControl<NotificationSeverity>
                            groupLabel="Minimum notification severity"
                            value={draft.notifications.minSeverity}
                            disabled={saving || !draft.notifications.enabled}
                            options={[
                              { value: 'info', label: 'Info' },
                              { value: 'warn', label: 'Warn' },
                              { value: 'critical', label: 'Critical' },
                            ]}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              notifications: { ...prev.notifications, minSeverity: next },
                            }))}
                          />
                        </div>
                      </li>
                    </ul>
                    {renderConfirmStrip('notifications', 'Notifications')}
                  </section>

                  <section className="sp-sheet" aria-labelledby="sp-heading-privacy">
                    <div className="sp-sheet-head">
                      <div>
                        <h2 id="sp-heading-privacy">Privacy</h2>
                        <p>Control how diagnostics and usage logs handle local machine paths</p>
                      </div>
                      <button
                        ref={(el) => {
                          resetTriggerRefs.current.privacy = el;
                        }}
                        type="button"
                        className="sp-btn sp-btn--quiet"
                        disabled={saving}
                        onClick={() => setConfirmReset('privacy')}
                      >
                        Reset section
                      </button>
                    </div>
                    <ul className="sp-rows">
                      <li className="sp-row">
                        <div className="sp-row-label">
                          <label className="sp-row-title" htmlFor="sp-redact-paths">Redact host file paths</label>
                          <p className="sp-row-desc">Mask absolute home directories in copied diagnostics and context summaries</p>
                        </div>
                        <div className="sp-row-control">
                          <SwitchControl
                            id="sp-redact-paths"
                            checked={draft.privacy.redactHostPaths}
                            label="Redact host file paths"
                            disabled={saving}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              privacy: { ...prev.privacy, redactHostPaths: next },
                            }))}
                          />
                        </div>
                      </li>

                      <li className="sp-row">
                        <div className="sp-row-label">
                          <label className="sp-row-title" htmlFor="sp-metadata-only">Store usage metadata only</label>
                          <p className="sp-row-desc">Record token counts and estimated costs without copying prompt bodies</p>
                        </div>
                        <div className="sp-row-control">
                          <SwitchControl
                            id="sp-metadata-only"
                            checked={draft.privacy.storeUsageMetadataOnly}
                            label="Store usage metadata only"
                            disabled={saving}
                            onChange={(next) => updateDraft((prev) => ({
                              ...prev,
                              privacy: { ...prev.privacy, storeUsageMetadataOnly: next },
                            }))}
                          />
                        </div>
                      </li>
                    </ul>
                    {renderConfirmStrip('privacy', 'Privacy')}
                  </section>
                </>
              )}

              {activeSection === 'models' && <ModelRouterPanel onNavigate={onNavigate} />}

              {activeSection === 'harness' && (
                <>
                <SettingsHooksEditor />
                <section className="sp-sheet" aria-label="Harness options">
                  <ul className="sp-rows">
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-auto-verify">Auto-verify after edits</label>
                        <p className="sp-row-desc">Run configured repository checks before accepting an agent step</p>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-auto-verify"
                          checked={draft.harness.autoVerify}
                          label="Auto-verify after edits"
                          disabled={saving}
                          onChange={(next) => updateDraft((prev) => ({
                            ...prev,
                            harness: { ...prev.harness, autoVerify: next },
                          }))}
                        />
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-post-task-distill">Post-task skill &amp; memory distillation</label>
                        <p className="sp-row-desc">After complex completed runs, review verified workflows and save reusable skills to <code>~/.kova/skills</code> plus deduplicated notes to <code>USER.md</code> / <code>MEMORY.md</code></p>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-post-task-distill"
                          checked={draft.postTaskDistillation}
                          label="Post-task skill and memory distillation"
                          disabled={saving}
                          onChange={(next) => updateDraft((prev) => ({
                            ...prev,
                            postTaskDistillation: next,
                          }))}
                        />
                      </div>
                    </li>

                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-wt-safe">Safe worktree removal default</label>
                        <p className="sp-row-desc">Refuse to delete dirty or ignored-file worktrees unless force is confirmed</p>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-wt-safe"
                          checked={draft.harness.worktreeNonForceDefault}
                          label="Safe worktree removal default"
                          disabled={saving}
                          onChange={(next) => updateDraft((prev) => ({
                            ...prev,
                            harness: { ...prev.harness, worktreeNonForceDefault: next },
                          }))}
                        />
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-cmd-timeout">Command timeout</label>
                        <p className="sp-row-desc">Default timeout for shell commands (5–3600 seconds)</p>
                      </div>
                      <div className="sp-row-control">
                        <div className="sp-control-inline">
                          <input
                            id="sp-cmd-timeout"
                            className="sp-input sp-input--num"
                            type="number"
                            min={5}
                            max={3600}
                            value={draft.commandTimeoutSecs}
                            disabled={saving}
                            aria-invalid={Boolean(errors.commandTimeoutSecs)}
                            onChange={(event) => {
                              const parsed = Number(event.target.value);
                              if (Number.isFinite(parsed)) {
                                updateDraft((prev) => ({ ...prev, commandTimeoutSecs: Math.round(parsed) }));
                              }
                            }}
                          />
                          <span className="sp-unit">s</span>
                        </div>
                        {errors.commandTimeoutSecs && (
                          <p className="sp-field-error" role="alert">{errors.commandTimeoutSecs}</p>
                        )}
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-output-cap">Inline tool output cap</label>
                        <p className="sp-row-desc">Outputs larger than {formatBytes(draft.inlineOutputCapBytes)} spill to disk with a read pointer</p>
                      </div>
                      <div className="sp-row-control">
                        <div className="sp-control-inline">
                          <input
                            id="sp-output-cap"
                            className="sp-input sp-input--num"
                            type="number"
                            min={4096}
                            max={1048576}
                            step={1024}
                            value={draft.inlineOutputCapBytes}
                            disabled={saving}
                            aria-invalid={Boolean(errors.inlineOutputCapBytes)}
                            onChange={(event) => {
                              const parsed = Number(event.target.value);
                              if (Number.isFinite(parsed)) {
                                updateDraft((prev) => ({ ...prev, inlineOutputCapBytes: Math.round(parsed) }));
                              }
                            }}
                          />
                          <span className="sp-unit">bytes</span>
                        </div>
                        {errors.inlineOutputCapBytes && (
                          <p className="sp-field-error" role="alert">{errors.inlineOutputCapBytes}</p>
                        )}
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-container-runtime">Container runtime</label>
                        <p className="sp-row-desc">Docker or Podman used by the hardened container execution backend</p>
                      </div>
                      <div className="sp-row-control">
                        <select
                          id="sp-container-runtime"
                          className="sp-input"
                          value={draft.containerRuntime}
                          disabled={saving}
                          aria-invalid={Boolean(errors.containerRuntime)}
                          onChange={(event) => updateDraft((prev) => ({
                            ...prev,
                            containerRuntime: event.target.value === 'podman' ? 'podman' : 'docker',
                          }))}
                        >
                          <option value="docker">Docker</option>
                          <option value="podman">Podman</option>
                        </select>
                        {errors.containerRuntime && <p className="sp-field-error" role="alert">{errors.containerRuntime}</p>}
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-container-profile">Container image profile</label>
                        <p className="sp-row-desc">Curated hardened image for container backend commands</p>
                      </div>
                      <div className="sp-row-control">
                        <select
                          id="sp-container-profile"
                          className="sp-input"
                          value={draft.containerProfile}
                          disabled={saving}
                          aria-invalid={Boolean(errors.containerProfile)}
                          onChange={(event) => updateDraft((prev) => ({
                            ...prev,
                            containerProfile: event.target.value,
                          }))}
                        >
                          <option value="alpine">Alpine (minimal)</option>
                          <option value="debian">Debian Bookworm</option>
                          <option value="ubuntu">Ubuntu 24.04</option>
                          <option value="node">Node.js 22</option>
                          <option value="rust">Rust stable</option>
                          <option value="python">Python 3.12</option>
                        </select>
                        {errors.containerProfile && <p className="sp-field-error" role="alert">{errors.containerProfile}</p>}
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-container-image">Container image override</label>
                        <p className="sp-row-desc">Optional custom image reference (leave empty to use the selected profile)</p>
                      </div>
                      <div className="sp-row-control">
                        <input
                          id="sp-container-image"
                          className="sp-input"
                          type="text"
                          value={draft.containerImage}
                          placeholder="e.g. ghcr.io/org/tool:1.2"
                          disabled={saving}
                          aria-invalid={Boolean(errors.containerImage)}
                          onChange={(event) => updateDraft((prev) => ({
                            ...prev,
                            containerImage: event.target.value,
                          }))}
                        />
                        {errors.containerImage && <p className="sp-field-error" role="alert">{errors.containerImage}</p>}
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-container-network">Disable container network</label>
                        <p className="sp-row-desc">Run container commands with <code>--network none</code></p>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-container-network"
                          checked={draft.containerNetworkNone}
                          label="Disable container network"
                          disabled={saving}
                          onChange={(next) => updateDraft((prev) => ({ ...prev, containerNetworkNone: next }))}
                        />
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-container-readonly">Read-only container root</label>
                        <p className="sp-row-desc">Run container commands with a read-only root filesystem</p>
                      </div>
                      <div className="sp-row-control">
                        <SwitchControl
                          id="sp-container-readonly"
                          checked={draft.containerReadOnlyRoot}
                          label="Read-only container root"
                          disabled={saving}
                          onChange={(next) => updateDraft((prev) => ({ ...prev, containerReadOnlyRoot: next }))}
                        />
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <label className="sp-row-title" htmlFor="sp-env-vars">Command environment variables</label>
                        <p className="sp-row-desc">One <code>KEY=VALUE</code> per line. Blocked loader keys and raw secrets are rejected.</p>
                      </div>
                      <div className="sp-row-control">
                        <textarea
                          id="sp-env-vars"
                          className="sp-input"
                          rows={3}
                          value={envText}
                          placeholder={'NODE_ENV=development\nLOG_LEVEL=info'}
                          disabled={saving}
                          aria-invalid={Boolean(envParseError || errors.env)}
                          onChange={(event) => {
                            const raw = event.target.value;
                            setEnvText(raw);
                            const parsed = parseEnvLines(raw);
                            setEnvParseError(parsed.error ?? '');
                            if (!parsed.error) {
                              updateDraft((prev) => ({ ...prev, env: parsed.env }));
                            }
                          }}
                        />
                        {(envParseError || errors.env) && (
                          <p className="sp-field-error" role="alert">{envParseError || errors.env}</p>
                        )}
                      </div>
                    </li>
                    <li className="sp-row sp-custom-providers">
                      <div className="sp-row-label">
                        <span className="sp-row-title">Custom providers</span>
                        <p className="sp-row-desc">Override or add OpenAI, Anthropic, or Gemini compatible endpoints using Vault key references.</p>
                      </div>
                      <div className="sp-row-control">
                        {draft.customProviders.map((cp) => (
                          <div key={cp.id} className="sp-control-inline">
                            <span><code>{cp.id}</code> · {cp.baseUrl}</span>
                            <button
                              type="button"
                              className="sp-btn"
                              disabled={saving}
                              onClick={() => updateDraft((prev) => ({
                                ...prev,
                                customProviders: prev.customProviders.filter((item) => item.id !== cp.id),
                              }))}
                            >
                              Remove
                            </button>
                          </div>
                        ))}
                        <div className="sp-provider-form">
                          <input
                            className="sp-input"
                            type="text"
                            placeholder="id (e.g. litellm)"
                            aria-label="Custom provider ID"
                            value={newProvider.id}
                            disabled={saving}
                            onChange={(e) => setNewProvider((p) => ({ ...p, id: e.target.value }))}
                          />
                          <input
                            className="sp-input"
                            type="text"
                            placeholder="https://proxy.example/v1"
                            aria-label="Custom provider base URL"
                            value={newProvider.baseUrl}
                            disabled={saving}
                            onChange={(e) => setNewProvider((p) => ({ ...p, baseUrl: e.target.value }))}
                          />
                          <select
                            className="sp-select"
                            aria-label="Custom provider protocol"
                            value={newProvider.protocol}
                            disabled={saving}
                            onChange={(e) => setNewProvider((p) => ({ ...p, protocol: e.target.value as CustomProviderProtocol }))}
                          >
                            <option value="openai">OpenAI-compat</option>
                            <option value="anthropic">Anthropic</option>
                            <option value="gemini">Gemini</option>
                          </select>
                          <input
                            className="sp-input"
                            type="text"
                            placeholder="vault key ref (optional)"
                            aria-label="Custom provider vault key reference"
                            value={newProvider.vaultKeyRef}
                            disabled={saving}
                            onChange={(e) => setNewProvider((p) => ({ ...p, vaultKeyRef: e.target.value }))}
                          />
                          <input
                            className="sp-input"
                            type="text"
                            placeholder="default model (optional)"
                            aria-label="Custom provider default model"
                            value={newProvider.defaultModel}
                            disabled={saving}
                            onChange={(e) => setNewProvider((p) => ({ ...p, defaultModel: e.target.value }))}
                          />
                          <button
                            type="button"
                            className="sp-btn"
                            disabled={saving}
                            onClick={() => {
                              const id = newProvider.id.trim();
                              const baseUrl = newProvider.baseUrl.trim();
                              if (!id || !baseUrl) {
                                setCustomProviderError('Enter both a provider ID and base URL.');
                                return;
                              }
                              const entry: CustomProviderConfig = {
                                id,
                                label: id,
                                baseUrl,
                                protocol: newProvider.protocol,
                                vaultKeyRef: newProvider.vaultKeyRef.trim() || null,
                                defaultModel: newProvider.defaultModel.trim() || null,
                                models: newProvider.defaultModel.trim() ? [newProvider.defaultModel.trim()] : [],
                                headers: {},
                              };
                              setCustomProviderError('');
                              updateDraft((prev) => ({
                                ...prev,
                                customProviders: [...prev.customProviders.filter((x) => x.id !== id), entry],
                              }));
                              setNewProvider({ id: '', baseUrl: '', protocol: 'openai', vaultKeyRef: '', defaultModel: '' });
                            }}
                          >
                            Add
                          </button>
                        </div>
                        {(customProviderError || errors.customProviders) && (
                          <p className="sp-field-error" role="alert">{customProviderError || errors.customProviders}</p>
                        )}
                      </div>
                    </li>
                  </ul>
                  {renderConfirmStrip('harness', 'Safety limits')}
                </section>
                <EngineSessionsMemoryPanel activeWorkspaceId={activeWorkspaceId} />
              </>
              )}

              {activeSection === 'repos' && <TrustedReposPanel onNavigate={onNavigate} />}
              {activeSection === 'cli' && <CliRuntimePanel onNavigate={onNavigate} />}
              {activeSection === 'schedules' && <SchedulesPanel onNavigate={onNavigate} />}
              {activeSection === 'services' && <LocalServersPanel onNavigate={onNavigate} />}
              {activeSection === 'integrations' && (
                <>
                  <IntegrationsPanel onNavigate={onNavigate} />
                  <SettingsGatewayPanel workspaces={workspaces} activeWorkspaceId={activeWorkspaceId} />
                </>
              )}
              {activeSection === 'extensions' && <ExtensionsSettingsPanel onNavigate={onNavigate} />}
              {activeSection === 'vault' && <SecretVaultPanel onNavigate={onNavigate} />}
              {activeSection === 'cache' && <ContextCachePanel onNavigate={onNavigate} />}

              {activeSection === 'bundle' && (
                <div className="kova-ops ops-v1 sp-raw-slot" aria-label="Workspace bundle import and export">
                  <WorkspaceBundle />
                </div>
              )}

              {activeSection === 'about' && (
                <section className="sp-sheet" aria-label="About and runtime">
                  <div className="sp-table-wrap">
                    <table className="sp-kv-table">
                      <tbody>
                        <tr>
                          <th scope="row">Application</th>
                          <td>{meta?.appName ?? 'KOVA AGENT'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Version</th>
                          <td className="sp-mono">{meta?.appVersion ?? 'Browser preview'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Runtime</th>
                          <td className="sp-mono">{meta?.runtime ?? 'vite-dev-preview'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Platform</th>
                          <td className="sp-mono">{meta ? `${meta.os} (${meta.arch})` : 'Browser'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Config file</th>
                          <td className="sp-mono">{meta?.configPath ?? 'Browser localStorage (no desktop file)'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Storage status</th>
                          <td>{meta ? (meta.exists ? `Saved (${formatBytes(meta.sizeBytes)})` : 'Defaults active (file not written yet)') : 'Browser preview storage'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Last updated</th>
                          <td>{meta ? formatUpdatedTimestamp(meta.updatedAtMs) : 'Managed per save'}</td>
                        </tr>
                        <tr>
                          <th scope="row">Content security policy</th>
                          <td className="sp-mono">self, 127.0.0.1:48125, localhost:48125</td>
                        </tr>
                        <tr>
                          <th scope="row">Audit log events</th>
                          <td>
                            {auditStats ? (
                              <span className="sp-mono">{auditStats.totalEvents} recorded</span>
                            ) : (
                              'Available in desktop app'
                            )}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <ul className="sp-rows">
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <span className="sp-row-title">Audit log</span>
                        <p className="sp-row-desc">Inspect and export recorded security, router, and harness events</p>
                      </div>
                      <div className="sp-row-control">
                        <button type="button" className="sp-btn" onClick={() => onNavigate('Audit log')}>
                          Open Audit log
                        </button>
                      </div>
                    </li>
                    <li className="sp-row">
                      <div className="sp-row-label">
                        <span className="sp-row-title">Reset all settings</span>
                        <p className="sp-row-desc">Restore every preference in config.json to defaults. Vault secrets and unrelated config keys are preserved</p>
                      </div>
                      <div className="sp-row-control">
                        <button
                          ref={(el) => {
                            resetTriggerRefs.current.all = el;
                          }}
                          type="button"
                          className="sp-btn sp-btn--danger"
                          disabled={saving}
                          onClick={() => setConfirmReset('all')}
                        >
                          Reset all settings
                        </button>
                      </div>
                    </li>
                  </ul>
                  {renderConfirmStrip('all', 'all settings')}
                </section>
              )}
            </>
          )}

          {showSaveBar && (
            <div className="sp-save-bar" role="region" aria-label="Unsaved settings changes">
              <div className="sp-save-meta">
                <strong>
                  {dirtyCount} unsaved {dirtyCount === 1 ? 'change' : 'changes'}
                </strong>
                <span>
                  {loadError
                    ? 'Retry loading settings before saving'
                    : hasValidationError
                      ? 'Fix highlighted validation errors before saving'
                      : 'Save to apply your preferences on this device'}
                </span>
              </div>
              <div className="sp-save-actions">
                <button type="button" className="sp-btn" disabled={saving} onClick={handleDiscard}>
                  Discard
                </button>
                <button
                  type="button"
                  className="sp-btn sp-btn--primary"
                  disabled={saving || hasValidationError || Boolean(loadError)}
                  onClick={() => void handleSave()}
                >
                  {saving ? 'Saving' : 'Save changes'}
                </button>
              </div>
            </div>
          )}
          </div>
        </div>
      </main>
    </div>
  );
}
