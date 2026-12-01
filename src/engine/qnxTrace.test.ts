import { describe, expect, it } from 'vitest';
import {
  analyzeText, analyzeTrace, distribution, generateFixPatches, generateInstrumentation, parseTrace,
  percentile, renderUnifiedDiff, stddev, toCsv, toJson, toText,
} from './qnxTrace';
import { renderJsonPostmortem, renderMarkdownPostmortem, renderTextReport } from './report';
import { brakingTrace, ipcTrace, SCENARIOS, scenarioText, surgicalTrace } from './scenarios';

const t = (...lines: string[]) => lines.join('\n') + '\n';

const CLASSIC = t(
  '0 cpu0 THREAD_RUNNING tid=1 name=low prio=10',
  '10 cpu0 MUTEX_LOCK tid=1 name=low prio=10 mutex=m',
  '100 cpu0 THREAD_RUNNING tid=3 name=high prio=60',
  '110 cpu0 MUTEX_CONTEND tid=3 name=high prio=60 mutex=m',
  '110 cpu0 THREAD_RUNNING tid=1 name=low prio=10',
  '200 cpu0 THREAD_RUNNING tid=2 name=mid prio=30',
  '1200 cpu0 THREAD_BLOCKED tid=2 name=mid prio=30',
  '1200 cpu0 THREAD_RUNNING tid=1 name=low prio=10',
  '1300 cpu0 MUTEX_UNLOCK tid=1 name=low prio=10 mutex=m',
  '1300 cpu0 THREAD_RUNNING tid=3 name=high prio=60',
  '1300 cpu0 MUTEX_LOCK tid=3 name=high prio=60 mutex=m',
  '1400 cpu0 THREAD_BLOCKED tid=3 name=high prio=60',
);

describe('parser & malformed trace handling', () => {
  it('parses tracelogger-style text with all event types', () => {
    const r = parseTrace(t(
      '5 cpu1 THREAD_READY tid=7 name=a prio=20',
      '6 cpu1 THREAD_RUNNING tid=7 name=a prio=20',
      '7 cpu1 MUTEX_LOCK tid=7 mutex=x',
      '8 cpu1 MUTEX_CONTEND tid=8 mutex=x owner=7 prio=30',
      '9 cpu1 ISR_ENTER irq=33 raised=8 budget=40',
      '10 cpu1 ISR_EXIT irq=33',
      '11 cpu1 IPC_SEND_PULSE tid=7 dst=8 seq=1',
    ));
    expect(r.format).toBe('text');
    expect(r.events).toHaveLength(7);
    expect(r.diagnostics).toEqual([]);
    expect(r.events[4]).toMatchObject({ type: 'ISR_ENTER', irq: 33, raised: 8, budget: 40, tid: -1 });
  });

  it('skips malformed records with diagnostics and never throws', () => {
    const r = parseTrace(t(
      '10 cpu0 THREAD_RUNNING tid=1 name=ok prio=10',
      'garbage',
      'abc cpu0 THREAD_READY tid=1 prio=1',
      '20 cpuX THREAD_READY tid=1 prio=1',
      '20 cpu0 NOT_AN_EVENT tid=1',
      '30 cpu0 THREAD_READY tid=1 prio=300',
      '30 cpu0 MUTEX_LOCK tid=1 prio=5',
      '40 cpu0 THREAD_READY tid=1 prio',
      '50 cpu0 ISR_ENTER',
      '60 cpu0 THREAD_BLOCKED tid=1 name=ok prio=10',
    ));
    expect(r.events.map((e) => e.ts)).toEqual([10, 60]);
    const errs = r.diagnostics.filter((d) => d.severity === 'error');
    expect(errs.length).toBe(8);
    expect(errs.map((e) => e.message).join('|')).toMatch(/out of range 0-255/);
    expect(() => analyzeTrace(r.events, {}, r.diagnostics)).not.toThrow();
  });

  it('handles empty, binary-ish and invalid JSON input gracefully', () => {
    expect(parseTrace('').events).toHaveLength(0);
    expect(parseTrace('   \n  ').diagnostics[0].message).toMatch(/empty/);
    const bad = parseTrace('{"events": [1, {"ts": 1}');
    expect(bad.events).toHaveLength(0);
    expect(bad.diagnostics[0].message).toMatch(/invalid JSON/);
    const notArr = parseTrace('{"foo": 1}');
    expect(notArr.diagnostics[0].message).toMatch(/events/);
    const rep = analyzeText('\u0000\u0001 not a trace');
    expect(rep.anomalies).toEqual([]);
    expect(rep.meta.eventCount).toBe(0);
  });

  it('re-sorts out-of-order events and warns; reports orphan ISR_EXIT', () => {
    const r = parseTrace(t('50 cpu0 ISR_EXIT irq=1', '10 cpu0 THREAD_RUNNING tid=1 prio=5'));
    expect(r.events.map((e) => e.ts)).toEqual([10, 50]);
    expect(r.diagnostics.some((d) => /out of timestamp order/.test(d.message))).toBe(true);
    const rep = analyzeTrace(r.events, {}, r.diagnostics);
    expect(rep.diagnostics.some((d) => /without matching ISR_ENTER/.test(d.message))).toBe(true);
  });

  it('text, CSV and JSON encodings give identical analyses', () => {
    const ev = brakingTrace(false);
    const a = analyzeText(toText(ev));
    const b = analyzeText(toCsv(ev));
    const c = analyzeText(toJson(ev));
    expect(parseTrace(toCsv(ev)).format).toBe('csv');
    expect(parseTrace(toJson(ev)).format).toBe('json');
    expect(b.anomalies.map((x) => x.title)).toEqual(a.anomalies.map((x) => x.title));
    expect(c.anomalies.map((x) => x.title)).toEqual(a.anomalies.map((x) => x.title));
    expect(a.diagnostics).toEqual([]);
  });
});

