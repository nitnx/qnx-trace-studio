import { useMemo, useRef, useState } from 'react';
import {
  analyzeTrace, fmtUs, parseTrace, toCsv, toText,
  type AnalyzerOptions, type Anomaly, DEFAULT_OPTIONS,
} from '../engine/qnxTrace';
import { SCENARIOS } from '../engine/scenarios';
import Gantt, { type GanttMode } from './Gantt';
import { AnomalyList, FixPanel, InstrumentPanel, MetricsPanel, PostmortemPanel } from './Panels';

type Tab = 'anomalies' | 'metrics' | 'fix' | 'instr' | 'post';

const CUSTOM_PLACEHOLDER = `# <ts_us> cpu<N> <EVENT> key=value ...
0   cpu0 THREAD_RUNNING tid=1 name=logger prio=10
10  cpu0 MUTEX_LOCK     tid=1 name=logger prio=10 mutex=bus
100 cpu0 THREAD_RUNNING tid=3 name=ctl    prio=60
110 cpu0 MUTEX_CONTEND  tid=3 name=ctl    prio=60 mutex=bus owner=1
110 cpu0 THREAD_RUNNING tid=1 name=logger prio=10
200 cpu0 THREAD_RUNNING tid=2 name=fusion prio=30
...`;

export default function App() {
  const [scenarioId, setScenarioId] = useState<string>('braking');
  const [fixed, setFixed] = useState(false);
  const [draft, setDraft] = useState('');
  const [customText, setCustomText] = useState('');
  const [tab, setTab] = useState<Tab>('anomalies');
  const [mode, setMode] = useState<GanttMode>('thread');
  const [selected, setSelected] = useState<Anomaly | undefined>();
  const [opts, setOpts] = useState<Partial<AnalyzerOptions>>({});
  const file = useRef<HTMLInputElement>(null);

  const scenario = SCENARIOS.find((s) => s.id === scenarioId);
  const custom = scenarioId === 'custom';

  const { report, baseline, title } = useMemo(() => {
    if (custom) {
      const p = parseTrace(customText);
      return { report: analyzeTrace(p.events, opts, p.diagnostics), baseline: undefined, title: 'custom trace' };
    }
    const sc = scenario!;
    const events = sc.build({ fixed });
    const base = sc.supportsFix && fixed ? analyzeTrace(sc.build({ fixed: false }), opts) : undefined;
    return { report: analyzeTrace(events, opts), baseline: base, title: sc.title + (fixed ? ' (PI fix applied)' : '') };
  }, [custom, customText, scenario, fixed, opts]);

  const select = (id: string) => {
    setScenarioId(id);
    setSelected(undefined);
    setFixed(false);
  };
  const worst = (r: typeof report) => Math.max(0, ...r.anomalies.filter((a) => a.inversion).map((a) => a.durationUs));
  const sevCount = (s: string) => report.anomalies.filter((a) => a.severity === s).length;
  const num = (k: keyof AnalyzerOptions, v: string) => {
    const n = Number(v);
    setOpts((o) => ({ ...o, [k]: Number.isFinite(n) && n >= 0 ? n : DEFAULT_OPTIONS[k] }));
  };
  const diagErr = report.diagnostics.filter((d) => d.severity === 'error');

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
            <rect x="1" y="1" width="24" height="24" rx="6" fill="#0f1a24" stroke="#3fb9ff" />
            <path d="M5 17h4v-6h4v9h4v-5h4" fill="none" stroke="#3fb97f" strokeWidth="2" strokeLinejoin="round" />
            <circle cx="21" cy="15" r="1.7" fill="#ff4d5e" />
          </svg>
          <div><b>QNX</b>TraceStudio<span className="sub">kernel trace · priority inversion · latency spikes</span></div>
        </div>
        <div className="badges"><span className="badge">QNX SDP 8.0</span><span className="badge ghost">Linux host tooling</span><span className="badge ghost">MIT</span></div>
      </header>

      <div className="layout">
        <aside className="side">
          <div className="side-h">Scenarios</div>
          {SCENARIOS.map((s) => (
            <button key={s.id} className={`sc ${scenarioId === s.id ? 'on' : ''}`} onClick={() => select(s.id)}>
              <b>{s.title}</b><span>{s.subtitle}</span>
            </button>
          ))}
          <button className={`sc ${custom ? 'on' : ''}`} onClick={() => select('custom')}>
            <b>Custom trace</b><span>paste or upload text · CSV · JSON</span>
          </button>

          {scenario?.supportsFix && (
            <label className="toggle">
              <input type="checkbox" checked={fixed} onChange={(e) => { setFixed(e.target.checked); setSelected(undefined); }} />
              <span>Re-simulate with <code>PTHREAD_PRIO_INHERIT</code></span>
            </label>
          )}

          <div className="side-h">Thresholds (µs)</div>
          <div className="thr">
            <label>ISR budget<input type="number" min={0} defaultValue={DEFAULT_OPTIONS.isrBudgetUs} onChange={(e) => num('isrBudgetUs', e.target.value)} /></label>
            <label>ISR latency<input type="number" min={0} defaultValue={DEFAULT_OPTIONS.isrLatencyBudgetUs} onChange={(e) => num('isrLatencyBudgetUs', e.target.value)} /></label>
            <label>Starvation<input type="number" min={0} defaultValue={DEFAULT_OPTIONS.starvationUs} onChange={(e) => num('starvationUs', e.target.value)} /></label>
            <label>IPC p95<input type="number" min={0} defaultValue={DEFAULT_OPTIONS.ipcBudgetUs} onChange={(e) => num('ipcBudgetUs', e.target.value)} /></label>
          </div>
          <div className="side-foot muted">Deterministic engine · runs fully in your browser · same code as the CLI</div>
        </aside>

        <main className="main">
          {!custom && scenario && <p className="blurb">{scenario.blurb}</p>}

          {custom && (
            <section className="editor panel">
              <div className="row-actions">
                <b>Custom trace</b>
                <span className="muted">format auto-detected (text / CSV / JSON)</span>
                <button onClick={() => file.current?.click()}>Upload…</button>
                <input ref={file} type="file" accept=".trace,.txt,.csv,.json,.log" hidden onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (f) { const t = await f.text(); setDraft(t); setCustomText(t); }
                  e.target.value = '';
                }} />
                <button onClick={() => { const t = toText(SCENARIOS[0].build()); setDraft(t); setCustomText(t); }}>Load text sample</button>
                <button onClick={() => { const t = toCsv(SCENARIOS[1].build()); setDraft(t); setCustomText(t); }}>Load CSV sample</button>
                <button className="primary" onClick={() => setCustomText(draft)}>Analyze ▶</button>
              </div>
              <textarea spellCheck={false} value={draft} placeholder={CUSTOM_PLACEHOLDER} onChange={(e) => setDraft(e.target.value)} />
              {customText && diagErr.length > 0 && (
                <div className="diags">
                  <b>{diagErr.length} malformed record(s) skipped</b>
                  {diagErr.slice(0, 6).map((d, i) => (
                    <div key={i} className="mono small">line {d.line}: {d.message}</div>
                  ))}
                </div>
              )}
            </section>
          )}

          {report.meta.eventCount === 0 ? (
            <div className="empty panel">{custom ? 'Paste or upload a trace and press Analyze.' : 'No events.'}</div>
          ) : (
            <>
              <section className="kpis">
                <div className="kpi"><span>window</span><b className="mono">{fmtUs(report.meta.durationUs)}</b><i>{report.meta.eventCount} events · {report.meta.cpus.length} cores</i></div>
                <div className={`kpi ${sevCount('critical') ? 'crit' : ''}`}><span>critical</span><b className="mono">{sevCount('critical')}</b><i>{sevCount('high')} high · {sevCount('medium')} medium · {sevCount('low')} low</i></div>
                <div className="kpi"><span>worst inversion</span><b className="mono">{worst(report) ? fmtUs(worst(report)) : '—'}</b>
                  <i>{baseline ? `was ${fmtUs(worst(baseline))} without PI (−${Math.round((1 - worst(report) / worst(baseline)) * 100)}%)` : 'lock-chain blocking'}</i></div>
                <div className="kpi"><span>ISR p99 latency</span><b className="mono">{report.isr.overall?.latency ? fmtUs(report.isr.overall.latency.p99) : '—'}</b><i>{report.isr.overall ? `${report.isr.overall.overruns} overruns / ${report.isr.overall.count}` : 'no interrupts'}</i></div>
                <div className="kpi"><span>IPC p99 round-trip</span><b className="mono">{report.ipc.overall ? fmtUs(report.ipc.overall.p99) : '—'}</b><i>{report.ipc.overall ? `${report.ipc.overall.n} pulse pairs` : 'no IPC pulses'}</i></div>
              </section>

              <section className="panel timeline">
                <div className="panel-h">
                  <b>Thread-state timeline</b>
                  <div className="seg">
                    <button className={mode === 'thread' ? 'on' : ''} onClick={() => setMode('thread')}>By thread</button>
                    <button className={mode === 'core' ? 'on' : ''} onClick={() => setMode('core')}>By core</button>
                  </div>
                </div>
                <Gantt report={report} mode={mode} selected={selected} onSelect={setSelected} />
              </section>

              <section className="panel">
                <nav className="tabs">
                  {([['anomalies', `Anomalies (${report.anomalies.length})`], ['metrics', 'Metrics'], ['fix', 'Fix diff'], ['instr', 'C instrumentation'], ['post', 'Postmortem']] as [Tab, string][]).map(([k, l]) => (
                    <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>
                  ))}
                </nav>
                <div className="tab-body">
                  {tab === 'anomalies' && <AnomalyList report={report} selected={selected} onSelect={setSelected} />}
                  {tab === 'metrics' && <MetricsPanel report={report} />}
                  {tab === 'fix' && <FixPanel report={report} />}
                  {tab === 'instr' && <InstrumentPanel report={report} />}
                  {tab === 'post' && <PostmortemPanel report={report} title={title} />}
                </div>
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
