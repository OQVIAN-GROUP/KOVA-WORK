import AgentSelect from './AgentSelect';
import { useMemo } from 'react';
import { AI_AGENT_MAX_MODEL, AI_AGENT_MAX_PROVIDER } from '../aiTeam';
import { modelGroupLabel } from '../modelIdentity';
import { modelLogo } from '../modelPresentation';
import type { PromptBarModel } from './PromptBar';
import './ProviderModel.css';

export default function ProviderModel({ models, provider, model, disabled, onChange }: {
  models: PromptBarModel[];
  provider: string;
  model?: string | null;
  disabled?: boolean;
  onChange: (provider: string, model: string | null) => void;
}) {
  const groups = useMemo(() => {
    const grouped = new Map<string, PromptBarModel[]>();
    for (const row of models) {
      const id = row.key.split('::')[0];
      if (!id || id.length > AI_AGENT_MAX_PROVIDER || row.key.length > AI_AGENT_MAX_MODEL) continue;
      if (!row.free && !id.endsWith('-sub')) continue;
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id)!.push(row);
    }
    return grouped;
  }, [models]);
  const id = model?.split('::')[0] || provider;
  const active = groups.has(id) ? id : id.toLowerCase() + '-sub';
  const choices = groups.get(active) ?? [];
  return <div className="team-picker">
    <div role="group" aria-label="Provider">
      Provider
      <div className="team-brands">
        {Array.from(groups, ([key, rows]) => {
          const first = rows[0];
          const label = modelGroupLabel(key, first.name, first.group);
          const logo = modelLogo(key, label);
          return <button key={key} type="button" aria-label={label} title={label} disabled={disabled}
            aria-pressed={key === active} onClick={() => {
              if (key !== active) onChange(key, first.key === key ? null : first.key);
            }}>
            {logo ? <img src={logo} alt="" /> : label.slice(0, 2)}
          </button>;
        })}
        {!groups.size && <span>{provider}</span>}
      </div>
    </div>
    <div>
      <AgentSelect label="Model" disabled={disabled || !choices.length || choices[0].key === active}
        value={model ?? ''} onChange={key => onChange(active, key || null)}
        options={[
          { value: '', label: choices.length ? 'Provider default' : 'Select provider' },
          ...choices.filter(row => row.key !== active).map(row => ({
            value: row.key, label: row.name + (row.free ? ' · Free' : ''),
          })),
        ]} />
    </div>
    {!groups.size && <small>Connect a subscription or free provider in Model router.</small>}
  </div>;
}