describe('statistics', () => {
  it('computes nearest-rank percentiles', () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(v, 50)).toBe(50);
    expect(percentile(v, 95)).toBe(95);
    expect(percentile(v, 99)).toBe(99);
    expect(percentile([7], 99)).toBe(7);
    expect(distribution([])).toBeUndefined();
    expect(stddev([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2, 10);
  });

  it('derives ISR latency p50/p95/p99 from assert→entry stamps', () => {
    const lines: string[] = [];
    for (let i = 1; i <= 100; i++) {
      const raised = i * 1000;
      lines.push(`${raised + i} cpu0 ISR_ENTER irq=40 raised=${raised}`, `${raised + i + 10} cpu0 ISR_EXIT irq=40`);
    }
    const r = analyzeText(t(...lines));
    const s = r.isr.byIrq[0];
    expect(s.count).toBe(100);
    expect(s.latency).toMatchObject({ n: 100, p50: 50, p95: 95, p99: 99, max: 100, min: 1 });
    expect(s.duration.p99).toBe(10);
    expect(r.cpuStats[0].isrUs).toBe(1000);
  });
});

describe('scheduling statistics (multi-core)', () => {
  const TRACE = t(
    '0 cpu0 THREAD_READY tid=1 name=a prio=50',
    '0 cpu0 THREAD_RUNNING tid=1 name=a prio=50',
    '400 cpu0 THREAD_BLOCKED tid=1 name=a prio=50',
    '0 cpu1 THREAD_READY tid=2 name=b prio=20',
    '100 cpu1 THREAD_RUNNING tid=2 name=b prio=20',
    '600 cpu1 THREAD_BLOCKED tid=2 name=b prio=20',
    '1000 cpu0 THREAD_READY tid=1 name=a prio=50',
    '1010 cpu0 THREAD_RUNNING tid=1 name=a prio=50',
    '1410 cpu0 THREAD_BLOCKED tid=1 name=a prio=50',
    '2000 cpu0 THREAD_READY tid=1 name=a prio=50',
    '2030 cpu0 THREAD_RUNNING tid=1 name=a prio=50',
    '2430 cpu0 THREAD_BLOCKED tid=1 name=a prio=50',
  );
  const r = analyzeText(TRACE);

  it('computes per-thread utilisation and per-core busy time', () => {
    const a = r.threads.find((x) => x.name === 'a')!;
    const b = r.threads.find((x) => x.name === 'b')!;
    expect(r.meta.durationUs).toBe(2430);
    expect(a.runUs).toBe(1200);
    expect(a.utilization).toBeCloseTo(1200 / 2430, 6);
    expect(b.runUs).toBe(500);
    expect(r.cpuStats.map((c) => c.busyUs)).toEqual([1200, 500]);
    expect(r.threads[0].name).toBe('a'); // sorted by priority
  });

  it('computes dispatch latency jitter and period jitter', () => {
    const a = r.threads.find((x) => x.name === 'a')!;
    expect(a.dispatchLatency).toMatchObject({ n: 3, min: 0, max: 30, p50: 10 });
    expect(a.jitterUs).toBeCloseTo(stddev([0, 10, 30]), 9);
    expect(a.meanPeriodUs).toBe(1000);
    expect(a.periodJitterUs).toBe(0);
    expect(a.cpus).toEqual([0]);
  });
});

