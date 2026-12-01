/**
 * Deterministic synthetic QNX 8.0 kernel traces for the three built-in scenarios.
 * A seeded PRNG (mulberry32) makes every run byte-identical.
 */
import type { EventType, KernelEvent } from './types';
import { toText } from './parser';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Th {
  tid: number;
  name: string;
  prio: number;
}

class TraceBuilder {
  events: KernelEvent[] = [];
  private add(ts: number, cpu: number, type: EventType, extra: Partial<KernelEvent>) {
    this.events.push({ ts: Math.round(ts), cpu, type, tid: -1, idx: this.events.length, ...extra });
  }
  private th(t: Th, prio?: number) {
    return { tid: t.tid, name: t.name, prio: prio ?? t.prio };
  }
  ready(ts: number, cpu: number, t: Th, prio?: number) { this.add(ts, cpu, 'THREAD_READY', this.th(t, prio)); }
  run(ts: number, cpu: number, t: Th, prio?: number) { this.add(ts, cpu, 'THREAD_RUNNING', this.th(t, prio)); }
  block(ts: number, cpu: number, t: Th) { this.add(ts, cpu, 'THREAD_BLOCKED', this.th(t)); }
  wake(ts: number, cpu: number, t: Th, delay = 0) { this.ready(ts, cpu, t); this.run(ts + delay, cpu, t); }
  lock(ts: number, cpu: number, t: Th, mutex: string) { this.add(ts, cpu, 'MUTEX_LOCK', { ...this.th(t), mutex }); }
  unlock(ts: number, cpu: number, t: Th, mutex: string) { this.add(ts, cpu, 'MUTEX_UNLOCK', { ...this.th(t), mutex }); }
  contend(ts: number, cpu: number, t: Th, mutex: string, owner: number) {
    this.add(ts, cpu, 'MUTEX_CONTEND', { ...this.th(t), mutex, owner });
  }
  isr(cpu: number, irq: number, raised: number, enter: number, exit: number, budget: number) {
    this.add(enter, cpu, 'ISR_ENTER', { irq, raised: Math.round(raised), budget });
    this.add(exit, cpu, 'ISR_EXIT', { irq });
  }
  pulse(ts: number, cpu: number, t: Th, dst: number, seq: number) {
    this.add(ts, cpu, 'IPC_SEND_PULSE', { ...this.th(t), dst, seq });
  }
  finish(): KernelEvent[] {
    const sorted = [...this.events].sort((a, b) => a.ts - b.ts || a.idx - b.idx);
    return sorted.map((e, i) => ({ ...e, idx: i }));
  }
}

