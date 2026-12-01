# QNXTraceStudio

**Host-based QNX Neutrino RTOS kernel-trace, priority-inversion & latency-spike analyzer — CLI + interactive Web Studio.**

| | |
|---|---|
| **QNX version** | **QNX SDP 8.0** (QNX Neutrino RTOS 8.0) |
| **Target** | **Linux host tooling for QNX SDP 8.0** (Developer / Host Tooling). Runs on your Linux workstation; it analyses traces captured on a QNX 8.0 target and emits C code for QNX 8.0. Nothing runs on the target. |
| **Stack** | TypeScript · Vite · React · Vitest — zero external/paid APIs, fully offline |
| **License** | MIT (see [LICENSE](LICENSE)) |
| **Live Web Studio** | https://nitnx.github.io/qnx-trace-studio/ |

## What it does

QNXTraceStudio replays a `tracelogger`-style kernel event stream through a deterministic per-CPU scheduler state machine and reports real-time defects with the evidence needed to fix them.

- **Parses** `THREAD_READY`, `THREAD_RUNNING`, `MUTEX_LOCK`, `MUTEX_CONTEND`, `ISR_ENTER`, `ISR_EXIT`, `IPC_SEND_PULSE` across multiple cores and priorities 0–255. Two helper events make traces self-consistent: `THREAD_BLOCKED` (voluntary block/sleep/receive) and `MUTEX_UNLOCK`.
- **Computes** per-thread CPU utilisation, scheduling (dispatch-latency) jitter, release-period jitter, per-core busy/ISR load, ISR latency and handler-time percentiles (p50/p95/p99), and IPC pulse round-trip latency per channel.
- **Detects** Classic and Chained priority inversion, Starvation, ISR budget overruns, ISR latency spikes and IPC server bottlenecks.
- **Generates** a ready-to-compile QNX 8.0 C instrumentation file (`<sys/trace.h>`, `TraceEvent()`) and before/after fix patches using `pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT)` (plus IST split, dispatch thread pool, run-mask patches).
- **Web Studio**: custom SVG multi-core Gantt (zoom, pan, minimap, hover tooltips, READY/RUNNING/BLOCKED/ISR spans, red priority-inversion callouts with waits-for arrows), 3 scenarios + custom paste/upload, live fix diff and Markdown/JSON postmortem export.

> The text format is a simplified textual export of `tracelogger`/`traceprinter` kernel events (µs timestamps). It is not the binary `.kev` format; convert `.kev` output to this form (see below).

## Trace formats

Text (one event per line):

```
<ts_us> cpu<N> <EVENT> key=value ...
1050 cpu0 MUTEX_CONTEND tid=101 name=brake_ctl prio=60 mutex=can_bus_mtx owner=103
7400 cpu0 THREAD_RUNNING tid=101 name=brake_ctl prio=60
1250 cpu0 ISR_ENTER irq=40 raised=1243 budget=50      # raised = interrupt assertion time
1271 cpu0 ISR_EXIT irq=40
3000 cpu0 IPC_SEND_PULSE tid=301 dst=330 seq=7        # request; the reply is a pulse with the same seq, swapped src/dst
```

CSV: header `ts,cpu,event,tid,name,prio,mutex,owner,irq,raised,budget,dst,seq`. JSON: an array of event objects, or `{ "events": [...] }`. Format is auto-detected. Malformed records are skipped and reported as diagnostics — the parser never throws.

## Build & run

Requires Node.js 20+.

```bash
npm install
```

### Web Studio

```bash
npm run dev          # http://localhost:5173/qnx-trace-studio/
npm run build        # type-check + production build into dist/
npm run preview      # serve dist/
```

### CLI (Linux host)

```bash
npx tsx src/cli/analyze.ts samples/braking-inversion.json        # structured anomaly report
npx tsx src/cli/analyze.ts samples/braking.trace
npx tsx src/cli/analyze.ts samples/surgical_robot.csv
npx tsx src/cli/analyze.ts samples/ipc_bottleneck.json
npx tsx src/cli/analyze.ts --scenario braking --fixed            # same scenario with PTHREAD_PRIO_INHERIT applied
npx tsx src/cli/analyze.ts samples/braking.trace --fix           # unified diff of QNX 8.0 C fixes
npx tsx src/cli/analyze.ts samples/braking.trace --instrument    # <sys/trace.h> instrumentation .c file
npx tsx src/cli/analyze.ts samples/braking.trace --md            # Markdown postmortem   (--json for JSON)
cat my_trace.csv | npx tsx src/cli/analyze.ts - --fail-on high   # CI gate: exit code 2 on anomalies >= high
npm run analyze -- samples/braking.trace                         # same, via npm script
npm run samples                                                  # regenerate samples/ from the scenarios
```

