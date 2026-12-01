/**
 * QNX SDP 8.0 C code generation:
 *   - generateInstrumentation(): ready-to-compile <sys/trace.h> user-event instrumentation
 *   - generateFixPatches():      before/after patches (PTHREAD_PRIO_INHERIT, IST split, thread pool, run-mask)
 *   - renderUnifiedDiff():       unified diff text of the patches
 */
import type { AnalysisReport, Anomaly } from './types';

export interface DiffRow {
  op: ' ' | '+' | '-';
  text: string;
}

export interface FixPatch {
  id: string;
  anomalyIds: string[];
  title: string;
  file: string;
  rationale: string;
  before: string;
  after: string;
  rows: DiffRow[];
}

/** Sanitise a trace name into a C identifier. */
export function cIdent(name: string): string {
  const s = name.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[0-9]/.test(s) ? `_${s}` : s || '_unnamed';
}

/** Line diff via longest-common-subsequence. */
export function diffLines(before: string, after: string): DiffRow[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) rows.push({ op: ' ', text: a[i++] }), j++;
    else if (dp[i + 1][j] >= dp[i][j + 1]) rows.push({ op: '-', text: a[i++] });
    else rows.push({ op: '+', text: b[j++] });
  }
  while (i < a.length) rows.push({ op: '-', text: a[i++] });
  while (j < b.length) rows.push({ op: '+', text: b[j++] });
  return rows;
}

export function renderUnifiedDiff(patches: FixPatch[]): string {
  return patches
    .map((p) => {
      const old = p.rows.filter((r) => r.op !== '+').length;
      const neu = p.rows.filter((r) => r.op !== '-').length;
      return [
        `--- a/${p.file}`,
        `+++ b/${p.file}`,
        `@@ -1,${old} +1,${neu} @@ ${p.title}`,
        ...p.rows.map((r) => `${r.op}${r.text}`),
      ].join('\n');
    })
    .join('\n\n');
}

function patch(id: string, anomalies: Anomaly[], title: string, file: string, rationale: string, before: string, after: string): FixPatch {
  return { id, anomalyIds: anomalies.map((a) => a.id), title, file, rationale, before, after, rows: diffLines(before, after) };
}

