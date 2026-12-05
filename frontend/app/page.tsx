'use client';
import { Fragment, useCallback, useEffect, useState } from 'react';

type EventRow = {
  eventId: string; type: string; status: string; attempts: number; attemptsInBudget: number;
  lastError: string | null; lockedBy: string | null; deliveryCount: number; conflictingDeliveries: number;
  receivedAt: string; updatedAt: string; nextRunAt: string; orderId: string | null;
};
type Attempt = { attemptNumber: number; workerId: string; startedAt: string; finishedAt: string | null; result: string; error: string | null };
type Detail = { attemptHistory: Attempt[]; processedOrder: { orderId: string; processedAt: string } | null; payload: unknown };
type Stats = { pending: number; processing: number; succeeded: number; failed: number; processedOrders: number };

const COLORS: Record<string, string> = {
  pending: '#d9a441', processing: '#4aa3ff', succeeded: '#4cc38a', failed: '#ff6b6b',
  running: '#4aa3ff', abandoned: '#ff9f43',
};
const Badge = ({ v }: { v: string }) => (
  <span style={{ color: '#0f1115', background: COLORS[v] ?? '#888', padding: '1px 8px', borderRadius: 10, fontSize: 12 }}>{v}</span>
);
const t = (s: string | null) => (s ? new Date(s).toLocaleTimeString() : '—');
const cell: React.CSSProperties = { padding: '6px 10px', textAlign: 'left', borderBottom: '1px solid #232733', verticalAlign: 'top' };

export default function Page() {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [e, s] = await Promise.all([fetch('/api/events?limit=300'), fetch('/api/stats')]);
      setEvents(await e.json());
      setStats(await s.json());
      if (open) setDetail(await (await fetch(`/api/events/${encodeURIComponent(open)}`)).json());
      setErr(null);
    } catch (x) { setErr(String(x)); }
  }, [open]);

  useEffect(() => { load(); const i = setInterval(load, 2000); return () => clearInterval(i); }, [load]);

  const retry = async (id: string) => {
    const r = await fetch(`/api/events/${encodeURIComponent(id)}/retry`, { method: 'POST' });
    if (!r.ok) alert(`Retry failed: ${r.status}`);
    load();
  };

  return (
    <main style={{ padding: 24, maxWidth: 1300, margin: '0 auto' }}>
      <h1 style={{ fontSize: 20, margin: '0 0 16px' }}>Webhook operations <span style={{ color: '#7b8194', fontSize: 12 }}>auto-refresh 2s</span></h1>
      {err && <div style={{ color: COLORS.failed }}>API unreachable: {err}</div>}
      {stats && (
        <div style={{ display: 'flex', gap: 24, marginBottom: 16, flexWrap: 'wrap' }}>
          {(['pending', 'processing', 'succeeded', 'failed'] as const).map((k) => (
            <div key={k}><Badge v={k} /> <b>{stats[k]}</b></div>
          ))}
          <div>processed_orders rows: <b>{stats.processedOrders}</b></div>
        </div>
      )}
      <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13 }}>
        <thead>
          <tr style={{ color: '#7b8194' }}>
            {['event', 'order', 'state', 'attempts', 'worker', 'deliveries', 'received', 'last error', ''].map((h) => <th key={h} style={cell}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <Fragment key={e.eventId}>
              <tr onClick={() => { setOpen(open === e.eventId ? null : e.eventId); setDetail(null); }} style={{ cursor: 'pointer' }}>
                <td style={cell}>{e.eventId}</td>
                <td style={cell}>{e.orderId}</td>
                <td style={cell}><Badge v={e.status} />{e.status === 'pending' && e.attempts > 0 ? <span style={{ color: '#7b8194' }}> retry @ {t(e.nextRunAt)}</span> : null}</td>
                <td style={cell}>{e.attempts}{e.attempts !== e.attemptsInBudget ? <span style={{ color: '#7b8194' }}> ({e.attemptsInBudget} in budget)</span> : null}</td>
                <td style={cell}>{e.lockedBy ?? '—'}</td>
                <td style={cell}>{e.deliveryCount}{e.conflictingDeliveries ? <span style={{ color: COLORS.pending }}> ({e.conflictingDeliveries} conflicting)</span> : null}</td>
                <td style={cell}>{t(e.receivedAt)}</td>
                <td style={{ ...cell, color: COLORS.failed, maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.lastError ?? ''}</td>
                <td style={cell}>
                  {e.status === 'failed' && <button onClick={(ev) => { ev.stopPropagation(); retry(e.eventId); }}>Retry</button>}
                </td>
              </tr>
              {open === e.eventId && (
                <tr><td colSpan={9} style={{ ...cell, background: '#161922' }}>
                  {!detail ? 'loading…' : (
                    <>
                      <div style={{ marginBottom: 6 }}>
                        processed_orders: {detail.processedOrder ? `${detail.processedOrder.orderId} @ ${t(detail.processedOrder.processedAt)}` : 'no row'}
                      </div>
                      <table style={{ borderCollapse: 'collapse', width: '100%' }}>
                        <thead><tr style={{ color: '#7b8194' }}>{['#', 'worker', 'started', 'finished', 'result', 'error'].map((h) => <th key={h} style={cell}>{h}</th>)}</tr></thead>
                        <tbody>
                          {detail.attemptHistory.map((a) => (
                            <tr key={a.attemptNumber}>
                              <td style={cell}>{a.attemptNumber}</td><td style={cell}>{a.workerId}</td>
                              <td style={cell}>{t(a.startedAt)}</td><td style={cell}>{t(a.finishedAt)}</td>
                              <td style={cell}><Badge v={a.result} /></td><td style={{ ...cell, color: COLORS.failed }}>{a.error ?? ''}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </>
                  )}
                </td></tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </main>
  );
}
