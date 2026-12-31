import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { formatBytes, normalizeAppSettings, type AppSettings } from '../../settingsLogic';

export default function RepositorySettings({ repos }: { repos: string[] }) {
  const [root, setRoot] = useState('');
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [error, setError] = useState('');
  const [project, setProject] = useState<{providers: string[]; agents: string[]; allow: number; ask: number; deny: number; rules?: Record<string, string[]>} | null>(null);
  const repoRoot = repos.includes(root) ? root : '';

  useEffect(() => {
    if (!repoRoot) return;
    let current = true;
    invoke<NonNullable<typeof project>>('project_config_overview', { repoRoot }).then(raw => {
      if (current) setProject(raw);
    }).catch(reason => { if (current) setError(String(reason)); });
    invoke<unknown>('settings_get_for_repo', { repoRoot }).then(raw => {
      if (current) setSettings(normalizeAppSettings(raw));
    }).catch(reason => { if (current) setError(String(reason)); });
    return () => { current = false; };
  }, [repoRoot]);

  return (
    <div className="sp-inline-pad">
      <label className="sp-field">
        Effective repository settings
        <select className="sp-select" value={repoRoot} onChange={event => {
          setSettings(null);
          setProject(null);
          setError('');
          setRoot(event.target.value);
        }}>
          <option value="">Choose a trusted repository</option>
          {repos.map(path => <option key={path} value={path}>{path}</option>)}
        </select>
      </label>
      <p className="sp-row-desc">Read-only preview of saved global settings with repository and local overrides.</p>
      {project && repoRoot && <section aria-label="Effective project config">
        <h3>Effective Project Config</h3>
        <table className="sp-kv-table"><tbody>
          <tr><th scope="row">Providers</th><td>{project.providers.join(', ') || 'None'}</td></tr>
          <tr><th scope="row">Agents</th><td>{project.agents.join(', ') || 'None'}</td></tr>
          <tr><th scope="row">Permission rules</th><td>{project.allow} allow · {project.ask} ask · {project.deny} deny
            {project.rules && <details><summary>View rules</summary>
              {Object.entries(project.rules).map(([kind, rules]) => <div key={kind}>
                <strong>{kind}</strong> {rules.join(', ') || 'None'}
              </div>)}
            </details>}
          </td></tr>
        </tbody></table>
      </section>}
      {repoRoot && (error ? <p role="alert">{error}</p> : !settings ? <p role="status">Loading settings…</p> : (
        <table className="sp-kv-table" aria-label="Effective repository settings">
          <tbody>
            <tr><th scope="row">Permission mode</th><td>{settings.defaultPermissionMode}</td></tr>
            <tr><th scope="row">Reasoning effort</th><td>{settings.defaultReasoningEffort}</td></tr>
            <tr><th scope="row">Auto-compact</th><td>{settings.autoCompactThresholdPct}%</td></tr>
            <tr><th scope="row">Command timeout</th><td>{settings.commandTimeoutSecs} s</td></tr>
            <tr><th scope="row">Inline output limit</th><td>{formatBytes(settings.inlineOutputCapBytes)}</td></tr>
            <tr><th scope="row">Search provider</th><td>{settings.preferredSearchProvider}</td></tr>
          </tbody>
        </table>
      ))}
    </div>
  );
}
