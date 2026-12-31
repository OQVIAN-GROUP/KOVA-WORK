import { useEffect, useState } from 'react';
import { getUsageAnalytics } from '../engineRuntimeIpc';
import { parseUsage } from '../usageAnalytics';
import { formatUsdCost } from '../formatUsdCost';

export default function UsageEfficiency({ workspaceId, revision }: {workspaceId: string; revision: number}) {
  const [days, setDays] = useState(30);
  const [all, setAll] = useState(false);
  const [report, setReport] = useState<ReturnType<typeof parseUsage> | null>();
  const scope = all ? null : workspaceId;
  useEffect(() => {
    let active = true;
    setReport(undefined);
    void getUsageAnalytics(scope, days).then(raw => {
      if (active) setReport(parseUsage(raw, scope, days));
    }).catch(() => { if (active) setReport(null); });
    return () => { active = false; };
  }, [scope, days, revision]);

  return <section className="report-section">
    <div className="report-section-head">
      <h2>Usage &amp; Cache Efficiency</h2>
      <div className="astra-report-controls">
        <select aria-label="Usage workspace" value={all ? 'all' : 'current'} onChange={e => setAll(e.target.value === 'all')}>
          <option value="current">Current workspace</option><option value="all">All workspaces</option>
        </select>
        <select aria-label="Usage period" value={days} onChange={e => setDays(Number(e.target.value))}>
          {[7,30,90].map(n => <option key={n} value={n}>{n}d</option>)}
        </select>
      </div>
    </div>
    {report ? <div className="settings-table" role="region" tabIndex={0} aria-label="Usage by provider and model" style={{overflow:'auto',maxHeight:340}}>
      <table>
        <thead><tr>{['Provider / Model','Runs','Turns','Input','Output','Cache read','Hit rate','Tokens/s','Est. cost','Est. saved'].map(name => <th key={name}>{name}</th>)}</tr></thead>
        <tbody>{[{...report.totals,provider:'Total',model:''},...report.models].map((row,i) =>
          <tr key={i}>
            <th scope="row">{row.provider}{row.model && ' / ' + row.model}</th>
            {[row.runs,row.turns,row.inputTokens,row.outputTokens,row.cacheReadTokens].map((n,j) => <td key={j}>{n.toLocaleString()}</td>)}
            <td>{row.cacheHitRatePct}%</td><td>{row.avgTokensPerSec}</td>
            <td>{formatUsdCost(row.estimatedCostUsd)}</td><td>{formatUsdCost(row.estimatedCacheSavingsUsd)}</td>
          </tr>)}</tbody>
      </table>
    </div> : <p role="status">{report === null ? 'Usage unavailable. Refresh the report to retry.' : 'Loading usage…'}</p>}
  </section>;
}
