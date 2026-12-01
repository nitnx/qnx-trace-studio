/**
 * QNXTraceStudio — QNX Neutrino RTOS 8.0 trace analysis engine.
 *
 * Pipeline:  parseTrace()  ->  analyzeTrace()  ->  { metrics, anomalies }  ->  codegen
 *
 * analyzeTrace() replays the kernel event stream through a deterministic per-CPU
 * scheduler state machine (READY / RUNNING / BLOCKED + ISR pre-emption), then derives:
 *   - per-thread CPU utilisation, dispatch-latency jitter, period jitter
 *   - per-IRQ latency / duration percentiles (nearest-rank p50 / p95 / p99)
 *   - IPC pulse round-trip latency per channel
 *   - priority inversion (classic + chained), starvation, ISR budget overruns
 */
import { parseTrace } from './parser';
import type {
  AnalysisReport,
  AnalyzerOptions,
  Anomaly,
  CpuStats,
  Diagnostic,
  Dist,
  InversionDetail,
  IpcChannelStats,
  IsrSpan,
  IsrStats,
  KernelEvent,
  Severity,
  ThreadSpan,
  ThreadState,
  ThreadStats,
} from './types';

export * from './types';
export { parseTrace, toText, toCsv, toJson, buildEvent } from './parser';
export * from './codegen';

export const DEFAULT_OPTIONS: AnalyzerOptions = {
  starvationUs: 5000,
  isrBudgetUs: 50,
  isrBudgetByIrq: {},
  isrLatencyBudgetUs: 100,
  ipcBudgetUs: 1000,
  boundedMinUs: 100,
  inversionCriticalUs: 2000,
  inversionHighUs: 500,
};

// ---------------------------------------------------------------- statistics

/** Nearest-rank percentile on an ascending-sorted array (p in 0..100). */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

export function distribution(values: number[]): Dist | undefined {
  if (values.length === 0) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    min: s[0],
    mean: sum / s.length,
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    max: s[s.length - 1],
  };
}

/** Population standard deviation. */
export function stddev(values: number[]): number {
  if (values.length < 2) return 0;
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, b) => a + (b - m) ** 2, 0) / values.length);
}

// ------------------------------------------------------------ state machine

interface OpenSpan {
  state: ThreadState;
  start: number;
  cpu: number;
  cause?: ThreadSpan['cause'];
  mutex?: string;
  /** original start when a span was split by a priority change */
  relStart?: number;
}

interface TState {
  tid: number;
  name: string;
  prio: number;
  state: ThreadState | 'NONE';
  open?: OpenSpan;
  /** RUNNING but interrupted by an ISR (no open span while paused). */
  paused: boolean;
}

interface Window {
  victim: number;
  mutex: string;
  start: number;
  end?: number;
  chain: number[];
  mutexes: string[];
  victimPrio: number;
}

interface Hold {
  mutex: string;
  owner: number;
  from: number;
  to: number;
}

