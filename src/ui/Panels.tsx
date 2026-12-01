import { useMemo } from 'react';
import {
  fmtUs, generateFixPatches, generateInstrumentation,
  type AnalysisReport, type Anomaly, type Dist, type FixPatch,
} from '../engine/qnxTrace';
import { renderJsonPostmortem, renderMarkdownPostmortem } from '../engine/report';

export function download(name: string, text: string, mime = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const kindLabel: Record<string, string> = {
  PRIORITY_INVERSION_CLASSIC: 'Priority inversion',
  PRIORITY_INVERSION_CHAINED: 'Chained inversion',
  PRIORITY_INVERSION_BOUNDED: 'Bounded blocking',
  STARVATION: 'Starvation',
  ISR_BUDGET_OVERRUN: 'ISR overrun',
  ISR_LATENCY_SPIKE: 'ISR latency spike',
  IPC_BOTTLENECK: 'IPC bottleneck',
};

export function AnomalyList({ report, selected, onSelect }: { report: AnalysisReport; selected?: Anomaly; onSelect: (a?: Anomaly) => void }) {
  if (!report.anomalies.length) return <div className="empty">✓ No real-time anomalies detected in this trace.</div>;
  return (
    <div className="anoms">
      {report.anomalies.map((a) => (
        <button key={a.id} className={`anom sev-${a.severity} ${selected?.id === a.id ? 'sel' : ''}`} onClick={() => onSelect(selected?.id === a.id ? undefined : a)}>
          <div className="anom-top">
            <span className={`sev ${a.severity}`}>{a.severity}</span>
            <span className="kind">{kindLabel[a.kind]}</span>
            <span className="id mono">{a.id}</span>
            <span className="when mono">{fmtUs(a.startUs)} → {fmtUs(a.endUs)}</span>
          </div>
          <div className="anom-title">{a.title}</div>
          <div className="anom-detail">{a.detail}</div>
          {a.inversion && (
            <div className="chain">
              {a.inversion.chainNames.map((n, i) => (
                <span key={i} className="chain-seg">
                  <b>{n}</b>
                  {i < a.inversion!.mutexes.length && <em> ─ {a.inversion!.mutexes[i]} → </em>}
                </span>
              ))}
            </div>
          )}
        </button>
      ))}
    </div>
  );
}

const d = (x?: Dist) => (x ? x : undefined);

function Bar({ v, max, color }: { v: number; max: number; color: string }) {
  return <div className="bar"><div style={{ width: `${Math.min(100, (v / (max || 1)) * 100)}%`, background: color }} /></div>;
}

export function MetricsPanel({ report }: { report: AnalysisReport }) {
  return (
    <div className="metrics">
      <h4>Threads — CPU utilisation &amp; scheduling jitter</h4>
      <table>
        <thead><tr><th>Thread</th><th>Prio</th><th>CPU</th><th>Util (of 1 core)</th><th>Ready</th><th>Blocked</th><th>Dispatch lat p50 / p99 / max</th><th>Jitter σ</th><th>Period σ</th></tr></thead>
        <tbody>
          {report.threads.map((t) => (
            <tr key={t.tid}>
              <td><b>{t.name}</b> <span className="muted mono">#{t.tid}</span></td>
              <td className="mono">{t.prio}</td>
              <td className="mono">{t.cpus.join(',') || '-'}</td>
              <td><div className="utilcell"><Bar v={t.utilization} max={1} color="#3fb97f" /><span className="mono">{(t.utilization * 100).toFixed(1)}%</span></div></td>
              <td className="mono">{fmtUs(t.readyUs)}</td>
              <td className="mono">{fmtUs(t.blockedUs)}</td>
              <td className="mono">{d(t.dispatchLatency) ? `${fmtUs(t.dispatchLatency!.p50)} / ${fmtUs(t.dispatchLatency!.p99)} / ${fmtUs(t.dispatchLatency!.max)}` : '-'}</td>
              <td className="mono">{t.dispatchLatency ? fmtUs(t.jitterUs) : '-'}</td>
              <td className="mono">{t.periodJitterUs ? fmtUs(t.periodJitterUs) : '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h4>Cores</h4>
      <div className="cores">
        {report.cpuStats.map((c) => (
          <div key={c.cpu} className="core">
            <div className="core-h">cpu{c.cpu}</div>
            <div className="stack">
              <div style={{ width: `${c.utilization * 100}%`, background: '#3fb97f' }} title="threads" />
              <div style={{ width: `${c.isrUtilization * 100}%`, background: '#f0883e' }} title="ISR" />
            </div>
            <div className="mono small">{(c.utilization * 100).toFixed(1)}% thr · {(c.isrUtilization * 100).toFixed(1)}% isr · {c.contextSwitches} ctx</div>
          </div>
        ))}
      </div>

      {report.isr.byIrq.length > 0 && (
        <>
          <h4>ISR latency &amp; handler time (percentiles)</h4>
          <table>
            <thead><tr><th>IRQ</th><th>n</th><th>Assert→entry p50</th><th>p95</th><th>p99</th><th>max</th><th>Handler p50</th><th>p95</th><th>p99</th><th>Budget</th><th>Overruns</th></tr></thead>
            <tbody>
              {report.isr.byIrq.map((s) => (
                <tr key={s.irq}>
                  <td className="mono"><b>{s.irq}</b></td><td className="mono">{s.count}</td>
                  <td className="mono">{s.latency ? fmtUs(s.latency.p50) : '-'}</td><td className="mono">{s.latency ? fmtUs(s.latency.p95) : '-'}</td>
                  <td className="mono">{s.latency ? fmtUs(s.latency.p99) : '-'}</td><td className="mono">{s.latency ? fmtUs(s.latency.max) : '-'}</td>
                  <td className="mono">{fmtUs(s.duration.p50)}</td><td className="mono">{fmtUs(s.duration.p95)}</td><td className="mono">{fmtUs(s.duration.p99)}</td>
                  <td className="mono">{fmtUs(s.budget)}</td><td className={`mono ${s.overruns ? 'bad' : ''}`}>{s.overruns}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {report.ipc.channels.length > 0 && (
        <>
          <h4>IPC pulse round-trip</h4>
          <table>
            <thead><tr><th>Channel</th><th>n</th><th>p50</th><th>p95</th><th>p99</th><th>max</th><th>Unmatched</th></tr></thead>
            <tbody>
              {report.ipc.channels.map((c) => (
                <tr key={`${c.src}-${c.dst}`}>
                  <td>{c.srcName} → <b>{c.dstName}</b></td><td className="mono">{c.count}</td>
                  <td className="mono">{fmtUs(c.roundTrip.p50)}</td><td className="mono">{fmtUs(c.roundTrip.p95)}</td>
                  <td className="mono">{fmtUs(c.roundTrip.p99)}</td><td className="mono">{fmtUs(c.roundTrip.max)}</td>
                  <td className="mono">{c.unmatched}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

function DiffView({ p }: { p: FixPatch }) {
  return (
    <div className="patch">
      <div className="patch-h">
        <b>{p.title}</b>
        <span className="mono muted">{p.file}</span>
        <span className="mono muted">{p.anomalyIds.join(' ')}</span>
      </div>
      <div className="why">{p.rationale}</div>
      <pre className="diff">
        {p.rows.map((r, i) => (
          <div key={i} className={r.op === '+' ? 'add' : r.op === '-' ? 'del' : 'ctx'}><span className="gut">{r.op === ' ' ? ' ' : r.op}</span>{r.text || ' '}</div>
        ))}
      </pre>
    </div>
  );
}

export function FixPanel({ report }: { report: AnalysisReport }) {
  const patches = useMemo(() => generateFixPatches(report), [report]);
  if (!patches.length) return <div className="empty">✓ Nothing to fix — no actionable anomalies for code changes.</div>;
  return (
    <div>
      <div className="row-actions">
        <span className="muted">{patches.length} QNX 8.0 patch{patches.length > 1 ? 'es' : ''} generated live from the detected anomalies</span>
        <button onClick={() => download('qnx-trace-fixes.diff', patches.map((p) => `--- a/${p.file}\n+++ b/${p.file}\n` + p.rows.map((r) => r.op + r.text).join('\n')).join('\n\n') + '\n')}>⬇ fixes.diff</button>
      </div>
      {patches.map((p) => <DiffView key={p.id} p={p} />)}
    </div>
  );
}

export function InstrumentPanel({ report }: { report: AnalysisReport }) {
  const code = useMemo(() => generateInstrumentation(report), [report]);
  return (
    <div>
      <div className="row-actions">
        <span className="muted">&lt;sys/trace.h&gt; · TraceEvent(_NTO_TRACE_INSERTSUSEREVENT) · PTHREAD_PRIO_INHERIT — compile with qcc -V…</span>
        <button onClick={() => navigator.clipboard?.writeText(code)}>Copy</button>
        <button onClick={() => download('qts_instr.c', code, 'text/x-csrc')}>⬇ qts_instr.c</button>
      </div>
      <pre className="code">{code}</pre>
    </div>
  );
}

export function PostmortemPanel({ report, title }: { report: AnalysisReport; title: string }) {
  const md = useMemo(() => renderMarkdownPostmortem(report, title), [report, title]);
  const json = useMemo(() => renderJsonPostmortem(report, title), [report, title]);
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'trace';
  return (
    <div>
      <div className="row-actions">
        <span className="muted">Export the full postmortem — findings, metrics, and fix diffs</span>
        <button onClick={() => download(`postmortem-${slug}.md`, md, 'text/markdown')}>⬇ Markdown</button>
        <button onClick={() => download(`postmortem-${slug}.json`, json, 'application/json')}>⬇ JSON</button>
      </div>
      <div className="pm-grid">
        <div><div className="pm-h">postmortem.md</div><pre className="code">{md}</pre></div>
        <div><div className="pm-h">postmortem.json</div><pre className="code">{json}</pre></div>
      </div>
    </div>
  );
}
