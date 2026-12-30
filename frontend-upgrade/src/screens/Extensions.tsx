import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  extensionKindLabel,
  formatManifestForDisplay,
  mcpPreviewText,
  parseMcpArgLine,
  parseMcpPrompts,
  parseMcpResources,
  parseMcpServer,
  parseMcpServers,
  parseMcpTools,
  parsePluginBundle,
  parsePluginBundles,
  parsePluginInspection,
  validateBundlePath,
  validateMcpServerInput,
  type McpPromptMeta,
  type McpResourceMeta,
  type McpServer,
  type McpToolMeta,
  type McpTransport,
  type PluginBundle,
  type PluginInspection,
} from '../extensions';
import { LoadingSkeleton } from '../UiStates';
import { evictMcpPool, getMcpPoolStatus, type McpPoolSession } from '../engineRuntimeIpc';
import { formatMcpPoolSummary, parseMcpPoolSessions } from '../enginePanelLogic';
import { Icon } from './work-icons';
import { pickFolderOnly } from '../pickFolder';
import './diagnostics.css';
import './ops.css';
import './ops-v1.css';
import './extensions.css';

/**
 * Issue #261 frontend IPC contract (camelCase payloads, matching Tauri):
 * - mcp_server_list() -> McpServer[]
 * - mcp_server_add({ id, name, transport, command, args, url, secretName }) -> McpServer
 * - mcp_server_set_enabled({ id, enabled }) -> McpServer
 * - mcp_server_remove({ id }) -> { removed: boolean }
 * - mcp_server_tools({ id }) -> McpToolMeta[]
 * - plugin_bundle_list() -> PluginBundle[]
 * - plugin_bundle_inspect({ path }) -> PluginInspection
 * - plugin_bundle_add({ path }) -> PluginBundle
 * - plugin_bundle_set_enabled({ id, enabled }) -> PluginBundle
 * - plugin_bundle_remove({ id }) -> { removed: boolean }
 */

type ExtensionsTab = 'mcp' | 'plugins';
type ExtensionsMode = 'all' | 'mcp' | 'plugins' | 'skills';
type PendingRemoval = { kind: 'mcp' | 'plugin'; id: string; label: string } | null;
type SkillDraftSuggestion = {
  slug: string;
  domain: string;
  winCount: number;
  relativePath: string;
  markdown: string;
  provenance: string;
};

const INITIAL_MCP_FORM = {
  id: '',
  name: '',
  transport: 'stdio' as McpTransport,
  command: '',
  argsLine: '',
  url: '',
  secretName: '',
};

function errorMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  const text = String(reason ?? '').trim();
  return text || 'Request failed';
}

function serverTransportSummary(server: McpServer): string {
  if (server.transport === 'stdio') {
    const args = server.args.length ? ` ${server.args.join(' ')}` : '';
    return `${server.command ?? ''}${args}`.trim();
  }
  return server.url ?? '';
}

type McpSelection = { server: McpServer; item: McpResourceMeta | McpPromptMeta };

function McpPreview({ server, item, close, insert }: McpSelection & {
  close: () => void;
  insert?: (text: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const args = 'arguments' in item ? item.arguments : [];

  async function load(values: Record<string, string>) {
    setBusy(true);
    setError('');
    setText('');
    try {
      const raw = 'uri' in item
        ? await invoke('mcp_server_resource_read', { id: server.id, uri: item.uri })
        : await invoke('mcp_server_prompt_get', { id: server.id, name: item.name, arguments: values });
      setText(mcpPreviewText(raw, 'arguments' in item));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const el = dialog.current;
    if (!el || el.open) return;
    el.showModal();
    if (!args.length) void load({});
  }, []);

  return <dialog className="mcp-preview" ref={dialog} aria-labelledby="mcp-preview-name" onCancel={close}>
    <div className="kova-ops-head">
      <h2 id="mcp-preview-name">{item.name}</h2>
      <button type="button" className="ops-btn" onClick={close}>Close</button>
    </div>
    <p className="kova-ops-meta">Review content from {server.name} before adding it to your draft.</p>
    {'arguments' in item && args.length > 0 && (
      <form onChange={() => setText('')} onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const values = args.map((name, i) => [name, String(data.get(String(i)) ?? '')]);
        void load(Object.fromEntries(values.filter(([, value]) => value !== '')));
      }}>
        {args.map((name, i) => <label key={name}>
          {name}{item.required?.includes(name) ? ' *' : ''}
          <input name={String(i)} maxLength={4096} autoComplete="off" required={item.required?.includes(name)} disabled={busy} />
        </label>)}
        <button className="ops-btn" disabled={busy}>Preview prompt</button>
      </form>
    )}
    {busy && <p role="status">Loading preview…</p>}
    {error && <p role="alert">{error}</p>}
    {text && <pre tabIndex={0}>{text}</pre>}
    {text && insert && <button type="button" className="ops-btn" onClick={() => {
      close();
      insert(text);
    }}>Add to chat draft</button>}
  </dialog>;
}

