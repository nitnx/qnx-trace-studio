/**
 * Shared types for the QNX 8.0 trace analysis engine.
 * All timestamps are microseconds (µs) on the trace clock.
 */

export const EVENT_TYPES = [
  'THREAD_READY',
  'THREAD_RUNNING',
  'THREAD_BLOCKED',
  'MUTEX_LOCK',
  'MUTEX_CONTEND',
  'MUTEX_UNLOCK',
  'ISR_ENTER',
  'ISR_EXIT',
  'IPC_SEND_PULSE',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** One kernel event (a decoded tracelogger record). */
export interface KernelEvent {
  ts: number;
  cpu: number;
  type: EventType;
  tid: number; // -1 for ISR events that carry no thread
  name?: string;
  prio?: number; // 0..255
  mutex?: string;
  owner?: number; // owner tid on MUTEX_CONTEND (optional, else tracked)
  irq?: number;
  raised?: number; // ISR_ENTER: time the interrupt line was asserted
  budget?: number; // ISR_ENTER: handler budget in µs
  dst?: number; // IPC_SEND_PULSE destination tid
  seq?: number; // IPC_SEND_PULSE sequence id (request/reply pairing)
  idx: number; // original order, used for stable sort
}

export interface Diagnostic {
  line: number;
  severity: 'error' | 'warning';
  message: string;
  raw?: string;
}

export type TraceFormat = 'text' | 'json' | 'csv';

export interface ParseResult {
  events: KernelEvent[];
  diagnostics: Diagnostic[];
  format: TraceFormat;
}

export type ThreadState = 'READY' | 'RUNNING' | 'BLOCKED';

export interface ThreadSpan {
  tid: number;
  name: string;
  prio: number;
  cpu: number;
  state: ThreadState;
  start: number;
  end: number;
  /** Why a READY span started: wake-up (release), preempted by higher prio, or yield. */
  cause?: 'release' | 'preempted' | 'yield';
  mutex?: string;
}

export interface IsrSpan {
  cpu: number;
  irq: number;
  start: number;
  end: number;
  duration: number;
  raised?: number;
  latency?: number;
  budget: number;
}

export interface Dist {
  n: number;
  min: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface ThreadStats {
  tid: number;
  name: string;
  prio: number; // highest observed
  runUs: number;
  readyUs: number;
  blockedUs: number;
  utilization: number; // runUs / trace window (fraction of one core)
  dispatches: number;
  cpus: number[];
  /** Wake-up -> RUNNING delay (scheduling latency). */
  dispatchLatency?: Dist;
  /** Std-dev of dispatch latency = scheduling jitter (µs). */
  jitterUs: number;
  /** Std-dev of release-to-release interval (µs), needs >= 3 releases. */
  periodJitterUs: number;
  meanPeriodUs: number;
}

export interface CpuStats {
  cpu: number;
  busyUs: number;
  isrUs: number;
  utilization: number;
  isrUtilization: number;
  contextSwitches: number;
}

export interface IsrStats {
  irq: number;
  count: number;
  /** raise -> handler entry. Undefined when the trace carries no `raised=` stamps. */
  latency?: Dist;
  /** handler run time. */
  duration: Dist;
  budget: number;
  overruns: number;
}

export interface IpcChannelStats {
  src: number;
  dst: number;
  srcName: string;
  dstName: string;
  count: number;
  roundTrip: Dist;
  unmatched: number;
}

export type AnomalyKind =
  | 'PRIORITY_INVERSION_CLASSIC'
  | 'PRIORITY_INVERSION_CHAINED'
  | 'PRIORITY_INVERSION_BOUNDED'
  | 'STARVATION'
  | 'ISR_BUDGET_OVERRUN'
  | 'ISR_LATENCY_SPIKE'
  | 'IPC_BOTTLENECK';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface Interferer {
  tid: number;
  name: string;
  prio: number;
  runUs: number;
}

export interface InversionDetail {
  victimTid: number;
  victimName: string;
  victimPrio: number;
  /** Thread that ultimately holds the lock chain. */
  ownerTid: number;
  ownerName: string;
  ownerPrio: number;
  /** victim -> ... -> root owner */
  chain: number[];
  chainNames: string[];
  mutexes: string[];
  interferers: Interferer[];
  interferenceUs: number;
  /** Owner ran with a boosted priority >= victim during the window. */
  inherited: boolean;
}

export interface Anomaly {
  id: string;
  kind: AnomalyKind;
  severity: Severity;
  startUs: number;
  endUs: number;
  durationUs: number;
  cpu?: number;
  tids: number[];
  mutex?: string;
  irq?: number;
  title: string;
  detail: string;
  inversion?: InversionDetail;
}

export interface AnalyzerOptions {
  /** READY-without-running time that flags starvation. */
  starvationUs: number;
  /** Default ISR handler budget (µs). Overridden by `budget=` on ISR_ENTER or isrBudgetByIrq. */
  isrBudgetUs: number;
  isrBudgetByIrq: Record<number, number>;
  /** raise->entry latency considered a spike. */
  isrLatencyBudgetUs: number;
  /** p95 IPC round-trip above this flags a bottleneck. */
  ipcBudgetUs: number;
  /** Blocking shorter than this on a lower-prio owner is ignored. */
  boundedMinUs: number;
  /** Inversion duration thresholds. */
  inversionCriticalUs: number;
  inversionHighUs: number;
}

export interface AnalysisReport {
  meta: {
    startUs: number;
    endUs: number;
    durationUs: number;
    eventCount: number;
    cpus: number[];
  };
  threads: ThreadStats[];
  cpuStats: CpuStats[];
  spans: ThreadSpan[];
  isrSpans: IsrSpan[];
  isr: { byIrq: IsrStats[]; overall?: IsrStats };
  ipc: { channels: IpcChannelStats[]; overall?: Dist };
  anomalies: Anomaly[];
  diagnostics: Diagnostic[];
  options: AnalyzerOptions;
}