describe('priority inversion detection', () => {
  it('detects classic inversion with the medium-priority interferer', () => {
    const r = analyzeText(CLASSIC);
    const inv = r.anomalies.filter((a) => a.kind.startsWith('PRIORITY_INVERSION'));
    expect(inv).toHaveLength(1);
    const a = inv[0];
    expect(a.kind).toBe('PRIORITY_INVERSION_CLASSIC');
    expect(a.startUs).toBe(110);
    expect(a.endUs).toBe(1300);
    expect(a.durationUs).toBe(1190);
    expect(a.severity).toBe('high');
    expect(a.mutex).toBe('m');
    expect(a.inversion).toMatchObject({ victimName: 'high', ownerName: 'low', interferenceUs: 1000, inherited: false });
    expect(a.inversion!.interferers).toEqual([{ tid: 2, name: 'mid', prio: 30, runUs: 1000 }]);
  });

  it('does not flag contention on a lower-priority waiter or without interference below threshold', () => {
    const r = analyzeText(t(
      '0 cpu0 THREAD_RUNNING tid=1 name=hi prio=60',
      '5 cpu0 MUTEX_LOCK tid=1 name=hi prio=60 mutex=m',
      '10 cpu0 THREAD_RUNNING tid=2 name=lo prio=10',
      '12 cpu0 MUTEX_CONTEND tid=2 name=lo prio=10 mutex=m',
      '12 cpu0 THREAD_RUNNING tid=1 name=hi prio=60',
      '50 cpu0 MUTEX_UNLOCK tid=1 mutex=m name=hi prio=60',
      '50 cpu0 MUTEX_LOCK tid=2 name=lo prio=10 mutex=m',
    ));
    expect(r.anomalies.filter((a) => a.kind.startsWith('PRIORITY_INVERSION'))).toHaveLength(0);
  });

  it('only counts interferers on the owner core and between owner and victim priority', () => {
    // medium thread runs on cpu1 while owner is READY on cpu0 -> cannot be the interferer
    const r = analyzeText(CLASSIC.replace('200 cpu0 THREAD_RUNNING tid=2', '200 cpu1 THREAD_RUNNING tid=2').replace('1200 cpu0 THREAD_BLOCKED tid=2', '1200 cpu1 THREAD_BLOCKED tid=2'));
    const a = r.anomalies.find((x) => x.kind.startsWith('PRIORITY_INVERSION'));
    expect(a?.kind).toBe('PRIORITY_INVERSION_BOUNDED');
  });

  it('detects chained inversion across two mutexes in the braking scenario', () => {
    const r = analyzeTrace(brakingTrace(false));
    const chained = r.anomalies.find((a) => a.kind === 'PRIORITY_INVERSION_CHAINED')!;
    expect(chained).toBeDefined();
    expect(chained.inversion!.chainNames).toEqual(['brake_ctl', 'sensor_fusion', 'can_logger']);
    expect(chained.inversion!.mutexes).toEqual(['can_bus_mtx', 'log_mtx']);
    expect(chained.inversion!.interferers[0].name).toBe('diag_comm');
    expect(chained.severity).toBe('critical');
    const classic = r.anomalies.find((a) => a.kind === 'PRIORITY_INVERSION_CLASSIC' && a.mutex === 'can_bus_mtx')!;
    expect(classic.durationUs).toBe(6350);
    expect(classic.inversion!.interferers.map((i) => i.name).sort()).toEqual(['diag_comm', 'sensor_fusion']);
  });

  it('PTHREAD_PRIO_INHERIT variant has no unbounded inversion (owner boost observed)', () => {
    const r = analyzeTrace(brakingTrace(true));
    expect(r.anomalies.some((a) => a.kind === 'PRIORITY_INVERSION_CLASSIC')).toBe(false);
    const inv = r.anomalies.filter((a) => a.inversion);
    expect(inv.length).toBeGreaterThan(0);
    expect(inv.every((a) => a.inversion!.inherited && a.severity === 'low')).toBe(true);
    const before = analyzeTrace(brakingTrace(false)).anomalies.find((a) => a.mutex === 'can_bus_mtx')!;
    const after = inv.find((a) => a.mutex === 'can_bus_mtx')!;
    expect(after.durationUs).toBeLessThan(before.durationUs / 10);
  });
});