const sevRank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export function analyzeTrace(
  input: KernelEvent[],
  options: Partial<AnalyzerOptions> = {},
  parseDiagnostics: Diagnostic[] = [],
): AnalysisReport {
  const opt: AnalyzerOptions = { ...DEFAULT_OPTIONS, ...options };
  const diagnostics: Diagnostic[] = [...parseDiagnostics];
  const events = [...input].sort((a, b) => a.ts - b.ts || a.idx - b.idx);

  if (events.length === 0) {
    return {
      meta: { startUs: 0, endUs: 0, durationUs: 0, eventCount: 0, cpus: [] },
      threads: [], cpuStats: [], spans: [], isrSpans: [],
      isr: { byIrq: [] }, ipc: { channels: [] }, anomalies: [], diagnostics, options: opt,
    };
  }

  const startUs = events[0].ts;
  const endUs = events[events.length - 1].ts;
  const durationUs = Math.max(1, endUs - startUs);

  const threads = new Map<number, TState>();
  const spans: ThreadSpan[] = [];
  const isrSpans: IsrSpan[] = [];
  const cpuCur = new Map<number, number>(); // cpu -> tid currently running
  const cpuSwitches = new Map<number, number>();
  const activeIsr = new Map<number, { irq: number; start: number; raised?: number; budget: number }>();

  const mutexOwner = new Map<string, number>();
  const holdOpen = new Map<string, { owner: number; from: number }>();
  const holds: Hold[] = [];
  const blockedOn = new Map<number, string>(); // tid -> mutex it waits for
  const openWin = new Map<string, Window>();
  const windows: Window[] = [];

  const latencies = new Map<number, number[]>();
  const releases = new Map<number, number[]>();
  const dispatches = new Map<number, number>();

  const ipcPending = new Map<number, { src: number; dst: number; ts: number }>();
  const ipcSamples = new Map<string, { src: number; dst: number; rt: number[]; ts: number[]; unmatched: number }>();

  const note = (severity: Diagnostic['severity'], message: string, ts: number) =>
    diagnostics.push({ line: 0, severity, message: `${message} (t=${ts}µs)` });

  function thread(e: KernelEvent): TState {
    let t = threads.get(e.tid);
    if (!t) {
      t = { tid: e.tid, name: e.name ?? `tid_${e.tid}`, prio: e.prio ?? 0, state: 'NONE', paused: false };
      if (e.prio === undefined) note('warning', `first event of tid ${e.tid} carries no prio; assuming 0`, e.ts);
      threads.set(e.tid, t);
    } else {
      if (e.name) t.name = e.name;
      if (e.prio !== undefined && e.prio !== t.prio) {
        // priority changed (e.g. PTHREAD_PRIO_INHERIT boost): split the open span so each span has one prio
        const o = t.open;
        if (o) closeOpen(t, e.ts);
        t.prio = e.prio;
        if (o) t.open = { ...o, start: e.ts, relStart: o.relStart ?? o.start };
      }
    }
    return t;
  }

  function closeOpen(t: TState, ts: number) {
    const o = t.open;
    if (o && ts > o.start) {
      spans.push({
        tid: t.tid, name: t.name, prio: t.prio, cpu: o.cpu, state: o.state,
        start: o.start, end: ts, cause: o.cause, mutex: o.mutex,
      });
    }
    t.open = undefined;
  }

  function enter(t: TState, state: ThreadState, ts: number, cpu: number, extra: Partial<OpenSpan> = {}) {
    const prev = t.open;
    if (prev && prev.state === 'READY' && prev.cause === 'release' && state === 'RUNNING') {
      const l = latencies.get(t.tid) ?? [];
      l.push(ts - (prev.relStart ?? prev.start));
      latencies.set(t.tid, l);
    }
    if (prev && prev.state === 'READY' && state === 'RUNNING') {
      dispatches.set(t.tid, (dispatches.get(t.tid) ?? 0) + 1);
    }
    closeOpen(t, ts);
    t.state = state;
    t.paused = false;
    t.open = { state, start: ts, cpu, ...extra };
  }

  const releaseCause = (t: TState): 'release' | 'yield' => (t.state === 'RUNNING' ? 'yield' : 'release');

  function setReady(t: TState, ts: number, cpu: number, cause?: ThreadSpan['cause']) {
    if (t.state === 'READY') return;
    const c = cause ?? releaseCause(t);
    if (c === 'release') {
      const r = releases.get(t.tid) ?? [];
      r.push(ts);
      releases.set(t.tid, r);
    }
    for (const [cpuId, cur] of cpuCur) if (cur === t.tid) cpuCur.delete(cpuId);
    enter(t, 'READY', ts, cpu, { cause: c });
  }

  function openHold(mutex: string, owner: number, ts: number) {
    const h = holdOpen.get(mutex);
    if (h) holds.push({ mutex, owner: h.owner, from: h.from, to: ts });
    holdOpen.set(mutex, { owner, from: ts });
  }
  function closeHold(mutex: string, ts: number) {
    const h = holdOpen.get(mutex);
    if (h) holds.push({ mutex, owner: h.owner, from: h.from, to: ts });
    holdOpen.delete(mutex);
  }

  for (const e of events) {
    switch (e.type) {
      case 'THREAD_READY': {
        const t = thread(e);
        setReady(t, e.ts, e.cpu);
        break;
      }
      case 'THREAD_RUNNING': {
        const t = thread(e);
        const prevTid = cpuCur.get(e.cpu);
        if (prevTid !== undefined && prevTid !== t.tid) {
          const p = threads.get(prevTid);
          if (p && p.state === 'RUNNING') setReady(p, e.ts, e.cpu, 'preempted');
        }
        if (!(t.state === 'RUNNING' && prevTid === t.tid && !t.paused)) {
          for (const [cpuId, cur] of cpuCur) if (cur === t.tid && cpuId !== e.cpu) cpuCur.delete(cpuId);
          blockedOn.delete(t.tid);
          enter(t, 'RUNNING', e.ts, e.cpu);
        }
        if (prevTid !== t.tid) cpuSwitches.set(e.cpu, (cpuSwitches.get(e.cpu) ?? 0) + 1);
        cpuCur.set(e.cpu, t.tid);
        break;
      }
      case 'THREAD_BLOCKED': {
        const t = thread(e);
        for (const [cpuId, cur] of cpuCur) if (cur === t.tid) cpuCur.delete(cpuId);
        enter(t, 'BLOCKED', e.ts, e.cpu);
        break;
      }
      case 'MUTEX_CONTEND': {
        const t = thread(e);
        const mutex = e.mutex!;
        for (const [cpuId, cur] of cpuCur) if (cur === t.tid) cpuCur.delete(cpuId);
        enter(t, 'BLOCKED', e.ts, e.cpu, { mutex });
        blockedOn.set(t.tid, mutex);
        const owner = e.owner ?? mutexOwner.get(mutex);
        if (owner === undefined) {
          note('warning', `MUTEX_CONTEND on '${mutex}' by tid ${t.tid} but owner is unknown`, e.ts);
          break;
        }
        if (owner === t.tid) {
          note('warning', `tid ${t.tid} contends for '${mutex}' which it already owns`, e.ts);
          break;
        }
        const key = `${t.tid}|${mutex}`;
        if (openWin.has(key)) break;
        // Resolve the lock chain: victim -> owner -> (owner blocked on another mutex) -> ...
        const chain = [t.tid, owner];
        const mutexes = [mutex];
        let root = owner;
        for (let guard = 0; guard < 64; guard++) {
          const m2 = blockedOn.get(root);
          if (m2 === undefined) break;
          const o2 = mutexOwner.get(m2);
          if (o2 === undefined || chain.includes(o2)) {
            if (o2 !== undefined) note('warning', `lock cycle detected via '${m2}' (possible deadlock)`, e.ts);
            break;
          }
          chain.push(o2);
          mutexes.push(m2);
          root = o2;
        }
        const rootT = threads.get(root);
        if (rootT && rootT.prio < t.prio) {
          const w: Window = { victim: t.tid, mutex, start: e.ts, chain, mutexes, victimPrio: t.prio };
          openWin.set(key, w);
          windows.push(w);
        }
        break;
      }
      case 'MUTEX_LOCK': {
        const t = thread(e);
        const mutex = e.mutex!;
        mutexOwner.set(mutex, t.tid);
        openHold(mutex, t.tid, e.ts);
        blockedOn.delete(t.tid);
        const key = `${t.tid}|${mutex}`;
        const w = openWin.get(key);
        if (w) {
          w.end = e.ts;
          openWin.delete(key);
        }
        if (t.state === 'BLOCKED') setReady(t, e.ts, e.cpu, 'release');
        break;
      }
      case 'MUTEX_UNLOCK': {
        const t = thread(e);
        const cur = mutexOwner.get(e.mutex!);
        if (cur !== undefined && cur !== t.tid) note('warning', `tid ${t.tid} unlocks '${e.mutex}' owned by tid ${cur}`, e.ts);
        mutexOwner.delete(e.mutex!);
        closeHold(e.mutex!, e.ts);
        break;
      }
      case 'ISR_ENTER': {
        if (activeIsr.has(e.cpu)) {
          note('warning', `nested ISR_ENTER on cpu${e.cpu}; previous ISR closed implicitly`, e.ts);
          activeIsr.delete(e.cpu);
        }
        activeIsr.set(e.cpu, {
          irq: e.irq!, start: e.ts, raised: e.raised,
          budget: e.budget ?? opt.isrBudgetByIrq[e.irq!] ?? opt.isrBudgetUs,
        });
        const cur = cpuCur.get(e.cpu);
        const t = cur !== undefined ? threads.get(cur) : undefined;
        if (t && t.state === 'RUNNING' && !t.paused) {
          closeOpen(t, e.ts);
          t.paused = true;
        }
        break;
      }
      case 'ISR_EXIT': {
        const a = activeIsr.get(e.cpu);
        if (!a || a.irq !== e.irq) {
          note('error', `ISR_EXIT irq ${e.irq} on cpu${e.cpu} without matching ISR_ENTER`, e.ts);
          break;
        }
        activeIsr.delete(e.cpu);
        isrSpans.push({
          cpu: e.cpu, irq: a.irq, start: a.start, end: e.ts, duration: e.ts - a.start,
          raised: a.raised, latency: a.raised !== undefined ? a.start - a.raised : undefined, budget: a.budget,
        });
        const cur = cpuCur.get(e.cpu);
        const t = cur !== undefined ? threads.get(cur) : undefined;
        if (t && t.paused) {
          t.paused = false;
          t.open = { state: 'RUNNING', start: e.ts, cpu: e.cpu };
        }
        break;
      }
      case 'IPC_SEND_PULSE': {
        const t = thread(e);
        const p = ipcPending.get(e.seq!);
        if (p && p.src === e.dst && p.dst === t.tid) {
          const key = `${p.src}->${p.dst}`;
          const c = ipcSamples.get(key) ?? { src: p.src, dst: p.dst, rt: [], ts: [], unmatched: 0 };
          c.rt.push(e.ts - p.ts);
          c.ts.push(p.ts);
          ipcSamples.set(key, c);
          ipcPending.delete(e.seq!);
        } else {
          if (p) note('warning', `IPC seq ${e.seq} reused before a reply arrived`, e.ts);
          ipcPending.set(e.seq!, { src: t.tid, dst: e.dst!, ts: e.ts });
        }
        break;
      }
    }
  }

  // close everything at end of trace
  for (const t of threads.values()) closeOpen(t, endUs);
  for (const [cpu, a] of activeIsr) note('warning', `ISR irq ${a.irq} on cpu${cpu} never exited`, endUs);
  for (const p of ipcPending.values()) {
    const key = `${p.src}->${p.dst}`;
    const c = ipcSamples.get(key) ?? { src: p.src, dst: p.dst, rt: [], ts: [], unmatched: 0 };
    c.unmatched++;
    ipcSamples.set(key, c);
  }
  for (const [mutex, h] of holdOpen) holds.push({ mutex, owner: h.owner, from: h.from, to: endUs });
  for (const s of spans) s.name = threads.get(s.tid)?.name ?? s.name;
  spans.sort((a, b) => a.start - b.start || a.tid - b.tid);
  isrSpans.sort((a, b) => a.start - b.start);

  const nameOf = (tid: number) => threads.get(tid)?.name ?? `tid_${tid}`;

  // ------------------------------------------------------------ thread stats
  const threadStats: ThreadStats[] = [];
  for (const t of threads.values()) {
    const mine = spans.filter((s) => s.tid === t.tid);
    const sum = (st: ThreadState) => mine.filter((s) => s.state === st).reduce((a, s) => a + (s.end - s.start), 0);
    const lat = latencies.get(t.tid) ?? [];
    const rel = releases.get(t.tid) ?? [];
    const intervals = rel.slice(1).map((r, i) => r - rel[i]);
    threadStats.push({
      tid: t.tid,
      name: t.name,
      prio: mine.reduce((m, s) => Math.max(m, s.prio), t.prio),
      runUs: sum('RUNNING'),
      readyUs: sum('READY'),
      blockedUs: sum('BLOCKED'),
      utilization: sum('RUNNING') / durationUs,
      dispatches: dispatches.get(t.tid) ?? 0,
      cpus: [...new Set(mine.filter((s) => s.state === 'RUNNING').map((s) => s.cpu))].sort((a, b) => a - b),
      dispatchLatency: distribution(lat),
      jitterUs: stddev(lat),
      periodJitterUs: intervals.length >= 2 ? stddev(intervals) : 0,
      meanPeriodUs: intervals.length ? intervals.reduce((a, b) => a + b, 0) / intervals.length : 0,
    });
  }
  threadStats.sort((a, b) => b.prio - a.prio || a.tid - b.tid);

  // --------------------------------------------------------------- cpu stats
  const cpus = [...new Set([...events.map((e) => e.cpu)])].sort((a, b) => a - b);
  const cpuStats: CpuStats[] = cpus.map((cpu) => {
    const busy = spans.filter((s) => s.cpu === cpu && s.state === 'RUNNING').reduce((a, s) => a + s.end - s.start, 0);
    const isr = isrSpans.filter((s) => s.cpu === cpu).reduce((a, s) => a + s.duration, 0);
    return {
      cpu, busyUs: busy, isrUs: isr,
      utilization: busy / durationUs, isrUtilization: isr / durationUs,
      contextSwitches: cpuSwitches.get(cpu) ?? 0,
    };
  });

  // --------------------------------------------------------------- ISR stats
  const byIrq: IsrStats[] = [...new Set(isrSpans.map((s) => s.irq))]
    .sort((a, b) => a - b)
    .map((irq) => isrStatsFor(isrSpans.filter((s) => s.irq === irq), irq));
  const overall = isrSpans.length ? isrStatsFor(isrSpans, -1) : undefined;

  // --------------------------------------------------------------- IPC stats
  const channels: IpcChannelStats[] = [...ipcSamples.values()]
    .filter((c) => c.rt.length > 0 || c.unmatched > 0)
    .map((c) => ({
      src: c.src, dst: c.dst, srcName: nameOf(c.src), dstName: nameOf(c.dst),
      count: c.rt.length,
      roundTrip: distribution(c.rt) ?? { n: 0, min: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 },
      unmatched: c.unmatched,
    }))
    .sort((a, b) => a.src - b.src || a.dst - b.dst);
  const ipcOverall = distribution([...ipcSamples.values()].flatMap((c) => c.rt));

  // ---------------------------------------------------------------- anomalies
  const anomalies: Anomaly[] = [];

  // Priority inversion -------------------------------------------------------
  for (const w of windows) {
    const end = w.end ?? endUs;
    const dur = end - w.start;
    const root = w.chain[w.chain.length - 1];
    const chainSet = new Set(w.chain);
    const ownerSpans = spans.filter((s) => s.tid === root && s.end > w.start && s.start < end);
    const interf = new Map<number, number>();
    let inherited = ownerSpans.some((s) => s.state === 'RUNNING' && s.prio >= w.victimPrio);
    let cpuHit: number | undefined;
    for (const os of ownerSpans) {
      if (os.state !== 'READY') continue;
      if (os.prio >= w.victimPrio) { inherited = true; continue; }
      const a = Math.max(os.start, w.start);
      const b = Math.min(os.end, end);
      for (const s of spans) {
        if (s.state !== 'RUNNING' || s.cpu !== os.cpu || chainSet.has(s.tid)) continue;
        if (!(s.prio > os.prio && s.prio < w.victimPrio)) continue;
        const ov = Math.min(s.end, b) - Math.max(s.start, a);
        if (ov > 0) {
          interf.set(s.tid, (interf.get(s.tid) ?? 0) + ov);
          cpuHit = os.cpu;
        }
      }
    }
    const interferers = [...interf.entries()]
      .map(([tid, runUs]) => ({
        tid, name: nameOf(tid), runUs,
        prio: spans.filter((s) => s.tid === tid).reduce((m, s) => Math.max(m, s.prio), 0),
      }))
      .sort((a, b) => b.runUs - a.runUs);
    const interferenceUs = interferers.reduce((a, i) => a + i.runUs, 0);
    const victim = threads.get(w.victim)!;
    const rootT = threads.get(root)!;
    const chained = w.chain.length > 2;
    const kind = chained
      ? 'PRIORITY_INVERSION_CHAINED'
      : interferers.length > 0 ? 'PRIORITY_INVERSION_CLASSIC' : 'PRIORITY_INVERSION_BOUNDED';
    if (kind === 'PRIORITY_INVERSION_BOUNDED' && dur < opt.boundedMinUs) continue;

    let severity: Severity;
    if (kind === 'PRIORITY_INVERSION_BOUNDED') severity = inherited ? 'low' : dur >= opt.inversionHighUs ? 'medium' : 'low';
    else if (inherited && interferers.length === 0) severity = 'low'; // PI active, bounded
    else if (dur >= opt.inversionCriticalUs) severity = 'critical';
    else if (dur >= opt.inversionHighUs || chained) severity = 'high';
    else severity = 'medium';

    const detail: InversionDetail = {
      victimTid: w.victim, victimName: victim.name, victimPrio: w.victimPrio,
      ownerTid: root, ownerName: rootT.name,
      ownerPrio: ownerSpans.length ? Math.min(...ownerSpans.map((s) => s.prio)) : rootT.prio,
      chain: w.chain, chainNames: w.chain.map(nameOf), mutexes: w.mutexes,
      interferers, interferenceUs, inherited,
    };
    const chainTxt = w.chain.map((t) => `${nameOf(t)}(p${threads.get(t)!.prio})`).join(' → ');
    const title =
      kind === 'PRIORITY_INVERSION_CHAINED'
        ? `Chained priority inversion: ${victim.name} blocked ${fmtUs(dur)} through ${w.chain.length - 1} locks${inherited ? ' (priority inheritance active)' : ''}`
        : kind === 'PRIORITY_INVERSION_CLASSIC'
          ? `Priority inversion: ${victim.name} (p${w.victimPrio}) blocked ${fmtUs(dur)} on '${w.mutex}'`
          : `Bounded blocking: ${victim.name} waited ${fmtUs(dur)} on '${w.mutex}'${inherited ? ' (priority inheritance active)' : ''}`;
    const why = interferers.length
      ? ` Lock owner ${rootT.name} was pre-empted by medium-priority ${interferers.map((i) => `${i.name}(p${i.prio}) for ${fmtUs(i.runUs)}`).join(' and ')}.`
      : inherited
        ? ' Owner ran at a boosted priority, so no medium-priority thread could pre-empt it.'
        : ' No medium-priority interference observed.';
    anomalies.push({
      id: '', kind, severity, startUs: w.start, endUs: end, durationUs: dur, cpu: cpuHit,
      tids: [...w.chain, ...interferers.map((i) => i.tid)], mutex: w.mutex,
      title, detail: `Lock chain: ${chainTxt} via [${w.mutexes.join(', ')}].${why}`,
      inversion: detail,
    });
  }

  // Starvation -----------------------------------------------------------------
  for (const s of spans) {
    if (s.state !== 'READY') continue;
    const dur = s.end - s.start;
    if (dur < opt.starvationUs) continue;
    const run = new Map<number, number>();
    let lowerRan = false;
    for (const r of spans) {
      if (r.state !== 'RUNNING' || r.cpu !== s.cpu || r.tid === s.tid) continue;
      const ov = Math.min(r.end, s.end) - Math.max(r.start, s.start);
      if (ov <= 0) continue;
      run.set(r.tid, (run.get(r.tid) ?? 0) + ov);
      if (r.prio < s.prio) lowerRan = true;
    }
    const top = [...run.entries()].sort((a, b) => b[1] - a[1])[0];
    const held = holds.filter((h) => h.owner === s.tid && h.to > s.start && h.from < s.end).map((h) => h.mutex);
    const severity: Severity = lowerRan || dur >= opt.starvationUs * 5 ? 'high' : 'medium';
    anomalies.push({
      id: '', kind: 'STARVATION', severity, startUs: s.start, endUs: s.end, durationUs: dur, cpu: s.cpu,
      tids: [s.tid, ...(top ? [top[0]] : [])],
      title: `Starvation: ${s.name} (p${s.prio}) READY ${fmtUs(dur)} on cpu${s.cpu} without running`,
      detail:
        (top ? `cpu${s.cpu} was dominated by ${nameOf(top[0])} (${fmtUs(top[1])}). ` : '') +
        (lowerRan ? 'A LOWER-priority thread ran while this thread was ready — check run-masks / scheduling policy. ' : 'Higher-priority load is monopolising the core. ') +
        (held.length ? `While starved it held mutex ${[...new Set(held)].join(', ')}, which may block other threads.` : ''),
    });
  }

  // ISR budget / latency -----------------------------------------------------
  for (const s of isrSpans) {
    if (s.duration > s.budget) {
      const ratio = s.duration / s.budget;
      anomalies.push({
        id: '', kind: 'ISR_BUDGET_OVERRUN',
        severity: ratio >= 3 ? 'critical' : ratio >= 2 ? 'high' : 'medium',
        startUs: s.start, endUs: s.end, durationUs: s.duration, cpu: s.cpu, tids: [], irq: s.irq,
        title: `ISR budget overrun: irq ${s.irq} ran ${fmtUs(s.duration)} (budget ${fmtUs(s.budget)})`,
        detail: `Handler on cpu${s.cpu} exceeded its budget by ${fmtUs(s.duration - s.budget)} (${ratio.toFixed(1)}×). Move heavy work to an IST via InterruptAttachEvent().`,
      });
    }
    if (s.latency !== undefined && s.latency > opt.isrLatencyBudgetUs) {
      anomalies.push({
        id: '', kind: 'ISR_LATENCY_SPIKE',
        severity: s.latency >= opt.isrLatencyBudgetUs * 2.5 ? 'high' : 'medium',
        startUs: s.raised!, endUs: s.start, durationUs: s.latency, cpu: s.cpu, tids: [], irq: s.irq,
        title: `ISR latency spike: irq ${s.irq} entered ${fmtUs(s.latency)} after assertion (limit ${fmtUs(opt.isrLatencyBudgetUs)})`,
        detail: `Interrupt was masked or pre-empted by another handler on cpu${s.cpu} — look for long critical sections / InterruptDisable() windows.`,
      });
    }
  }

  // IPC bottleneck (one anomaly per server) -------------------------------------
  const byDst = new Map<number, IpcChannelStats[]>();
  for (const c of channels) if (c.count >= 5) byDst.set(c.dst, [...(byDst.get(c.dst) ?? []), c]);
  for (const [dst, chs] of byDst) {
    const bad = chs.filter((c) => c.roundTrip.p95 > opt.ipcBudgetUs);
    if (!bad.length) continue;
    const worst = Math.max(...bad.map((c) => c.roundTrip.p99));
    const p95 = Math.max(...bad.map((c) => c.roundTrip.p95));
    const util = threadStats.find((t) => t.tid === dst)?.utilization ?? 0;
    const sev: Severity = p95 > opt.ipcBudgetUs * 4 ? 'critical' : p95 > opt.ipcBudgetUs * 2 ? 'high' : 'medium';
    const firstTs = Math.min(...[...ipcSamples.values()].filter((c) => c.dst === dst).map((c) => c.ts[0] ?? startUs));
    anomalies.push({
      id: '', kind: 'IPC_BOTTLENECK', severity: sev, startUs: firstTs, endUs: endUs, durationUs: endUs - firstTs,
      tids: [dst, ...bad.map((c) => c.src)],
      title: `IPC bottleneck: ${nameOf(dst)} round-trip p95 ${fmtUs(p95)} (budget ${fmtUs(opt.ipcBudgetUs)})`,
      detail: `${bad.length} client channel(s) exceed budget, worst p99 ${fmtUs(worst)}. Server runs at ${(util * 100).toFixed(0)}% of one core — requests queue behind a single serving thread. Use a thread pool.`,
    });
  }

  anomalies.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || a.startUs - b.startUs);
  anomalies.forEach((a, i) => (a.id = `QTS-${String(i + 1).padStart(3, '0')}`));

  return {
    meta: { startUs, endUs, durationUs, eventCount: events.length, cpus },
    threads: threadStats, cpuStats, spans, isrSpans,
    isr: { byIrq, overall }, ipc: { channels, overall: ipcOverall },
    anomalies, diagnostics, options: opt,
  };
}

function isrStatsFor(list: IsrSpan[], irq: number): IsrStats {
  const lat = list.filter((s) => s.latency !== undefined).map((s) => s.latency!);
  return {
    irq,
    count: list.length,
    latency: distribution(lat),
    duration: distribution(list.map((s) => s.duration))!,
    budget: Math.min(...list.map((s) => s.budget)),
    overruns: list.filter((s) => s.duration > s.budget).length,
  };
}

/** Format microseconds with a sensible unit. */
export function fmtUs(us: number): string {
  if (us >= 1000) return `${(us / 1000).toFixed(us >= 10000 ? 1 : 2)}ms`;
  return `${Math.round(us * 10) / 10}µs`;
}

/** Convenience: parse + analyze raw trace text/CSV/JSON. */
export function analyzeText(input: string, options: Partial<AnalyzerOptions> = {}): AnalysisReport {
  const parsed = parseTrace(input);
  return analyzeTrace(parsed.events, options, parsed.diagnostics);
}
