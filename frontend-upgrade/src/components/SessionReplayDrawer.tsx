import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import './session-replay.css';

type Replay = {
  sessionId: string;
  chainVerified: boolean;
  totalTurns: number;
  totalToolCalls: number;
  approvalRequiredCalls: string[];
  untrustedTaintedTurn: number | null;
  compactionBeforeBytes: number;
  compactionAfterBytes: number;
  compactionBytesSaved: number;
};

export default function SessionReplayDrawer({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [report, setReport] = useState<Replay | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    let live = true;
    void invoke<Replay>('engine_session_replay', { sessionId }).then(
      result => { if (live) setReport(result); },
      reason => { if (live) setError(String(reason)); },
    );
    return () => { live = false; el?.close(); };
  }, [sessionId]);
  return <dialog ref={dialog} className="session-replay" aria-labelledby="replay-title" onCancel={event => { event.preventDefault(); onClose(); }}>
    <header><h2 id="replay-title">Offline session replay</h2>
      <button type="button" className="sp-btn" onClick={onClose} autoFocus>Close</button></header>
    <p>Session {sessionId}</p>
    <p>Policy audit uses the default Ask permission mode. No model calls are made.</p>
    {error ? <p role="alert">{error}</p> : !report ? <p role="status">Loading replay…</p> : <>
      <dl>
        <dt>Hash chain</dt><dd>{report.chainVerified ? 'Verified' : 'Verification failed'}</dd>
        <dt>Turns</dt><dd>{report.totalTurns}</dd>
        <dt>Tool calls</dt><dd>{report.totalToolCalls}</dd>
        <dt>Untrusted taint turn</dt><dd>{report.untrustedTaintedTurn ?? 'None'}</dd>
        <dt>Compaction before</dt><dd>{report.compactionBeforeBytes.toLocaleString()} bytes</dd>
        <dt>Compaction after</dt><dd>{report.compactionAfterBytes.toLocaleString()} bytes</dd>
        <dt>Space saved</dt><dd>{report.compactionBytesSaved.toLocaleString()} bytes</dd>
      </dl>
      <h3>Approval-required calls</h3>
      {report.approvalRequiredCalls.length ? <ul>{report.approvalRequiredCalls.map((call, i) => <li key={i}>{call}</li>)}</ul> : <p>None recorded.</p>}
    </>}
  </dialog>;
}