// ------------------------------------------------------------------------------------------
// 1. Autonomous Braking Priority Inversion
// ------------------------------------------------------------------------------------------
export function brakingTrace(priorityInheritance = false): KernelEvent[] {
  const b = new TraceBuilder();
  const rnd = mulberry32(0xb4a4e);
  const brake: Th = { tid: 101, name: 'brake_ctl', prio: 60 };
  const fusion: Th = { tid: 102, name: 'sensor_fusion', prio: 40 };
  const logger: Th = { tid: 103, name: 'can_logger', prio: 10 };
  const diag: Th = { tid: 104, name: 'diag_comm', prio: 30 };
  const telem: Th = { tid: 105, name: 'telemetry_up', prio: 8 };
  const radar: Th = { tid: 110, name: 'radar_rx', prio: 55 };
  const CAN = 'can_bus_mtx';
  const LOG = 'log_mtx';
  const pi = priorityInheritance;

  // ---- Episode A (t=0..9ms): classic inversion on can_bus_mtx -------------------
  b.wake(0, 0, logger);
  b.lock(100, 0, logger, CAN);
  b.wake(1000, 0, brake, 5); // 100 Hz control loop released: pre-empts logger
  b.contend(1050, 0, brake, CAN, logger.tid);
  b.ready(1200, 0, fusion);
  b.ready(1300, 0, diag);
  b.ready(2000, 0, telem);
  if (!pi) {
    b.run(1050, 0, logger);
    b.run(1200, 0, fusion); // medium-priority work pre-empts the lock owner
    b.block(5200, 0, fusion);
    b.run(5200, 0, diag);
    b.block(7200, 0, diag);
    b.run(7200, 0, logger);
    b.unlock(7400, 0, logger, CAN);
    b.ready(7400, 0, brake);
    b.run(7400, 0, brake);
    b.lock(7400, 0, brake, CAN);
    b.block(8000, 0, brake);
    b.run(8000, 0, logger);
    b.block(9000, 0, logger);
  } else {
    // PTHREAD_PRIO_INHERIT: owner boosted to 60 while brake_ctl waits
    b.run(1050, 0, logger, 60);
    b.unlock(1450, 0, logger, CAN);
    b.ready(1450, 0, logger, 10);
    b.ready(1450, 0, brake);
    b.run(1450, 0, brake);
    b.lock(1450, 0, brake, CAN);
    b.block(2000, 0, brake);
    b.run(2000, 0, fusion);
    b.block(5200, 0, fusion);
    b.run(5200, 0, diag);
    b.block(7200, 0, diag);
    b.run(7200, 0, logger);
    b.block(9000, 0, logger);
  }

  // ---- Episode B (t=20..28ms): chained inversion brake -> sensor_fusion -> can_logger
  b.wake(20000, 0, logger);
  b.lock(20100, 0, logger, LOG);
  b.wake(20200, 0, fusion);
  b.lock(20250, 0, fusion, CAN);
  b.contend(20300, 0, fusion, LOG, logger.tid);
  b.ready(20500, 0, diag);
  if (!pi) {
    b.run(20300, 0, logger);
    b.run(20500, 0, diag);
    b.wake(21000, 0, brake, 5);
    b.contend(21050, 0, brake, CAN, fusion.tid);
    b.run(21050, 0, diag);
    b.block(25000, 0, diag);
    b.run(25000, 0, logger);
    b.unlock(25200, 0, logger, LOG);
    b.ready(25200, 0, fusion);
    b.run(25200, 0, fusion);
    b.lock(25200, 0, fusion, LOG);
    b.unlock(25400, 0, fusion, LOG);
    b.unlock(25500, 0, fusion, CAN);
    b.ready(25500, 0, brake);
    b.run(25500, 0, brake);
    b.lock(25500, 0, brake, CAN);
    b.block(26200, 0, brake);
    b.run(26200, 0, fusion);
    b.block(27000, 0, fusion);
    b.run(27000, 0, logger);
    b.block(28000, 0, logger);
  } else {
    b.run(20300, 0, logger, 40); // boosted by sensor_fusion
    b.wake(21000, 0, brake, 5);
    b.contend(21050, 0, brake, CAN, fusion.tid);
    b.run(21050, 0, logger, 60); // transitive boost through the chain
    b.unlock(21400, 0, logger, LOG);
    b.ready(21400, 0, logger, 10);
    b.ready(21400, 0, fusion, 60);
    b.run(21400, 0, fusion, 60);
    b.lock(21400, 0, fusion, LOG);
    b.unlock(21600, 0, fusion, LOG);
    b.unlock(21700, 0, fusion, CAN);
    b.ready(21700, 0, fusion, 40);
    b.ready(21700, 0, brake);
    b.run(21700, 0, brake);
    b.lock(21700, 0, brake, CAN);
    b.block(22300, 0, brake);
    b.run(22300, 0, fusion);
    b.block(23000, 0, fusion);
    b.run(23000, 0, diag);
    b.block(24500, 0, diag);
    b.run(24500, 0, logger);
    b.block(25000, 0, logger);
  }
  b.run(28000, 0, telem);
  b.block(29000, 0, telem);

  // ---- ordinary 100 Hz cycles without contention
  for (const t of [11000, 31000]) {
    b.wake(t, 0, brake, 4 + Math.floor(rnd() * 6));
    b.block(t + 520, 0, brake);
  }

  // ---- cpu1: radar_rx @ 200 Hz + CAN-RX ISR (irq 34)
  for (let k = 0; k < 7; k++) {
    const t0 = k * 5000;
    const jitter = Math.floor(rnd() * 14);
    b.wake(t0, 1, radar, 12 + jitter);
    b.block(t0 + 12 + jitter + 340, 1, radar);
    const raised = t0 + 2500;
    const lat = 6 + Math.floor(rnd() * 8);
    const dur = k === 3 ? 140 : 18 + Math.floor(rnd() * 14); // one handler blows its 50µs budget
    b.isr(1, 34, raised, raised + lat, raised + lat + dur, 50);
  }
  return b.finish();
}