Options: `--format text|csv|json`, `--isr-budget <µs>`, `--isr-latency <µs>`, `--starvation <µs>`, `--ipc-budget <µs>`, `--no-color`. Exit codes: `0` ok, `1` usage/unparseable trace, `2` `--fail-on` gate tripped.

### Tests

```bash
npm test             # vitest: 21 tests
```

## Where the analysis lives (files & functions)

| Concern | File | Function(s) |
|---|---|---|
| Event model & report types | `src/engine/types.ts` | `KernelEvent`, `ThreadSpan`, `Anomaly`, `InversionDetail`, `AnalysisReport` |
| Trace parsing (text / CSV / JSON), validation, diagnostics | `src/engine/parser.ts` | `parseTrace`, `buildEvent`, `toText`, `toCsv`, `toJson` |
| Scheduler state machine (READY/RUNNING/BLOCKED, ISR pre-emption, mutex ownership, IPC pairing) | `src/engine/qnxTrace.ts` | `analyzeTrace`, `analyzeText` |
| Percentiles (nearest-rank), distributions, std-dev | `src/engine/qnxTrace.ts` | `percentile`, `distribution`, `stddev` |
| Per-thread utilisation, dispatch-latency jitter, period jitter, per-core stats | `src/engine/qnxTrace.ts` | `analyzeTrace` ("thread stats", "cpu stats" sections) |
| ISR latency / handler p50-p95-p99, budget overruns, latency spikes | `src/engine/qnxTrace.ts` | `isrStatsFor`, `analyzeTrace` ("ISR budget / latency") |
| IPC pulse round-trip latency, bottleneck detection | `src/engine/qnxTrace.ts` | `analyzeTrace` ("IPC stats", "IPC bottleneck") |
| Classic & chained priority inversion | `src/engine/qnxTrace.ts` | `analyzeTrace` — `MUTEX_CONTEND` lock-chain resolution + "Priority inversion" interferer analysis |
| Starvation | `src/engine/qnxTrace.ts` | `analyzeTrace` ("Starvation") |
| QNX 8.0 C instrumentation (`<sys/trace.h>`, `TraceEvent`) | `src/engine/codegen.ts` | `generateInstrumentation` |
| Fix patches (`PTHREAD_PRIO_INHERIT`, IST, thread pool, run-mask) + diff | `src/engine/codegen.ts` | `generateFixPatches`, `diffLines`, `renderUnifiedDiff` |
| Text / Markdown / JSON postmortems | `src/engine/report.ts` | `renderTextReport`, `renderMarkdownPostmortem`, `renderJsonPostmortem` |
| Deterministic QNX 8.0 scenarios | `src/engine/scenarios.ts` | `brakingTrace`, `surgicalTrace`, `ipcTrace`, `SCENARIOS` |
| CLI | `src/cli/analyze.ts`, `src/cli/genSamples.ts` | `main` |
| Web Studio | `src/ui/App.tsx`, `src/ui/Gantt.tsx`, `src/ui/Panels.tsx` | `App`, `Gantt`, `AnomalyList`, `MetricsPanel`, `FixPanel`, `InstrumentPanel`, `PostmortemPanel` |
| Tests | `src/engine/qnxTrace.test.ts` | 21 tests |

## Analysis semantics

- **Priority inversion.** On `MUTEX_CONTEND` by thread *H*, the lock chain is resolved (H → owner → whatever the owner is itself blocked on …). If the root owner's priority is lower than H's, an inversion window opens until H acquires the mutex. During the window, threads running **on the owner's core** with priority strictly between the owner's (possibly boosted) priority and H's are interferers. Result: `CLASSIC` (interferers, single lock), `CHAINED` (chain of ≥ 2 locks), or `BOUNDED` (no interference; low severity when priority inheritance boosted the owner).
- **Starvation.** A READY span longer than `--starvation` (default 5 ms); flags when a *lower*-priority thread ran meanwhile, names the dominating thread and any mutex the starved thread held.
- **ISR.** Latency = `ISR_ENTER.ts − raised`; handler time = `ISR_EXIT − ISR_ENTER`. Budget per `budget=` field, per-IRQ option, else the default. A running thread is paused during an ISR and its runtime excludes ISR time.
- **Jitter.** Scheduling jitter = std-dev of wake→RUNNING delay; period jitter = std-dev of release-to-release intervals.
- **Percentiles** use nearest-rank.
- **Threads that simply finish** should emit `THREAD_BLOCKED`; otherwise their idle time is shown as READY.

## Limitations

Synthetic scenarios are generated, not captured from hardware. Nested ISRs are not modelled (reported as warnings). The generated C was written against the QNX 8.0 API but has not been compiled with `qcc` in this repo's CI (no QNX toolchain on the Linux CI host).

## License

MIT © 2026 nitnx