export function generateFixPatches(report: AnalysisReport): FixPatch[] {
  const out: FixPatch[] = [];
  const an = report.anomalies;

  // 1. Priority inversion -> PTHREAD_PRIO_INHERIT on every mutex in the lock chain
  const mutexAnoms = new Map<string, Anomaly[]>();
  for (const a of an) {
    if (!a.inversion || a.inversion.inherited) continue;
    for (const m of a.inversion.mutexes) mutexAnoms.set(m, [...(mutexAnoms.get(m) ?? []), a]);
  }
  for (const [m, list] of mutexAnoms) {
    const id = cIdent(m);
    const chained = list.some((a) => a.kind === 'PRIORITY_INVERSION_CHAINED');
    out.push(
      patch(
        `fix-pi-${id}`, list,
        `Enable priority inheritance on ${m}`,
        `src/${id}_init.c`,
        chained
          ? 'Part of a lock chain. QNX applies priority inheritance transitively, so every mutex in the chain must use PTHREAD_PRIO_INHERIT — one plain mutex re-opens the inversion.'
          : 'A low-priority owner was pre-empted by medium-priority threads while a high-priority thread waited. PTHREAD_PRIO_INHERIT boosts the owner to the highest waiter priority for the duration of the critical section.',
        [
          '#include <pthread.h>',
          '',
          `static pthread_mutex_t ${id};`,
          '',
          `int ${id}_init(void)`,
          '{',
          `    return pthread_mutex_init(&${id}, NULL);`,
          '}',
        ].join('\n'),
        [
          '#include <errno.h>',
          '#include <pthread.h>',
          '',
          `static pthread_mutex_t ${id};`,
          '',
          `int ${id}_init(void)`,
          '{',
          '    pthread_mutexattr_t attr;',
          '    int rc = pthread_mutexattr_init(&attr);',
          '    if (rc != EOK) return rc;',
          '    /* owner inherits the priority of its highest-priority waiter */',
          '    rc = pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT);',
          `    if (rc == EOK) rc = pthread_mutex_init(&${id}, &attr);`,
          '    pthread_mutexattr_destroy(&attr);',
          '    return rc;',
          '}',
        ].join('\n'),
      ),
    );
  }

  // 2. ISR overrun -> minimal handler + IST
  const isrAnoms = new Map<number, Anomaly[]>();
  for (const a of an) if (a.kind === 'ISR_BUDGET_OVERRUN' && a.irq !== undefined) isrAnoms.set(a.irq, [...(isrAnoms.get(a.irq) ?? []), a]);
  for (const [irq, list] of isrAnoms) {
    out.push(
      patch(
        `fix-isr-${irq}`, list,
        `Move irq ${irq} work out of the ISR into an IST`,
        `src/irq${irq}_driver.c`,
        `${list.length} handler run(s) exceeded the ISR budget. Keep the kernel-mode handler to a few instructions: attach with InterruptAttachEvent() and do the processing in a high-priority interrupt service thread.`,
        [
          `static const struct sigevent *irq${irq}_isr(void *area, int id)`,
          '{',
          `    process_samples_and_filter(area);   /* long: blocks lower-priority interrupts */`,
          '    return NULL;',
          '}',
          '',
          `id = InterruptAttach(IRQ${irq}, irq${irq}_isr, &ctx, sizeof(ctx), 0);`,
        ].join('\n'),
        [
          `static void *irq${irq}_ist(void *arg)`,
          '{',
          '    struct sigevent ev;',
          '    SIGEV_INTR_INIT(&ev);',
          '    ThreadCtl(_NTO_TCTL_IO, 0);',
          `    int id = InterruptAttachEvent(IRQ${irq}, &ev, _NTO_INTR_FLAGS_TRK_MSK);`,
          '    for (;;) {',
          '        InterruptWait(0, NULL);',
          '        process_samples_and_filter(arg);   /* now pre-emptible by priority */',
          '        InterruptUnmask(IRQ' + irq + ', id);',
          '    }',
          '    return NULL;',
          '}',
        ].join('\n'),
      ),
    );
  }

  // 3. IPC bottleneck -> dispatch thread pool
  for (const a of an.filter((x) => x.kind === 'IPC_BOTTLENECK')) {
    const server = report.threads.find((t) => t.tid === a.tids[0]);
    const sid = cIdent(server?.name ?? 'server');
    out.push(
      patch(
        `fix-ipc-${sid}`, [a],
        `Serve ${server?.name ?? 'server'} requests from a thread pool`,
        `src/${sid}_main.c`,
        'A single serving thread serialises every client request. A dispatch thread pool lets requests from different cores be served in parallel (QNX server threads inherit the client priority).',
        [
          'int chid = ChannelCreate(0);',
          'for (;;) {',
          '    int rcvid = MsgReceive(chid, &msg, sizeof(msg), &info);',
          '    handle_request(rcvid, &msg);',
          '    MsgReply(rcvid, EOK, &reply, sizeof(reply));',
          '}',
        ].join('\n'),
        [
          'dispatch_t *dpp = dispatch_create();',
          'thread_pool_attr_t tattr;',
          'memset(&tattr, 0, sizeof(tattr));',
          'tattr.handle        = dpp;',
          'tattr.context_alloc = dispatch_context_alloc;',
          'tattr.context_free  = dispatch_context_free;',
          'tattr.block_func   = dispatch_block;',
          'tattr.unblock_func = dispatch_unblock;',
          'tattr.handler_func = dispatch_handler;',
          'tattr.lo_water     = 2;',
          'tattr.hi_water     = 4;',
          'tattr.increment    = 1;',
          'tattr.maximum      = 8;',
          'thread_pool_t *tpp = thread_pool_create(&tattr, POOL_FLAG_EXIT_SELF);',
          'thread_pool_start(tpp);',
        ].join('\n'),
      ),
    );
  }

  // 4. Starvation -> dedicate a core to the hog
  const seen = new Set<number>();
  for (const a of an.filter((x) => x.kind === 'STARVATION')) {
    const hog = report.threads.find((t) => t.tid === a.tids[1]);
    if (!hog || seen.has(hog.tid)) continue;
    seen.add(hog.tid);
    const hid = cIdent(hog.name);
    out.push(
      patch(
        `fix-starve-${hid}`, [a],
        `Pin ${hog.name} to a dedicated core`,
        `src/${hid}_thread.c`,
        `${hog.name} monopolised cpu${a.cpu ?? 0} while lower-priority work waited. Restrict it with a run-mask (or give it a bounded budget) so the other core stays schedulable.`,
        [`static void *${hid}_main(void *arg)`, '{', '    for (;;) crunch();', '}'].join('\n'),
        [
          `static void *${hid}_main(void *arg)`,
          '{',
          '    /* run only on the last core; bit N == cpu N */',
          '    ThreadCtl(_NTO_TCTL_RUNMASK, (void *)(uintptr_t)(1u << (_syspage_ptr->num_cpu - 1)));',
          '    for (;;) crunch();',
          '}',
        ].join('\n'),
      ),
    );
  }

  return out;
}