export default function Extensions({
  onInsertDraft,
  onOpenVault,
  mode = 'all',
}: {
  onInsertDraft?: (text: string) => void;
  onOpenVault?: () => void;
  mode?: ExtensionsMode;
} = {}) {
  const available = isTauri();
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  const [tab, setTab] = useState<ExtensionsTab>(mode === 'mcp' || mode === 'all' ? 'mcp' : 'plugins');
  const [pluginFilter, setPluginFilter] = useState<'all' | 'connectors' | 'skills'>('all');
  const [pluginQuery, setPluginQuery] = useState('');
  const [showInstall, setShowInstall] = useState(mode !== 'plugins');
  const [skillDrafts, setSkillDrafts] = useState<SkillDraftSuggestion[]>([]);
  const [trustedRepo, setTrustedRepo] = useState('');
  const [loading, setLoading] = useState(available);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [preview, setPreview] = useState<McpSelection | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval>(null);

  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [toolsByServer, setToolsByServer] = useState<Record<string, McpToolMeta[]>>({});
  const [toolsErrors, setToolsErrors] = useState<Record<string, string>>({});
  const [toolsBusyId, setToolsBusyId] = useState<string | null>(null);
  const [resourcesByServer, setResourcesByServer] = useState<Record<string, McpResourceMeta[]>>({});
  const [promptsByServer, setPromptsByServer] = useState<Record<string, McpPromptMeta[]>>({});
  const [inspectBusyKey, setInspectBusyKey] = useState<string | null>(null);
  const [inspectErrors, setInspectErrors] = useState<Record<string, string>>({});
  const [mcpForm, setMcpForm] = useState(INITIAL_MCP_FORM);
  const [mcpFieldError, setMcpFieldError] = useState('');
  const [mcpPool, setMcpPool] = useState<McpPoolSession[] | null>(null);
  const [mcpPoolError, setMcpPoolError] = useState('');

  const [bundles, setBundles] = useState<PluginBundle[] | null>(null);
  const [bundlePath, setBundlePath] = useState('');
  const [inspectedPath, setInspectedPath] = useState<string | null>(null);
  const [inspection, setInspection] = useState<PluginInspection | null>(null);
  const [inspectError, setInspectError] = useState('');
  const [inspecting, setInspecting] = useState(false);

  const loadAll = useCallback(async (initial: boolean) => {
    if (!available) return;
    const seq = ++loadSeqRef.current;
    if (initial) setLoading(true);
    else setRefreshing(true);
    setError('');

    const [mcpResult, pluginResult, poolResult] = await Promise.allSettled([
      invoke<unknown>('mcp_server_list'),
      invoke<unknown>('plugin_bundle_list'),
      getMcpPoolStatus(),
    ]);
    if (!mountedRef.current || seq !== loadSeqRef.current) return;

    const errors: string[] = [];
    if (mcpResult.status === 'fulfilled') {
      try {
        setServers(parseMcpServers(mcpResult.value));
      } catch (reason) {
        errors.push(errorMessage(reason));
      }
    } else {
      errors.push(`MCP registry: ${errorMessage(mcpResult.reason)}`);
    }

    if (pluginResult.status === 'fulfilled') {
      try {
        setBundles(parsePluginBundles(pluginResult.value));
      } catch (reason) {
        errors.push(errorMessage(reason));
      }
    } else {
      errors.push(`Plugins & skills: ${errorMessage(pluginResult.reason)}`);
    }

    if (poolResult.status === 'fulfilled') {
      try {
        setMcpPool(parseMcpPoolSessions(poolResult.value));
        setMcpPoolError('');
      } catch (reason) {
        setMcpPool(null);
        setMcpPoolError(errorMessage(reason));
      }
    } else {
      setMcpPool(null);
      setMcpPoolError(errorMessage(poolResult.reason));
    }

    if (errors.length) setError(errors.join(' · '));
    if (mode === 'skills') {
      invoke<SkillDraftSuggestion[]>('skills_suggest_from_reflections').then(
        list => { if (mountedRef.current && seq === loadSeqRef.current && Array.isArray(list)) setSkillDrafts(list); },
        () => {},
      );
      invoke<string[]>('harness_trusted_repos_list').then(
        list => { if (mountedRef.current && seq === loadSeqRef.current && Array.isArray(list) && list[0]) setTrustedRepo(list[0]); },
        () => {},
      );
    }
    setLoading(false);
    setRefreshing(false);
  }, [available, mode]);

  useEffect(() => {
    mountedRef.current = true;
    if (available) {
      void loadAll(true);
    } else setLoading(false);
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, [available, loadAll]);

  useEffect(() => {
    if (!available) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listen<unknown>('mcp:list-changed', (event) => {
      const payload = event.payload;
      if (!payload || typeof payload !== 'object') return;
      const { serverId, kind } = payload as { serverId?: unknown; kind?: unknown };
      if (typeof serverId !== 'string' || !serverId) return;
      if (kind === 'tools') {
        invoke<unknown>('mcp_server_tools', { id: serverId })
          .then((raw) => {
            if (disposed || !mountedRef.current) return;
            setToolsByServer((prev) => ({ ...prev, [serverId]: parseMcpTools(raw) }));
          })
          .catch(() => {});
      } else if (kind === 'resources') {
        setResourcesByServer((prev) => {
          const next = { ...prev };
          delete next[serverId];
          return next;
        });
      } else if (kind === 'prompts') {
        setPromptsByServer((prev) => {
          const next = { ...prev };
          delete next[serverId];
          return next;
        });
      }
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [available]);

  async function browseBundleFolder() {
    if (!available) return;
    setInspectError('');
    try {
      const picked = await pickFolderOnly(bundlePath);
      if (picked) {
        setBundlePath(picked);
        setInspection(null);
        setInspectedPath(null);
      }
    } catch (reason) {
      setInspectError(errorMessage(reason));
    }
  }

  async function installDraftSkill(draft: SkillDraftSuggestion) {
    if (!available || !trustedRepo || busyKey) return;
    setBusyKey(`draft:${draft.slug}`);
    setError('');
    setNotice('');
    try {
      const rel = await invoke<string>('skills_write_draft', {
        repoCwd: trustedRepo,
        slug: draft.slug,
        markdown: draft.markdown,
        overwrite: false,
      });
      setNotice(`Installed drafted skill to ${rel}.`);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusyKey(null);
    }
  }

  function openVault() {
    if (onOpenVault) onOpenVault();
    else window.location.hash = '#settings=vault';
  }

  async function handleAddMcp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || busyKey) return;
    setNotice('');
    setMcpFieldError('');
    setError('');

    let input;
    try {
      const parsedArgs = mcpForm.argsLine.trim()
        ? parseMcpArgLine(mcpForm.argsLine)
        : [];
      input = validateMcpServerInput({
        id: mcpForm.id,
        name: mcpForm.name,
        transport: mcpForm.transport,
        command: mcpForm.transport === 'stdio' ? mcpForm.command : null,
        args: parsedArgs,
        url: mcpForm.transport === 'https' ? mcpForm.url : null,
        secretName: mcpForm.secretName || null,
      });
    } catch (reason) {
      setMcpFieldError(errorMessage(reason));
      return;
    }

    setBusyKey('mcp-add');
    try {
      const raw = await invoke<unknown>('mcp_server_add', {
        id: input.id,
        name: input.name,
        transport: input.transport,
        command: input.command,
        args: input.args,
        url: input.url,
        secretName: input.secretName,
      });
      if (!mountedRef.current) return;
      let saved: McpServer;
      try {
        saved = parseMcpServer(raw);
      } catch {
        const list = parseMcpServers(await invoke<unknown>('mcp_server_list'));
        if (!mountedRef.current) return;
        setServers(list);
        const found = list.find((item) => item.id === input.id);
        if (!found) throw new Error('The backend did not return the added MCP server.');
        saved = found;
      }
      setServers((prev) => {
        const next = (prev ?? []).filter((item) => item.id !== saved.id);
        next.push(saved);
        return next.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      });
      setMcpForm(INITIAL_MCP_FORM);
      setNotice(`Added MCP server ${saved.name}.`);
    } catch (reason) {
      if (mountedRef.current) setError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  }

  async function handleToggleMcp(server: McpServer) {
    if (!available || busyKey) return;
    const nextEnabled = !server.enabled;
    setBusyKey(`mcp-toggle:${server.id}`);
    setError('');
    setNotice('');
    try {
      const raw = await invoke<unknown>('mcp_server_set_enabled', { id: server.id, enabled: nextEnabled });
      if (!mountedRef.current) return;
      let saved: McpServer | null = null;
      try {
        saved = parseMcpServer(raw);
      } catch {
        saved = null;
      }
      setServers((prev) => (prev ?? []).map((item) => (
        item.id === server.id
          ? (saved && saved.id === server.id ? saved : { ...item, enabled: nextEnabled })
          : item
      )));
      setNotice(`${nextEnabled ? 'Enabled' : 'Disabled'} MCP server ${server.name}. Disable/enable applies to new Kova Work sessions.`);
    } catch (reason) {
      if (mountedRef.current) setError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  }

  async function handleDiscoverTools(server: McpServer) {
    if (!available || toolsBusyId) return;
    setToolsBusyId(server.id);
    setToolsErrors((prev) => ({ ...prev, [server.id]: '' }));
    setError('');
    setNotice('');
    try {
      const raw = await invoke<unknown>('mcp_server_tools', { id: server.id });
      if (!mountedRef.current) return;
      const tools = parseMcpTools(raw);
      setToolsByServer((prev) => ({ ...prev, [server.id]: tools }));
      setNotice(`Discovered ${tools.length} tool${tools.length === 1 ? '' : 's'} on ${server.name}.`);
    } catch (reason) {
      if (!mountedRef.current) return;
      setToolsErrors((prev) => ({ ...prev, [server.id]: errorMessage(reason) }));
    } finally {
      if (mountedRef.current) setToolsBusyId(null);
    }
  }

  async function handleInspectResources(server: McpServer) {
    if (!available) return;
    const key = `res:${server.id}`;
    setInspectBusyKey(key);
    setInspectErrors((prev) => ({ ...prev, [server.id]: '' }));
    setError('');
    try {
      const raw = await invoke<unknown>('mcp_server_resources', { id: server.id });
      if (!mountedRef.current) return;
      const list = parseMcpResources(raw);
      setResourcesByServer((prev) => ({ ...prev, [server.id]: list }));
      setNotice(`Found ${list.length} resource${list.length === 1 ? '' : 's'} on ${server.name}.`);
    } catch (reason) {
      if (!mountedRef.current) return;
      setInspectErrors((prev) => ({ ...prev, [server.id]: errorMessage(reason) }));
    } finally {
      if (mountedRef.current) setInspectBusyKey(null);
    }
  }

  async function handleInspectPrompts(server: McpServer) {
    if (!available) return;
    const key = `prompt:${server.id}`;
    setInspectBusyKey(key);
    setInspectErrors((prev) => ({ ...prev, [server.id]: '' }));
    setError('');
    try {
      const raw = await invoke<unknown>('mcp_server_prompts', { id: server.id });
      if (!mountedRef.current) return;
      const list = parseMcpPrompts(raw);
      setPromptsByServer((prev) => ({ ...prev, [server.id]: list }));
      setNotice(`Found ${list.length} prompt${list.length === 1 ? '' : 's'} on ${server.name}.`);
    } catch (reason) {
      if (!mountedRef.current) return;
      setInspectErrors((prev) => ({ ...prev, [server.id]: errorMessage(reason) }));
    } finally {
      if (mountedRef.current) setInspectBusyKey(null);
    }
  }

  async function handleEvictMcpPool(serverId?: string) {
    if (!available || busyKey) return;
    setBusyKey(serverId ? `mcp-evict:${serverId}` : 'mcp-evict');
    setError('');
    setNotice('');
    setMcpPoolError('');
    try {
      const result = await evictMcpPool(serverId);
      if (!mountedRef.current) return;
      setNotice(`Evicted ${result.evicted} warm MCP session${result.evicted === 1 ? '' : 's'}.`);
      const raw = await getMcpPoolStatus();
      if (!mountedRef.current) return;
      setMcpPool(parseMcpPoolSessions(raw));
    } catch (reason) {
      if (mountedRef.current) setMcpPoolError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  }

  async function handleInspectBundle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || inspecting) return;
    setInspectError('');
    setError('');
    setNotice('');
    setInspection(null);
    setInspectedPath(null);

    let path: string;
    try {
      path = validateBundlePath(bundlePath);
    } catch (reason) {
      setInspectError(errorMessage(reason));
      return;
    }

    setInspecting(true);
    try {
      const raw = await invoke<unknown>('plugin_bundle_inspect', { path });
      if (!mountedRef.current) return;
      const parsed = parsePluginInspection(raw);
      setInspection(parsed);
      setInspectedPath(path);
    } catch (reason) {
      if (mountedRef.current) setInspectError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setInspecting(false);
    }
  }

  async function handleAddBundle() {
    if (!available || !inspection || !inspectedPath || busyKey) return;
    setBusyKey('plugin-add');
    setError('');
    setNotice('');
    try {
      const path = inspectedPath;
      let saved: PluginBundle | null = null;
      const raw = await invoke<unknown>('plugin_bundle_add', { path });
      try {
        saved = parsePluginBundle(raw);
      } catch {
        saved = null;
      }
      if (!mountedRef.current) return;
      if (!saved) {
        const list = parsePluginBundles(await invoke<unknown>('plugin_bundle_list'));
        if (!mountedRef.current) return;
        setBundles(list);
        saved = list.find((item) => item.id === inspection.id) ?? list.find((item) => item.path === path) ?? null;
      } else {
        const added = saved;
        setBundles((prev) => {
          const next = (prev ?? []).filter((item) => item.id !== added.id);
          next.push(added);
          return next.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        });
      }
      setInspection(null);
      setInspectedPath(null);
      setBundlePath('');
      setNotice(`Added ${inspection.kind === 'plugin' ? 'plugin' : 'skill'} bundle ${saved?.name ?? inspection.id}. No scripts were executed.`);
    } catch (reason) {
      if (mountedRef.current) setError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  }

  async function handleToggleBundle(bundle: PluginBundle) {
    if (!available || busyKey) return;
    const nextEnabled = !bundle.enabled;
    setBusyKey(`plugin-toggle:${bundle.id}`);
    setError('');
    setNotice('');
    try {
      const raw = await invoke<unknown>('plugin_bundle_set_enabled', { id: bundle.id, enabled: nextEnabled });
      if (!mountedRef.current) return;
      let saved: PluginBundle | null = null;
      try {
        saved = parsePluginBundle(raw);
      } catch {
        saved = null;
      }
      setBundles((prev) => (prev ?? []).map((item) => (
        item.id === bundle.id
          ? (saved && saved.id === bundle.id ? saved : { ...item, enabled: nextEnabled })
          : item
      )));
      setNotice(`${nextEnabled ? 'Enabled' : 'Disabled'} ${extensionKindLabel(bundle.kind).toLowerCase()} ${bundle.name}.`);
    } catch (reason) {
      if (mountedRef.current) setError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  }

  async function handleConfirmRemoval() {
    if (!available || !pendingRemoval || busyKey) return;
    const target = pendingRemoval;
    setBusyKey(`remove:${target.kind}:${target.id}`);
    setError('');
    setNotice('');
    try {
      if (target.kind === 'mcp') {
        await invoke<unknown>('mcp_server_remove', { id: target.id });
        if (!mountedRef.current) return;
        setServers((prev) => (prev ?? []).filter((item) => item.id !== target.id));
        setToolsByServer((prev) => {
          const next = { ...prev };
          delete next[target.id];
          return next;
        });
        setToolsErrors((prev) => {
          const next = { ...prev };
          delete next[target.id];
          return next;
        });
        setResourcesByServer((prev) => {
          const next = { ...prev };
          delete next[target.id];
          return next;
        });
        setPromptsByServer((prev) => {
          const next = { ...prev };
          delete next[target.id];
          return next;
        });
      } else {
        await invoke<unknown>('plugin_bundle_remove', { id: target.id });
        if (!mountedRef.current) return;
        setBundles((prev) => (prev ?? []).filter((item) => item.id !== target.id));
      }
      setPendingRemoval(null);
      setNotice(`Removed ${target.label}.`);
    } catch (reason) {
      if (mountedRef.current) setError(errorMessage(reason));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  }

  const activeTab: ExtensionsTab = mode === 'mcp' ? 'mcp' : mode === 'plugins' || mode === 'skills' ? 'plugins' : tab;
  const visibleBundles = (bundles ?? []).filter(b => (mode === 'plugins' ? b.kind === 'plugin' : mode === 'skills' ? b.kind === 'skill' : true));
  const mcpCount = servers?.length ?? 0;
  const pluginCount = bundles?.length ?? 0;
  const pageMeta = mode === 'mcp'
    ? { eyebrow: 'Workspace · MCP', title: 'MCP Servers', desc: 'Connect stdio binaries or HTTPS Model Context Protocol endpoints using Vault key references.' }
    : mode === 'plugins'
      ? { eyebrow: 'Workspace · Plugins', title: 'Plugins', desc: 'Inspect plugin.json manifests and install local plugin bundles with zero install scripts executed.' }
      : mode === 'skills'
        ? { eyebrow: 'Workspace · Skills', title: 'Skills', desc: 'Install SKILL.md playbooks from a local folder or promote winning auto-reflections into reusable skills.' }
        : { eyebrow: 'Work · Extensions', title: 'Extensions', desc: 'Register external MCP servers and local plugin or skill bundles without pasting raw secrets into project files.' };

  return (
    <main className="kova-diagnostics kova-ops ops-v1 extensions-screen">
      {preview && <McpPreview {...preview} close={() => setPreview(null)} insert={onInsertDraft} />}
      <header>
        <div>
          <span className="ops-eyebrow">{pageMeta.eyebrow}</span>
          <h1>{pageMeta.title}</h1>
          <p>{pageMeta.desc}</p>
        </div>
        <div className="kova-ops-row">
          {mode === 'plugins' && (
            <button type="button" className="ops-btn" onClick={() => setShowInstall(v => !v)}>
              {showInstall ? 'Hide installer' : '+ Install bundle'}
            </button>
          )}
          <button type="button" className="ops-btn" onClick={openVault}>
            <Icon name="database" size={15} />
            Open Secret vault
          </button>
          <button type="button" className="ops-btn" disabled={!available || loading || refreshing} onClick={() => void loadAll(false)}>
            <Icon name="activity" size={15} />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </header>

      {!available ? (
        <section className="kova-ops-panel" aria-labelledby="extensions-desktop-heading">
          <div className="kova-ops-head">
            <h2 id="extensions-desktop-heading">Desktop app required</h2>
            <span className="kova-ops-badge" data-state="warn">Preview</span>
          </div>
          <p role="status">MCP server management and local plugin/skill installation run inside the Tauri desktop app. Browser preview does not read local bundles or Vault values.</p>
          <ul className="extensions-preview-list">
            <li><strong>MCP servers</strong> — register stdio binaries or HTTPS endpoints, keep credentials as Vault key references, and inspect discovered tools.</li>
            <li><strong>Plugins &amp; skills</strong> — inspect <code>plugin.json</code> or <code>SKILL.md</code> manifests before adding a local bundle, with no scripts executed on install.</li>
          </ul>
        </section>
      ) : (
        <>
          {mode === 'all' && (
          <div className="extensions-tabs" role="tablist" aria-label="Extension registry">
            <button
              type="button"
              role="tab"
              id="extensions-tab-mcp"
              aria-selected={tab === 'mcp'}
              aria-controls="extensions-panel-mcp"
              className="ops-btn"
              onClick={() => { setTab('mcp'); setPendingRemoval(null); }}
            >
              MCP servers <span className="extensions-count">{mcpCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="extensions-tab-plugins"
              aria-selected={tab === 'plugins'}
              aria-controls="extensions-panel-plugins"
              className="ops-btn"
              onClick={() => { setTab('plugins'); setPendingRemoval(null); }}
            >
              Plugins &amp; skills <span className="extensions-count">{pluginCount}</span>
            </button>
          </div>
          )}

          {error && (
            <div className="ops-alert" role="alert">
              <span>{error}</span>
              <button type="button" className="ops-btn ops-btn--sm" disabled={loading || refreshing} onClick={() => void loadAll(false)}>
                Retry
              </button>
            </div>
          )}
          {notice && <p className="ops-notice" role="status" aria-live="polite">{notice}</p>}

          {pendingRemoval && (
            <section className="kova-ops-panel extensions-confirm" role="region" aria-label="Confirm extension removal">
              <p>Remove <strong>{pendingRemoval.label}</strong> from the KOVA registry? The local bundle files or Vault secrets are not deleted.</p>
              <div className="kova-ops-row">
                <button type="button" className="ops-btn" disabled={Boolean(busyKey)} onClick={() => setPendingRemoval(null)}>
                  Cancel
                </button>
                <button type="button" className="ops-btn extensions-danger" disabled={Boolean(busyKey)} onClick={() => void handleConfirmRemoval()}>
                  {busyKey?.startsWith('remove:') ? 'Removing…' : 'Confirm remove'}
                </button>
              </div>
            </section>
          )}

          {loading ? (
            <section className="kova-ops-panel" aria-label="Loading extensions">
              <LoadingSkeleton label="Loading extension registry" count={4} variant="row" />
            </section>
          ) : mode === 'plugins' ? (() => {
            const q = pluginQuery.trim().toLowerCase();
            type UnifiedRow =
              | { key: string; kind: 'connector'; title: string; subtitle: string; enabled: boolean; server: McpServer }
              | { key: string; kind: 'plugin' | 'skill'; title: string; subtitle: string; enabled: boolean; bundle: PluginBundle };
            const rows: UnifiedRow[] = [
              ...(servers ?? []).map(server => ({
                key: `mcp:${server.id}`,
                kind: 'connector' as const,
                title: server.name,
                subtitle: `Connector · MCP (${server.transport})`,
                enabled: server.enabled,
                server,
              })),
              ...(bundles ?? []).map(bundle => ({
                key: `${bundle.kind}:${bundle.id}`,
                kind: bundle.kind,
                title: bundle.name,
                subtitle: `${extensionKindLabel(bundle.kind)}${bundle.version ? ` · v${bundle.version}` : ''} · ${bundle.manifestFile}`,
                enabled: bundle.enabled,
                bundle,
              })),
            ].filter(r => {
              if (pluginFilter === 'connectors' && r.kind !== 'connector') return false;
              if (pluginFilter === 'skills' && r.kind !== 'skill') return false;
              if (q && !(`${r.title} ${r.subtitle}`).toLowerCase().includes(q)) return false;
              return true;
            });
            const attention = rows.filter(r => !r.enabled);
            const active = rows.filter(r => r.enabled);
            const renderRow = (r: UnifiedRow) => {
              const toggleBusy = r.kind === 'connector' ? busyKey === `mcp-toggle:${r.server.id}` : busyKey === `plugin-toggle:${r.bundle.id}`;
              return (
                <li key={r.key} className="plug-row">
                  <div className="plug-row-left">
                    <span className="plug-icon" aria-hidden="true">
                      <Icon name={r.kind === 'connector' ? 'branch' : r.kind === 'skill' ? 'sparkle' : 'cube'} size={14} strokeWidth={1.7} />
                    </span>
                    <div className="plug-copy">
                      <div className="plug-title-row">
                        <strong>{r.title}</strong>
                        {!r.enabled && <span className="plug-pill-warn">Disabled</span>}
                      </div>
                      <span className="plug-sub">{r.subtitle}</span>
                    </div>
                  </div>
                  <div className="plug-row-actions">
                    <button
                      type="button"
                      className="ops-btn ops-btn--sm"
                      disabled={Boolean(busyKey)}
                      onClick={() => (r.kind === 'connector' ? void handleToggleMcp(r.server) : void handleToggleBundle(r.bundle))}
                    >
                      {toggleBusy ? 'Saving…' : r.enabled ? 'Disable' : 'Enable'}
                    </button>
                    <button
                      type="button"
                      className="ops-btn ops-btn--sm extensions-danger"
                      disabled={Boolean(busyKey)}
                      onClick={() => setPendingRemoval(
                        r.kind === 'connector'
                          ? { kind: 'mcp', id: r.server.id, label: `MCP server ${r.server.name}` }
                          : { kind: 'plugin', id: r.bundle.id, label: `${extensionKindLabel(r.bundle.kind)} ${r.bundle.name}` },
                      )}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            };
            return (
              <div className="extensions-tabpanel" aria-label="Plugins directory">
                <div className="plug-bar">
                  <input
                    type="search"
                    className="plug-search"
                    aria-label="Filter your plugins"
                    placeholder="Filter your plugins…"
                    value={pluginQuery}
                    onChange={e => setPluginQuery(e.target.value)}
                  />
                  <div className="plug-seg" role="group" aria-label="Filter plugin type">
                    <button type="button" aria-pressed={pluginFilter === 'all'} onClick={() => setPluginFilter('all')}>All</button>
                    <button type="button" aria-pressed={pluginFilter === 'connectors'} onClick={() => setPluginFilter('connectors')}>Connectors</button>
                    <button type="button" aria-pressed={pluginFilter === 'skills'} onClick={() => setPluginFilter('skills')}>Skills</button>
                  </div>
                </div>

                {attention.length > 0 && (
                  <section className="plug-section" aria-label="Needs attention">
                    <h2 className="plug-section-title">Needs attention</h2>
                    <ul className="plug-list">{attention.map(renderRow)}</ul>
                  </section>
                )}

                <section className="plug-section" aria-label="Active">
                  <h2 className="plug-section-title">Active</h2>
                  {active.length > 0 ? (
                    <ul className="plug-list">{active.map(renderRow)}</ul>
                  ) : (
                    <p className="extensions-empty">
                      {rows.length === 0
                        ? 'No plugins, connectors, or skills match your filter yet. Click "+ Install bundle" above to add a local plugin or skill folder.'
                        : 'No enabled items in this view.'}
                    </p>
                  )}
                </section>

                {showInstall && (
                  <section className="kova-ops-panel" aria-labelledby="extensions-bundle-add-heading">
                    <div className="kova-ops-head">
                      <div>
                        <h2 id="extensions-bundle-add-heading">Install local plugin or skill</h2>
                        <p className="kova-ops-meta">Pick a folder containing <code>plugin.json</code> or <code>SKILL.md</code>. Zero scripts execute on install.</p>
                      </div>
                    </div>
                    <form className="kova-ops-form" onSubmit={(event) => void handleInspectBundle(event)}>
                      <div className="kova-ops-field">
                        <label htmlFor="ext-bundle-path">Bundle folder path</label>
                        <div className="kova-ops-row">
                          <input
                            id="ext-bundle-path"
                            style={{ flex: 1 }}
                            value={bundlePath}
                            maxLength={1024}
                            placeholder="/home/you/.kova/plugins/example"
                            disabled={inspecting || Boolean(busyKey)}
                            aria-invalid={Boolean(inspectError)}
                            onChange={(event) => {
                              setBundlePath(event.target.value);
                              setInspection(null);
                              setInspectedPath(null);
                              setInspectError('');
                            }}
                          />
                          <button type="button" className="ops-btn" disabled={inspecting || Boolean(busyKey)} onClick={() => void browseBundleFolder()}>
                            Browse…
                          </button>
                        </div>
                      </div>
                      {inspectError && <p className="extensions-inline-error" role="alert">{inspectError}</p>}
                      <div className="kova-ops-row">
                        <button type="submit" className="ops-btn" disabled={inspecting || Boolean(busyKey) || !bundlePath.trim()}>
                          {inspecting ? 'Inspecting…' : 'Inspect manifest'}
                        </button>
                        <button type="button" className="ops-btn kova-ops-primary" disabled={!inspection || !inspectedPath || Boolean(busyKey)} onClick={() => void handleAddBundle()}>
                          {busyKey === 'plugin-add' ? 'Adding…' : 'Add inspected bundle'}
                        </button>
                      </div>
                    </form>
                    {inspection && (
                      <div className="extensions-manifest">
                        <div className="extensions-card-head">
                          <h3>{inspection.kind === 'plugin' ? 'Plugin' : 'Skill'} manifest preview · {inspection.manifestFile}</h3>
                          <span className="kova-ops-badge">{extensionKindLabel(inspection.kind)}</span>
                        </div>
                        <pre aria-label="Redacted manifest preview">{formatManifestForDisplay(inspection)}</pre>
                      </div>
                    )}
                  </section>
                )}
              </div>
            );
          })() : activeTab === 'mcp' ? (
            <div id="extensions-panel-mcp" role="tabpanel" aria-labelledby="extensions-tab-mcp" className="extensions-tabpanel">
              <section className="kova-ops-panel extensions-mcp-pool" aria-labelledby="extensions-mcp-pool-heading">
                <div className="kova-ops-head">
                  <div>
                    <h2 id="extensions-mcp-pool-heading">Warm MCP pool</h2>
                    <p className="kova-ops-meta">Idle MCP stdio sessions kept warm between tool calls. Evict to free processes and memory.</p>
                  </div>
                  <div className="kova-ops-row">
                    <span className="kova-ops-badge" data-state={mcpPool && mcpPool.length > 0 ? 'ok' : 'missing'}>
                      {mcpPool ? formatMcpPoolSummary(mcpPool) : mcpPoolError ? 'Unavailable' : 'Checking'}
                    </span>
                    <button
                      type="button"
                      className="ops-btn ops-btn--sm"
                      disabled={Boolean(busyKey) || !mcpPool || mcpPool.length === 0}
                      onClick={() => void handleEvictMcpPool()}
                    >
                      {busyKey === 'mcp-evict' ? 'Evicting…' : 'Evict'}
                    </button>
                  </div>
                </div>
                {mcpPoolError && <p className="extensions-inline-error" role="alert">MCP pool unavailable: {mcpPoolError}</p>}
                {mcpPool && mcpPool.length > 0 ? (
                  <ul className="kova-ops-list extensions-pool-list">
                    {mcpPool.map(session => (
                      <li key={session.serverId} className="extensions-pool-row">
                        <div>
                          <strong>{session.serverId}</strong>
                          <p className="kova-ops-meta">
                            <span>PID {session.pid}</span>
                            <span>Idle {session.idleSecs}s</span>
                            <span>{session.requestsHandled} request{session.requestsHandled === 1 ? '' : 's'}</span>
                          </p>
                        </div>
                        <button
                          type="button"
                          className="ops-btn ops-btn--sm"
                          disabled={Boolean(busyKey)}
                          onClick={() => void handleEvictMcpPool(session.serverId)}
                        >
                          {busyKey === `mcp-evict:${session.serverId}` ? 'Evicting…' : 'Evict'}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : mcpPool ? (
                  <p className="extensions-empty">No warm MCP sessions. Sessions start on demand when a tool is used.</p>
                ) : null}
              </section>
              <section className="kova-ops-panel" aria-labelledby="extensions-mcp-list-heading">
                <div className="kova-ops-head">
                  <div>
                    <h2 id="extensions-mcp-list-heading">MCP servers</h2>
                    <p className="kova-ops-meta">External context tools available to new Kova Work sessions. Credentials are referenced by Vault key name only.</p>
                  </div>
                </div>
                {servers && servers.length > 0 ? (
                  <ul className="kova-ops-list extensions-list">
                    {servers.map((server) => {
                      const tools = toolsByServer[server.id];
                      const toolsError = toolsErrors[server.id];
                      const toggleBusy = busyKey === `mcp-toggle:${server.id}`;
                      return (
                        <li key={server.id}>
                          <div className="extensions-card-head">
                            <div>
                              <strong>{server.name}</strong>{' '}
                              <span className="sp-mono extensions-id">{server.id}</span>
                            </div>
                            <div className="kova-ops-row">
                              <span className="kova-ops-badge" data-state={server.enabled ? 'ok' : 'missing'}>
                                {server.enabled ? 'Enabled' : 'Disabled'}
                              </span>
                              <span className="kova-ops-badge">{server.transport}</span>
                            </div>
                          </div>
                          <p className="extensions-command"><code>{serverTransportSummary(server)}</code></p>
                          <p className="kova-ops-meta">
                            <span>Secret reference: <code>{server.secretName ?? 'none'}</code></span>
                            <span>Enabled servers bind to new Kova Work sessions.</span>
                          </p>
                          <div className="kova-ops-row extensions-actions">
                            <button type="button" className="ops-btn ops-btn--sm" disabled={Boolean(busyKey)} onClick={() => void handleToggleMcp(server)}>
                              {toggleBusy ? 'Saving…' : server.enabled ? 'Disable' : 'Enable'}
                            </button>
                            <button
                              type="button"
                              className="ops-btn ops-btn--sm"
                              disabled={toolsBusyId === server.id}
                              onClick={() => void handleDiscoverTools(server)}
                            >
                              {toolsBusyId === server.id ? 'Discovering…' : 'Discover tools'}
                            </button>
                            <button
                              type="button"
                              className="ops-btn ops-btn--sm"
                              disabled={inspectBusyKey === `res:${server.id}`}
                              onClick={() => void handleInspectResources(server)}
                            >
                              {inspectBusyKey === `res:${server.id}` ? 'Loading…' : 'Resources'}
                            </button>
                            <button
                              type="button"
                              className="ops-btn ops-btn--sm"
                              disabled={inspectBusyKey === `prompt:${server.id}`}
                              onClick={() => void handleInspectPrompts(server)}
                            >
                              {inspectBusyKey === `prompt:${server.id}` ? 'Loading…' : 'Prompts'}
                            </button>
                            <button
                              type="button"
                              className="ops-btn ops-btn--sm extensions-danger"
                              disabled={Boolean(busyKey)}
                              onClick={() => setPendingRemoval({ kind: 'mcp', id: server.id, label: `MCP server ${server.name}` })}
                            >
                              Remove
                            </button>
                          </div>
                          {toolsError && <p className="extensions-inline-error" role="alert">Tool discovery failed: {toolsError}</p>}
                          {inspectErrors[server.id] && (
                            <p className="extensions-inline-error" role="alert">Inspection failed: {inspectErrors[server.id]}</p>
                          )}
                          {resourcesByServer[server.id] && (
                            <div className="extensions-tools">
                              <p className="kova-ops-meta">{resourcesByServer[server.id].length} resource{resourcesByServer[server.id].length === 1 ? '' : 's'}</p>
                              {resourcesByServer[server.id].length === 0 ? (
                                <p>The server reported no resources.</p>
                              ) : (
                                <ul>
                                  {resourcesByServer[server.id].map((res) => (
                                    <li key={res.uri}>
                                      <code>{res.name}</code>
                                      {' '}
                                      <span className="kova-ops-meta">({res.uri}{res.mimeType ? ` · ${res.mimeType}` : ''})</span>
                                      {res.description ? <span> — {res.description}</span> : null}
                                      <button type="button" className="ops-btn ops-btn--sm" disabled={!server.enabled}
                                        aria-label={`Preview ${res.name}`}
                                        onClick={() => setPreview({ server, item: res })}>Preview</button>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          )}
                          {promptsByServer[server.id] && (
                            <div className="extensions-tools">
                              <p className="kova-ops-meta">{promptsByServer[server.id].length} prompt{promptsByServer[server.id].length === 1 ? '' : 's'}</p>
                              {promptsByServer[server.id].length === 0 ? (
                                <p>The server reported no prompts.</p>
                              ) : (
                                <ul>
                                  {promptsByServer[server.id].map((prompt) => (
                                    <li key={prompt.name}>
                                      <code>{prompt.name}</code>
                                      {prompt.arguments.length > 0 ? (
                                        <span className="kova-ops-meta"> ({prompt.arguments.join(', ')})</span>
                                      ) : null}
                                      {prompt.description ? <span> — {prompt.description}</span> : null}
                                      <button type="button" className="ops-btn ops-btn--sm" disabled={!server.enabled}
                                        aria-label={`Preview ${prompt.name}`}
                                        onClick={() => setPreview({ server, item: prompt })}>Preview</button>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          )}
                          {tools && (
                            <div className="extensions-tools">
                              <p className="kova-ops-meta">{tools.length} discovered tool{tools.length === 1 ? '' : 's'}</p>
                              {tools.length === 0 ? (
                                <p>The server reported no tools.</p>
                              ) : (
                                <ul>
                                  {tools.map((tool) => (
                                    <li key={tool.name}>
                                      <code>{tool.name}</code>
                                      {tool.description ? <span> — {tool.description}</span> : null}
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="extensions-empty">No external MCP servers registered yet.</p>
                )}
              </section>

              <section className="kova-ops-panel" aria-labelledby="extensions-mcp-add-heading">
                <div className="kova-ops-head">
                  <div>
                    <h2 id="extensions-mcp-add-heading">Add MCP server</h2>
                    <p className="kova-ops-meta">Stdio commands accept a binary name only. HTTPS endpoints may use loopback HTTP; embed no credentials in URLs.</p>
                  </div>
                </div>
                <form className="kova-ops-form" onSubmit={(event) => void handleAddMcp(event)}>
                  <div className="kova-ops-fields">
                    <div className="kova-ops-field">
                      <label htmlFor="ext-mcp-id">Server ID</label>
                      <input id="ext-mcp-id" value={mcpForm.id} maxLength={64} placeholder="docs-server" disabled={Boolean(busyKey)} onChange={(event) => setMcpForm((prev) => ({ ...prev, id: event.target.value }))} />
                    </div>
                    <div className="kova-ops-field">
                      <label htmlFor="ext-mcp-name">Display name</label>
                      <input id="ext-mcp-name" value={mcpForm.name} maxLength={80} placeholder="Documentation MCP" disabled={Boolean(busyKey)} onChange={(event) => setMcpForm((prev) => ({ ...prev, name: event.target.value }))} />
                    </div>
                    <div className="kova-ops-field">
                      <label htmlFor="ext-mcp-transport">Transport</label>
                      <select id="ext-mcp-transport" value={mcpForm.transport} disabled={Boolean(busyKey)} onChange={(event) => setMcpForm((prev) => ({ ...prev, transport: event.target.value as McpTransport }))}>
                        <option value="stdio">stdio (local binary)</option>
                        <option value="https">https (remote endpoint)</option>
                      </select>
                    </div>
                    <div className="kova-ops-field">
                      <label htmlFor="ext-mcp-secret">Vault key reference (optional)</label>
                      <input id="ext-mcp-secret" value={mcpForm.secretName} maxLength={96} placeholder="mcp_api_key" disabled={Boolean(busyKey)} onChange={(event) => setMcpForm((prev) => ({ ...prev, secretName: event.target.value }))} />
                    </div>
                  </div>
                  {mcpForm.transport === 'stdio' ? (
                    <div className="kova-ops-fields">
                      <div className="kova-ops-field">
                        <label htmlFor="ext-mcp-command">Command binary</label>
                        <input id="ext-mcp-command" value={mcpForm.command} maxLength={64} placeholder="ox-ctx" disabled={Boolean(busyKey)} onChange={(event) => setMcpForm((prev) => ({ ...prev, command: event.target.value }))} />
                      </div>
                      <div className="kova-ops-field">
                        <label htmlFor="ext-mcp-args">Arguments (quotes supported)</label>
                        <input id="ext-mcp-args" value={mcpForm.argsLine} maxLength={1024} placeholder='--root "C:\\repo"' disabled={Boolean(busyKey)} onChange={(event) => setMcpForm((prev) => ({ ...prev, argsLine: event.target.value }))} />
                      </div>
                    </div>
                  ) : (
                    <div className="kova-ops-field">
                      <label htmlFor="ext-mcp-url">Server URL</label>
                      <input id="ext-mcp-url" value={mcpForm.url} maxLength={2048} placeholder="https://mcp.example.com/mcp" disabled={Boolean(busyKey)} onChange={(event) => setMcpForm((prev) => ({ ...prev, url: event.target.value }))} />
                    </div>
                  )}
                  {mcpFieldError && <p className="extensions-inline-error" role="alert">{mcpFieldError}</p>}
                  <div className="kova-ops-row">
                    <button type="submit" className="ops-btn kova-ops-primary" disabled={Boolean(busyKey)}>
                      {busyKey === 'mcp-add' ? 'Adding…' : 'Add MCP server'}
                    </button>
                    <span className="kova-ops-meta">Stored metadata never includes secret values.</span>
                  </div>
                </form>
              </section>
            </div>
          ) : (
            <div id="extensions-panel-plugins" role="tabpanel" aria-labelledby="extensions-tab-plugins" className="extensions-tabpanel">
              <section className="kova-ops-panel" aria-labelledby="extensions-bundles-heading">
                <div className="kova-ops-head">
                  <div>
                    <h2 id="extensions-bundles-heading">{mode === 'skills' ? 'Installed skills' : 'Plugins & skills'}</h2>
                    <p className="kova-ops-meta">Local bundles whose manifests have been inspected. Adding a bundle never executes project scripts.</p>
                  </div>
                </div>
                {visibleBundles.length > 0 ? (
                  <ul className="kova-ops-list extensions-list">
                    {visibleBundles.map((bundle) => {
                      const toggleBusy = busyKey === `plugin-toggle:${bundle.id}`;
                      return (
                        <li key={bundle.id}>
                          <div className="extensions-card-head">
                            <div>
                              <strong>{bundle.name}</strong>{' '}
                              <span className="sp-mono extensions-id">{bundle.id}</span>
                              {bundle.version && <span className="extensions-version">v{bundle.version}</span>}
                            </div>
                            <div className="kova-ops-row">
                              <span className="kova-ops-badge">{extensionKindLabel(bundle.kind)}</span>
                              <span className="kova-ops-badge" data-state={bundle.enabled ? 'ok' : 'missing'}>
                                {bundle.enabled ? 'Enabled' : 'Disabled'}
                              </span>
                            </div>
                          </div>
                          {bundle.description && <p>{bundle.description}</p>}
                          <p className="kova-ops-meta">
                            <span>Manifest: <code>{bundle.manifestFile}</code></span>
                            <span className="extensions-path">{bundle.path}</span>
                          </p>
                          <div className="kova-ops-row extensions-actions">
                            <button type="button" className="ops-btn ops-btn--sm" disabled={Boolean(busyKey)} onClick={() => void handleToggleBundle(bundle)}>
                              {toggleBusy ? 'Saving…' : bundle.enabled ? 'Disable' : 'Enable'}
                            </button>
                            <button
                              type="button"
                              className="ops-btn ops-btn--sm extensions-danger"
                              disabled={Boolean(busyKey)}
                              onClick={() => setPendingRemoval({ kind: 'plugin', id: bundle.id, label: `${extensionKindLabel(bundle.kind)} ${bundle.name}` })}
                            >
                              Remove
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="extensions-empty">No plugin or skill bundles registered yet.</p>
                )}
              </section>

              <section className="kova-ops-panel" aria-labelledby="extensions-bundle-add-heading">
                <div className="kova-ops-head">
                  <div>
                    <h2 id="extensions-bundle-add-heading">Inspect &amp; add local bundle</h2>
                    <p className="kova-ops-meta">Enter a bundle directory containing <code>plugin.json</code> or <code>SKILL.md</code>. Parent traversal (<code>..</code>) is rejected.</p>
                  </div>
                </div>
                <form className="kova-ops-form" onSubmit={(event) => void handleInspectBundle(event)}>
                  <div className="kova-ops-field">
                    <label htmlFor="ext-bundle-path">{mode === 'skills' ? 'Skill folder path (SKILL.md)' : 'Bundle directory path'}</label>
                    <div className="kova-ops-row">
                      <input
                        id="ext-bundle-path"
                        style={{ flex: 1 }}
                        value={bundlePath}
                        maxLength={1024}
                        placeholder="/home/you/.kova/plugins/example"
                        disabled={inspecting || Boolean(busyKey)}
                        aria-invalid={Boolean(inspectError)}
                        onChange={(event) => {
                          setBundlePath(event.target.value);
                          setInspection(null);
                          setInspectedPath(null);
                          setInspectError('');
                        }}
                      />
                      <button type="button" className="ops-btn" disabled={inspecting || Boolean(busyKey)} onClick={() => void browseBundleFolder()}>
                        Browse…
                      </button>
                    </div>
                  </div>
                  {inspectError && <p className="extensions-inline-error" role="alert">{inspectError}</p>}
                  <div className="kova-ops-row">
                    <button type="submit" className="ops-btn" disabled={inspecting || Boolean(busyKey) || !bundlePath.trim()}>
                      {inspecting ? 'Inspecting…' : 'Inspect manifest'}
                    </button>
                    <button type="button" className="ops-btn kova-ops-primary" disabled={!inspection || !inspectedPath || Boolean(busyKey)} onClick={() => void handleAddBundle()}>
                      {busyKey === 'plugin-add' ? 'Adding…' : 'Add inspected bundle'}
                    </button>
                  </div>
                </form>
                {inspection && (
                  <div className="extensions-manifest">
                    <div className="extensions-card-head">
                      <h3>{inspection.kind === 'plugin' ? 'Plugin' : 'Skill'} manifest preview · {inspection.manifestFile}</h3>
                      <span className="kova-ops-badge">{extensionKindLabel(inspection.kind)}</span>
                    </div>
                    <pre aria-label="Redacted manifest preview">{formatManifestForDisplay(inspection)}</pre>
                    <p className="kova-ops-meta">Credential-shaped fields and values are redacted in preview. No install scripts run.</p>
                  </div>
                )}
              </section>
              {mode === 'skills' && (
                <section className="kova-ops-panel" aria-labelledby="extensions-skill-drafts-heading">
                  <div className="kova-ops-head">
                    <div>
                      <h2 id="extensions-skill-drafts-heading">Suggested skills from winning runs</h2>
                      <p className="kova-ops-meta">Auto-drafted <code>SKILL.md</code> candidates from repeated successful runs{trustedRepo ? ` · target: ${trustedRepo}` : ' · choose a folder on Kova Work first'}.</p>
                    </div>
                  </div>
                  {skillDrafts.length === 0 ? (
                    <p className="extensions-empty">No skill drafts ready yet. Complete repeated successful runs to surface reusable playbooks.</p>
                  ) : (
                    <ul className="kova-ops-list extensions-list">
                      {skillDrafts.map(d => (
                        <li key={d.slug}>
                          <div className="extensions-card-head">
                            <div>
                              <strong>{d.domain}</strong>{' '}
                              <span className="sp-mono extensions-id">{d.relativePath}</span>
                            </div>
                            <span className="kova-ops-badge">{d.winCount} wins</span>
                          </div>
                          <p className="kova-ops-meta">{d.provenance}</p>
                          <div className="kova-ops-row extensions-actions">
                            <button
                              type="button"
                              className="ops-btn ops-btn--sm kova-ops-primary"
                              disabled={!trustedRepo || Boolean(busyKey)}
                              onClick={() => void installDraftSkill(d)}
                            >
                              {busyKey === `draft:${d.slug}` ? 'Installing…' : 'Install to repo'}
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
            </div>
          )}
        </>
      )}
    </main>
  );
}
