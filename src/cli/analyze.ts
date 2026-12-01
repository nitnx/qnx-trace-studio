#!/usr/bin/env -S npx tsx
/**
 * QNXTraceStudio CLI — analyse a QNX 8.0 tracelogger-style trace (text / CSV / JSON) on a Linux host.
 *
 *   npm run analyze -- samples/braking.trace
 *   npm run analyze -- --scenario ipc --md
 *   cat trace.csv | npm run analyze -- - --json
 */
import { readFileSync } from 'node:fs';
import {
  analyzeTrace, generateFixPatches, generateInstrumentation, parseTrace, renderUnifiedDiff,
  type AnalyzerOptions, type Severity, type TraceFormat,
} from '../engine/qnxTrace';
import { renderJsonPostmortem, renderMarkdownPostmortem, renderTextReport } from '../engine/report';
import { SCENARIOS, scenarioText } from '../engine/scenarios';

const HELP = `QNXTraceStudio CLI (QNX SDP 8.0 host tooling)

Usage: analyze <trace-file|-> [options]
       analyze --scenario <${SCENARIOS.map((s) => s.id).join('|')}> [options]

Input
  --scenario <id>        analyse a built-in deterministic scenario
  --fixed                with --scenario braking: trace with PTHREAD_PRIO_INHERIT applied
  --format <fmt>         force input format: text | csv | json (default: auto-detect)

Output (default: structured text report)
  --json                 JSON postmortem
  --md                   Markdown postmortem
  --fix                  unified diff of recommended QNX 8.0 C fixes
  --instrument           ready-to-compile <sys/trace.h> instrumentation C file
  --no-color             disable ANSI colours

Thresholds
  --isr-budget <us>      default ISR handler budget (default 50)
  --isr-latency <us>     ISR assert->entry latency limit (default 100)
  --starvation <us>      READY-without-running limit (default 5000)
  --ipc-budget <us>      IPC round-trip p95 budget (default 1000)

CI gating
  --fail-on <severity>   exit 2 if any anomaly >= critical|high|medium|low

Exit codes: 0 ok · 1 usage / unparseable trace · 2 anomaly gate tripped
`;

function main(argv: string[]): number {
  const args = [...argv];
  const flag = (n: string) => {
    const i = args.indexOf(n);
    if (i < 0) return false;
    args.splice(i, 1);
    return true;
  };
  const value = (n: string): string | undefined => {
    const i = args.indexOf(n);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, v === undefined ? 1 : 2);
    return v;
  };
  const numOpt = (n: string): number | undefined => {
    const v = value(n);
    if (v === undefined) return undefined;
    const x = Number(v);
    if (!Number.isFinite(x) || x < 0) throw new Error(`${n} expects a non-negative number, got '${v}'`);
    return x;
  };

  if (flag('--help') || flag('-h') || args.length === 0) {
    process.stdout.write(HELP);
    return args.length === 0 ? 1 : 0;
  }
  try {
    const scenario = value('--scenario');
    const fixed = flag('--fixed');
    const format = value('--format') as TraceFormat | undefined;
    const asJson = flag('--json');
    const asMd = flag('--md');
    const asFix = flag('--fix');
    const asInstr = flag('--instrument');
    const noColor = flag('--no-color');
    const failOn = value('--fail-on') as Severity | undefined;
    const opts: Partial<AnalyzerOptions> = {};
    const isrB = numOpt('--isr-budget'); if (isrB !== undefined) opts.isrBudgetUs = isrB;
    const isrL = numOpt('--isr-latency'); if (isrL !== undefined) opts.isrLatencyBudgetUs = isrL;
    const starv = numOpt('--starvation'); if (starv !== undefined) opts.starvationUs = starv;
    const ipcB = numOpt('--ipc-budget'); if (ipcB !== undefined) opts.ipcBudgetUs = ipcB;
    if (failOn && !['critical', 'high', 'medium', 'low'].includes(failOn)) throw new Error(`invalid --fail-on '${failOn}'`);
    if (format && !['text', 'csv', 'json'].includes(format)) throw new Error(`invalid --format '${format}'`);

    let text: string;
    let title: string;
    if (scenario) {
      text = scenarioText(scenario, fixed);
      title = `scenario:${scenario}${fixed ? ' (fixed)' : ''}`;
    } else {
      const file = args.find((a) => !a.startsWith('--'));
      if (!file) throw new Error('no trace file given (use a path, "-" for stdin, or --scenario)');
      text = readFileSync(file === '-' ? 0 : file, 'utf8');
      title = file === '-' ? 'stdin' : file;
    }

    const parsed = parseTrace(text, format);
    if (parsed.events.length === 0) {
      process.stderr.write(`error: could not parse any events from ${title}\n`);
      for (const d of parsed.diagnostics.slice(0, 10)) process.stderr.write(`  line ${d.line}: ${d.message}\n`);
      return 1;
    }
    const report = analyzeTrace(parsed.events, opts, parsed.diagnostics);

    if (asJson) process.stdout.write(renderJsonPostmortem(report, title) + '\n');
    else if (asMd) process.stdout.write(renderMarkdownPostmortem(report, title));
    else if (asFix) {
      const p = generateFixPatches(report);
      process.stdout.write(p.length ? renderUnifiedDiff(p) + '\n' : '// no fixes required — no actionable anomalies\n');
    } else if (asInstr) process.stdout.write(generateInstrumentation(report));
    else {
      const color = !noColor && !!process.stdout.isTTY && !process.env.NO_COLOR;
      process.stdout.write(renderTextReport(report, { color, title }));
      const bad = report.diagnostics.filter((d) => d.severity === 'error');
      for (const d of bad.slice(0, 8)) process.stderr.write(`parse error line ${d.line}: ${d.message}\n`);
    }

    if (failOn) {
      const rank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
      if (report.anomalies.some((a) => rank[a.severity] <= rank[failOn])) return 2;
    }
    return 0;
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