describe('starvation, ISR budget and IPC', () => {
  it('detects starvation and the culprit thread', () => {
    const r = analyzeText(t(
      '0 cpu0 THREAD_READY tid=1 name=victim prio=5',
      '0 cpu0 THREAD_READY tid=2 name=hog prio=50',
      '0 cpu0 THREAD_RUNNING tid=2 name=hog prio=50',
      '9000 cpu0 THREAD_BLOCKED tid=2 name=hog prio=50',
      '9000 cpu0 THREAD_RUNNING tid=1 name=victim prio=5',
      '9100 cpu0 THREAD_BLOCKED tid=1 name=victim prio=5',
    ));
    const s = r.anomalies.find((a) => a.kind === 'STARVATION')!;
    expect(s.durationUs).toBe(9000);
    expect(s.tids).toEqual([1, 2]);
    expect(s.detail).toMatch(/hog/);
  });

  it('flags ISR budget overruns using per-event, per-irq and default budgets', () => {
    const r = analyzeText(t(
      '100 cpu0 ISR_ENTER irq=5 raised=95',
      '170 cpu0 ISR_EXIT irq=5', // 70 > default 50 -> overrun
      '300 cpu0 ISR_ENTER irq=6 budget=100',
      '370 cpu0 ISR_EXIT irq=6', // 70 <= 100 -> ok
      '500 cpu0 ISR_ENTER irq=7',
      '580 cpu0 ISR_EXIT irq=7', // per-irq budget 90 -> ok
      '700 cpu0 ISR_ENTER irq=5 raised=300',
      '720 cpu0 ISR_EXIT irq=5', // latency 400 -> spike
    ), { isrBudgetByIrq: { 7: 90 } });
    const over = r.anomalies.filter((a) => a.kind === 'ISR_BUDGET_OVERRUN');
    expect(over.map((a) => a.irq)).toEqual([5]);
    expect(over[0].durationUs).toBe(70);
    expect(r.anomalies.filter((a) => a.kind === 'ISR_LATENCY_SPIKE')).toHaveLength(1);
    expect(r.isr.byIrq.find((s) => s.irq === 5)!.overruns).toBe(1);
  });

  it('splits a running thread around an ISR and excludes ISR time from its runtime', () => {
    const r = analyzeText(t(
      '0 cpu0 THREAD_RUNNING tid=1 name=a prio=10',
      '100 cpu0 ISR_ENTER irq=1',
      '150 cpu0 ISR_EXIT irq=1',
      '400 cpu0 THREAD_BLOCKED tid=1 name=a prio=10',
    ));
    expect(r.threads[0].runUs).toBe(350);
    expect(r.cpuStats[0].isrUs).toBe(50);
  });

  it('pairs IPC pulses into round trips and flags a saturated server', () => {
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) {
      lines.push(
        `${i * 3000} cpu0 IPC_SEND_PULSE tid=1 name=cli prio=10 dst=2 seq=${i}`,
        `${i * 3000 + 1500} cpu1 IPC_SEND_PULSE tid=2 name=srv prio=10 dst=1 seq=${i}`,
      );
    }
    const r = analyzeText(t(...lines));
    expect(r.ipc.channels).toHaveLength(1);
    expect(r.ipc.channels[0].roundTrip).toMatchObject({ n: 20, p50: 1500, p95: 1500, p99: 1500 });
    expect(r.anomalies.some((a) => a.kind === 'IPC_BOTTLENECK')).toBe(true);
    expect(analyzeText(t(...lines), { ipcBudgetUs: 5000 }).anomalies).toHaveLength(0);
  });
});