// ------------------------------------------------------------------------------------------
// 2. Surgical Robot ISR Jitter
// ------------------------------------------------------------------------------------------
export function surgicalTrace(): KernelEvent[] {
  const b = new TraceBuilder();
  const rnd = mulberry32(0x5a1b0);
  const servo: Th = { tid: 201, name: 'servo_loop', prio: 120 };
  const haptic: Th = { tid: 202, name: 'haptic_fb', prio: 100 };
  const ui: Th = { tid: 203, name: 'ui_render', prio: 20 };
  const telem: Th = { tid: 204, name: 'telemetry', prio: 10 };

  const spikeLat: Record<number, number> = { 24: 210, 25: 262, 54: 191 };
  const overrun: Record<number, number> = { 24: 96, 54: 133, 55: 88 };
  const slowDispatch: Record<number, number> = { 12: 158, 13: 187, 27: 243 };

  for (let k = 0; k < 40; k++) {
    // 1 kHz servo loop on cpu0
    const d = slowDispatch[k] ?? 7 + Math.floor(rnd() * 11);
    b.wake(k * 1000, 0, servo, d);
    b.block(k * 1000 + d + 205 + Math.floor(rnd() * 20), 0, servo);
  }
  for (let k = 0; k < 20; k++) {
    // 500 Hz haptic feedback
    const t = k * 2000 + 300;
    const d = 9 + Math.floor(rnd() * 10);
    b.wake(t, 0, haptic, d);
    b.block(t + d + 150, 0, haptic);
  }
  // encoder ISR (irq 40) every 500µs, force-sensor ISR (irq 41) every 2ms
  for (let k = 0; k < 80; k++) {
    const raised = k * 500 + 250;
    const lat = spikeLat[k] ?? 5 + Math.floor(rnd() * 8);
    const dur = overrun[k] ?? 13 + Math.floor(rnd() * 10);
    b.isr(0, 40, raised, raised + lat, raised + lat + dur, 50);
  }
  for (let j = 0; j < 20; j++) {
    const raised = j * 2000 + 1100;
    const lat = 6 + Math.floor(rnd() * 9);
    const dur = j === 7 ? 121 : 28 + Math.floor(rnd() * 14);
    b.isr(0, 41, raised, raised + lat, raised + lat + dur, 60);
  }
  // cpu1 housekeeping
  b.wake(0, 1, ui, 20);
  b.block(3000, 1, ui);
  b.wake(16000, 1, ui, 22);
  b.block(19500, 1, ui);
  b.wake(1000, 1, telem, 15);
  b.block(1800, 1, telem);
  b.wake(24000, 1, telem, 15);
  b.block(26100, 1, telem);
  // closing marker so the trace spans the full 40 ms
  b.wake(39990, 1, telem, 5);
  b.block(40000, 1, telem);
  return b.finish();
}