/** Ready-to-compile QNX 8.0 instrumentation using <sys/trace.h> TraceEvent() user events. */
export function generateInstrumentation(report: AnalysisReport): string {
  const mutexes = [...new Set(report.anomalies.flatMap((a) => a.inversion?.mutexes ?? []))];
  const irqs = [...new Set(report.isr.byIrq.map((s) => s.irq))];
  const defaultBudget = report.options.isrBudgetUs;
  const lines: string[] = [];
  const L = (s = '') => lines.push(s);

  L('/*');
  L(' * qts_instr.c — generated by QNXTraceStudio for QNX SDP 8.0');
  L(' *');
  L(' * Build (cross-compile on a Linux host):');
  L(' *   qcc -Vgcc_ntoaarch64le -Wall -O2 -DQTS_DEMO_MAIN -o qts_instr qts_instr.c');
  L(' *   qcc -Vgcc_ntox86_64    -Wall -O2 -DQTS_DEMO_MAIN -o qts_instr qts_instr.c');
  L(' * Capture on target:');
  L(' *   tracelogger -s 5 -f /tmp/trace.kev && traceprinter /tmp/trace.kev > trace.txt');
  L(' */');
  L('#include <errno.h>');
  L('#include <inttypes.h>');
  L('#include <pthread.h>');
  L('#include <sched.h>');
  L('#include <stdint.h>');
  L('#include <stdio.h>');
  L('#include <stdlib.h>');
  L('#include <sys/neutrino.h>');
  L('#include <sys/syspage.h>');
  L('#include <sys/trace.h>');
  L();
  L('/* ---- user event codes (class _NTO_TRACE_USER) ---------------------------- */');
  L('#define QTS_EV_MUTEX_WAIT   (_NTO_TRACE_USERFIRST + 1)  /* data: mutex id, tid  */');
  L('#define QTS_EV_MUTEX_HELD   (_NTO_TRACE_USERFIRST + 2)  /* data: mutex id, tid  */');
  L('#define QTS_EV_MUTEX_FREE   (_NTO_TRACE_USERFIRST + 3)  /* data: mutex id, tid  */');
  L('#define QTS_EV_IST_BEGIN    (_NTO_TRACE_USERFIRST + 4)  /* data: irq, cycles lo */');
  L('#define QTS_EV_IST_END      (_NTO_TRACE_USERFIRST + 5)  /* data: irq, elapsed µs*/');
  L('#define QTS_EV_PULSE_TX     (_NTO_TRACE_USERFIRST + 6)  /* data: seq, coid      */');
  L();
  L('/* ---- budgets taken from the analysed trace ------------------------------- */');
  L(`#define QTS_ISR_BUDGET_US_DEFAULT ${defaultBudget}u`);
  for (const irq of irqs) {
    const s = report.isr.byIrq.find((x) => x.irq === irq)!;
    L(`#define QTS_ISR_BUDGET_US_${irq} ${s.budget}u`);
  }
  mutexes.forEach((m, i) => L(`#define QTS_MUTEX_${cIdent(m).toUpperCase()} ${i + 1}u   /* "${m}" */`));
  L();
  L('static inline void qts_mark(int code, unsigned a, unsigned b)');
  L('{');
  L('    TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, code, (int)a, (int)b);');
  L('}');
  L();
  L('/* ---- mutex wait/hold tracing -------------------------------------------- */');
  L('static int qts_mutex_lock(pthread_mutex_t *m, unsigned id)');
  L('{');
  L('    qts_mark(QTS_EV_MUTEX_WAIT, id, (unsigned)pthread_self());');
  L('    int rc = pthread_mutex_lock(m);');
  L('    if (rc == EOK) qts_mark(QTS_EV_MUTEX_HELD, id, (unsigned)pthread_self());');
  L('    return rc;');
  L('}');
  L();
  L('static int qts_mutex_unlock(pthread_mutex_t *m, unsigned id)');
  L('{');
  L('    qts_mark(QTS_EV_MUTEX_FREE, id, (unsigned)pthread_self());');
  L('    return pthread_mutex_unlock(m);');
  L('}');
  L();
  L('/* Create a mutex with priority inheritance (the fix for priority inversion). */');
  L('static int qts_mutex_init_pi(pthread_mutex_t *m)');
  L('{');
  L('    pthread_mutexattr_t attr;');
  L('    int rc = pthread_mutexattr_init(&attr);');
  L('    if (rc != EOK) return rc;');
  L('    rc = pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT);');
  L('    if (rc == EOK) rc = pthread_mutex_init(m, &attr);');
  L('    pthread_mutexattr_destroy(&attr);');
  L('    return rc;');
  L('}');
  L();
  L('/* ---- IST timing: wrap the body of your interrupt service thread --------- */');
  L('static inline uint64_t qts_cycles_to_us(uint64_t cycles)');
  L('{');
  L('    return cycles * 1000000ULL / SYSPAGE_ENTRY(qtime)->cycles_per_sec;');
  L('}');
  L();
  L('static inline uint64_t qts_ist_begin(unsigned irq)');
  L('{');
  L('    uint64_t t0 = ClockCycles();');
  L('    qts_mark(QTS_EV_IST_BEGIN, irq, (unsigned)t0);');
  L('    return t0;');
  L('}');
  L();
  L('static inline void qts_ist_end(unsigned irq, uint64_t t0, unsigned budget_us)');
  L('{');
  L('    unsigned us = (unsigned)qts_cycles_to_us(ClockCycles() - t0);');
  L('    qts_mark(QTS_EV_IST_END, irq, us);');
  L('    if (us > budget_us)');
  L('        fprintf(stderr, "qts: irq %u handler %u us exceeds budget %u us\\n", irq, us, budget_us);');
  L('}');
  L();
  L('/* ---- IPC pulse round-trip stamping -------------------------------------- */');
  L('static volatile uint32_t qts_seq;');
  L();
  L('static int qts_send_pulse(int coid, int prio, int code, int value)');
  L('{');
  L('    uint32_t seq = __sync_add_and_fetch(&qts_seq, 1u);');
  L('    qts_mark(QTS_EV_PULSE_TX, seq, (unsigned)coid);');
  L('    return MsgSendPulse(coid, prio, code, value);');
  L('}');
  L();
  L('#ifdef QTS_DEMO_MAIN');
  L('/* Self-test: PI mutex + marked critical section, visible in tracelogger output. */');
  L('static pthread_mutex_t g_demo;');
  L();
  L('int main(void)');
  L('{');
  L('    if (qts_mutex_init_pi(&g_demo) != EOK) { perror("mutex_init"); return EXIT_FAILURE; }');
  L(mutexes.length ? `    qts_mutex_lock(&g_demo, QTS_MUTEX_${cIdent(mutexes[0]).toUpperCase()});` : '    qts_mutex_lock(&g_demo, 1u);');
  L('    uint64_t t0 = qts_ist_begin(0);');
  L('    qts_ist_end(0, t0, QTS_ISR_BUDGET_US_DEFAULT);');
  L(mutexes.length ? `    qts_mutex_unlock(&g_demo, QTS_MUTEX_${cIdent(mutexes[0]).toUpperCase()});` : '    qts_mutex_unlock(&g_demo, 1u);');
  L('    puts("qts: instrumentation self-test complete");');
  L('    return EXIT_SUCCESS;');
  L('}');
  L('#endif /* QTS_DEMO_MAIN */');
  return lines.join('\n') + '\n';
}