describe('scenarios, codegen and reports', () => {
  it('scenarios are deterministic and produce their headline anomalies', () => {
    for (const s of SCENARIOS) expect(scenarioText(s.id)).toBe(scenarioText(s.id));
    expect(analyzeTrace(surgicalTrace()).anomalies.some((a) => a.kind === 'ISR_BUDGET_OVERRUN')).toBe(true);
    expect(analyzeTrace(surgicalTrace()).anomalies.some((a) => a.kind === 'ISR_LATENCY_SPIKE')).toBe(true);
    const ipc = analyzeTrace(ipcTrace());
    expect(ipc.anomalies.some((a) => a.kind === 'IPC_BOTTLENECK')).toBe(true);
    expect(ipc.meta.cpus).toEqual([0, 1, 2, 3]);
    expect(() => scenarioText('nope')).toThrow(/unknown scenario/);
  });

  it('generates QNX 8.0 C instrumentation and a PRIO_INHERIT fix diff', () => {
    const r = analyzeTrace(brakingTrace(false));
    const c = generateInstrumentation(r);
    expect(c).toContain('#include <sys/trace.h>');
    expect(c).toContain('TraceEvent(_NTO_TRACE_INSERTSUSEREVENT');
    expect(c).toContain('pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT)');
    expect(c).toContain('QTS_MUTEX_CAN_BUS_MTX');
    expect(c).toContain('MsgSendPulse');
    const patches = generateFixPatches(r);
    expect(patches.map((p) => p.id)).toEqual(expect.arrayContaining(['fix-pi-can_bus_mtx', 'fix-pi-log_mtx', 'fix-isr-34']));
    const diff = renderUnifiedDiff(patches);
    expect(diff).toMatch(/^\+.*pthread_mutexattr_setprotocol\(&attr, PTHREAD_PRIO_INHERIT\)/m);
    expect(diff).toMatch(/^-.*pthread_mutex_init\(&can_bus_mtx, NULL\)/m);
    expect(generateFixPatches(analyzeTrace(brakingTrace(true))).some((p) => p.id.startsWith('fix-pi-'))).toBe(false);
  });

  it('renders text, markdown and JSON postmortems', () => {
    const r = analyzeTrace(ipcTrace());
    expect(renderTextReport(r)).toContain('IPC_BOTTLENECK');
    expect(renderMarkdownPostmortem(r, 'ipc')).toContain('# Postmortem — ipc');
    const j = JSON.parse(renderJsonPostmortem(r, 'ipc'));
    expect(j.target).toBe('QNX SDP 8.0');
    expect(j.anomalies.length).toBe(r.anomalies.length);
  });
});