// ------------------------------------------------------------------------------------------
// 3. Multi-Core IPC Bottleneck
// ------------------------------------------------------------------------------------------
export function ipcTrace(): KernelEvent[] {
  const b = new TraceBuilder();
  const rnd = mulberry32(0x1bc0de);
  const server: Th = { tid: 330, name: 'nav_server', prio: 50 };
  const clients: { th: Th; cpu: number; think: number; next: number }[] = [
    { th: { tid: 301, name: 'cam_fusion', prio: 80 }, cpu: 0, think: 250, next: 500 },
    { th: { tid: 302, name: 'lidar_proc', prio: 75 }, cpu: 1, think: 310, next: 620 },
    { th: { tid: 303, name: 'path_plan', prio: 70 }, cpu: 2, think: 280, next: 740 },
  ];
  const SERVER_CPU = 3;
  const END = 60000;
  let seq = 1;
  let serverFree = 0;
  const services: { start: number; done: number }[] = [];
  const waiting = new Set<number>();

  for (;;) {
    const c = clients.filter((x) => !waiting.has(x.th.tid)).sort((a, z) => a.next - z.next)[0];
    if (!c || c.next > END) break;
    const t = c.next;
    const s = seq++;
    b.ready(t - 30, c.cpu, c.th);
    b.run(t - 20, c.cpu, c.th);
    b.pulse(t, c.cpu, c.th, server.tid, s);
    b.block(t + 15, c.cpu, c.th);
    const start = Math.max(t + 12, serverFree); // pulse delivery ~12µs
    const done = start + 720 + Math.floor(rnd() * 80);
    serverFree = done;
    services.push({ start, done });
    b.pulse(done, SERVER_CPU, server, c.th.tid, s);
    b.ready(done + 8, c.cpu, c.th);
    b.run(done + 14, c.cpu, c.th);
    b.block(done + 104, c.cpu, c.th);
    c.next = done + c.think + Math.floor(rnd() * 40);
  }
  // server RUNNING / BLOCKED groups
  let g = { ...services[0] };
  const flush = () => {
    b.ready(g.start - 8, SERVER_CPU, server);
    b.run(g.start, SERVER_CPU, server);
    b.block(g.done, SERVER_CPU, server);
  };
  for (const sv of services.slice(1)) {
    if (sv.start - g.done < 20) g.done = sv.done;
    else {
      flush();
      g = { ...sv };
    }
  }
  flush();
  return b.finish();
}

export interface Scenario {
  id: string;
  title: string;
  subtitle: string;
  blurb: string;
  build: (opts?: { fixed?: boolean }) => KernelEvent[];
  supportsFix?: boolean;
}

export const SCENARIOS: Scenario[] = [
  {
    id: 'braking',
    title: 'Autonomous Braking Priority Inversion',
    subtitle: '2 cores · 6 threads · 2 mutexes',
    blurb:
      'A 100 Hz brake_ctl (p60) waits on can_bus_mtx held by can_logger (p10) while sensor_fusion (p40) and diag_comm (p30) pre-empt the owner — then a chained variant brake_ctl → sensor_fusion → can_logger.',
    build: (o) => brakingTrace(!!o?.fixed),
    supportsFix: true,
  },
  {
    id: 'surgical',
    title: 'Surgical Robot ISR Jitter',
    subtitle: '2 cores · 1 kHz servo loop · 2 IRQs',
    blurb:
      'A 1 kHz servo_loop (p120) shares cpu0 with an encoder ISR (irq 40) and a force-sensor ISR (irq 41). A few handlers overrun their budget and interrupt latency spikes past 200µs, pushing servo dispatch jitter.',
    build: () => surgicalTrace(),
  },
  {
    id: 'ipc',
    title: 'Multi-Core IPC Bottleneck',
    subtitle: '4 cores · 3 clients → 1 server',
    blurb:
      'cam_fusion, lidar_proc and path_plan on cores 0–2 call a single-threaded nav_server on core 3. The server saturates and pulse round-trip latency grows far beyond its unloaded cost.',
    build: () => ipcTrace(),
  },
];

export function scenarioText(id: string, fixed = false): string {
  const sc = SCENARIOS.find((s) => s.id === id);
  if (!sc) throw new Error(`unknown scenario '${id}' (available: ${SCENARIOS.map((s) => s.id).join(', ')})`);
  return toText(sc.build({ fixed }));
}
