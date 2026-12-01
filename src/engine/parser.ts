import {
  EVENT_TYPES,
  type Diagnostic,
  type EventType,
  type KernelEvent,
  type ParseResult,
  type TraceFormat,
} from './types';

/**
 * Parser for tracelogger-style kernel event logs (QNX SDP 8.0 text export).
 *
 * Text:  <ts_us> cpu<N> <EVENT> key=value ...
 *   e.g. 1050 cpu0 MUTEX_CONTEND tid=101 name=brake_ctl prio=60 mutex=can_bus_mtx owner=103
 * CSV:   header row with ts,cpu,event,tid,name,prio,mutex,owner,irq,raised,budget,dst,seq
 * JSON:  [ {ts,cpu,type,...} ] or { "events": [...] }
 *
 * The parser never throws: malformed records are skipped and reported as diagnostics.
 */

const TYPE_SET = new Set<string>(EVENT_TYPES);
const KNOWN_KEYS = new Set([
  'tid', 'name', 'prio', 'mutex', 'owner', 'irq', 'raised', 'budget', 'dst', 'seq',
]);

type Raw = Record<string, unknown>;

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  return NaN;
}

function present(v: unknown): boolean {
  return v !== undefined && v !== null && v !== '';
}

function pick(rec: Raw, ...keys: string[]): unknown {
  for (const k of keys) if (present(rec[k])) return rec[k];
  return undefined;
}

/** Validate a loosely-typed record and turn it into a KernelEvent, or return an error string. */
export function buildEvent(rec: Raw, idx: number): { event: KernelEvent } | { error: string } {
  const ts = num(pick(rec, 'ts', 'ts_us', 'time', 'timestamp'));
  if (!Number.isFinite(ts) || ts < 0) return { error: `invalid timestamp '${String(rec.ts ?? rec.ts_us ?? '')}'` };

  const cpuRaw = pick(rec, 'cpu', 'core');
  const cpu = num(typeof cpuRaw === 'string' ? cpuRaw.replace(/^cpu=?/i, '') : cpuRaw);
  if (!Number.isInteger(cpu) || cpu < 0 || cpu > 255) return { error: `invalid cpu '${String(cpuRaw ?? '')}'` };

  const typeRaw = String(pick(rec, 'type', 'event') ?? '').toUpperCase();
  if (!TYPE_SET.has(typeRaw)) return { error: `unknown event type '${typeRaw}'` };
  const type = typeRaw as EventType;

  const ev: KernelEvent = { ts, cpu, type, tid: -1, idx };

  const tidRaw = pick(rec, 'tid');
  if (present(tidRaw)) {
    const tid = num(tidRaw);
    if (!Number.isInteger(tid) || tid < 0) return { error: `invalid tid '${String(tidRaw)}'` };
    ev.tid = tid;
  }
  const prioRaw = pick(rec, 'prio', 'priority');
  if (present(prioRaw)) {
    const p = num(prioRaw);
    if (!Number.isInteger(p) || p < 0 || p > 255) return { error: `priority '${String(prioRaw)}' out of range 0-255` };
    ev.prio = p;
  }
  const name = pick(rec, 'name');
  if (present(name)) ev.name = String(name);
  const mutex = pick(rec, 'mutex');
  if (present(mutex)) ev.mutex = String(mutex);

  for (const key of ['owner', 'irq', 'raised', 'budget', 'dst', 'seq'] as const) {
    const raw = pick(rec, key);
    if (!present(raw)) continue;
    const v = num(raw);
    if (!Number.isFinite(v) || v < 0) return { error: `invalid ${key} '${String(raw)}'` };
    ev[key] = v;
  }

  const isThread = type.startsWith('THREAD_') || type.startsWith('MUTEX_') || type === 'IPC_SEND_PULSE';
  if (isThread && ev.tid < 0) return { error: `${type} requires tid` };
  if (type.startsWith('MUTEX_') && ev.mutex === undefined) return { error: `${type} requires mutex` };
  if (type.startsWith('ISR_') && ev.irq === undefined) return { error: `${type} requires irq` };
  if (type === 'IPC_SEND_PULSE' && (ev.dst === undefined || ev.seq === undefined)) {
    return { error: 'IPC_SEND_PULSE requires dst and seq' };
  }
  if (type === 'ISR_ENTER' && ev.raised !== undefined && ev.raised > ts) {
    return { error: `ISR raised time ${ev.raised} is after ISR_ENTER ${ts}` };
  }
  return { event: ev };
}

function detectFormat(input: string): TraceFormat {
  const t = input.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) return 'json';
  const first = t.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#')) ?? '';
  if (first.includes(',') && /\b(ts|ts_us|time|timestamp)\b/i.test(first)) return 'csv';
  return 'text';
}

export function parseTrace(input: string, forced?: TraceFormat): ParseResult {
  const diagnostics: Diagnostic[] = [];
  const events: KernelEvent[] = [];
  const format = forced ?? detectFormat(input);
  let idx = 0;

  const accept = (rec: Raw, line: number, raw: string) => {
    const r = buildEvent(rec, idx);
    if ('error' in r) diagnostics.push({ line, severity: 'error', message: r.error, raw: raw.slice(0, 160) });
    else {
      events.push(r.event);
      idx++;
    }
  };

  if (typeof input !== 'string' || input.trim() === '') {
    return { events, diagnostics: [{ line: 0, severity: 'error', message: 'empty trace input' }], format };
  }

  if (format === 'json') {
    let data: unknown;
    try {
      data = JSON.parse(input);
    } catch (e) {
      return {
        events,
        diagnostics: [{ line: 0, severity: 'error', message: `invalid JSON: ${(e as Error).message}` }],
        format,
      };
    }
    const arr = Array.isArray(data) ? data : (data as { events?: unknown })?.events;
    if (!Array.isArray(arr)) {
      return {
        events,
        diagnostics: [{ line: 0, severity: 'error', message: 'JSON must be an array or an object with an "events" array' }],
        format,
      };
    }
    arr.forEach((item, i) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        diagnostics.push({ line: i + 1, severity: 'error', message: 'event is not an object' });
      } else accept(item as Raw, i + 1, JSON.stringify(item));
    });
  } else if (format === 'csv') {
    const lines = input.split(/\r?\n/);
    let header: string[] | undefined;
    lines.forEach((l, i) => {
      const s = l.trim();
      if (!s || s.startsWith('#')) return;
      const cols = s.split(',').map((c) => c.trim());
      if (!header) {
        header = cols.map((c) => c.toLowerCase());
        return;
      }
      if (cols.length !== header.length) {
        diagnostics.push({
          line: i + 1,
          severity: 'error',
          message: `expected ${header.length} columns, found ${cols.length}`,
          raw: s.slice(0, 160),
        });
        return;
      }
      const rec: Raw = {};
      header.forEach((h, c) => (rec[h] = cols[c]));
      accept(rec, i + 1, s);
    });
  } else {
    input.split(/\r?\n/).forEach((l, i) => {
      const s = l.trim();
      if (!s || s.startsWith('#') || s.startsWith('//')) return;
      const tok = s.split(/\s+/);
      if (tok.length < 3) {
        diagnostics.push({ line: i + 1, severity: 'error', message: 'expected "<ts> cpu<N> <EVENT> ..."', raw: s.slice(0, 160) });
        return;
      }
      const rec: Raw = { ts: tok[0], cpu: tok[1], type: tok[2] };
      for (const t of tok.slice(3)) {
        const eq = t.indexOf('=');
        if (eq <= 0 || eq === t.length - 1) {
          diagnostics.push({ line: i + 1, severity: 'error', message: `malformed field '${t}'`, raw: s.slice(0, 160) });
          return;
        }
        const k = t.slice(0, eq).toLowerCase();
        if (!KNOWN_KEYS.has(k)) {
          diagnostics.push({ line: i + 1, severity: 'warning', message: `unknown field '${k}' ignored` });
          continue;
        }
        rec[k] = t.slice(eq + 1);
      }
      accept(rec, i + 1, s);
    });
  }

  // Stable chronological order; flag out-of-order input once.
  let ooo = 0;
  for (let i = 1; i < events.length; i++) if (events[i].ts < events[i - 1].ts) ooo++;
  if (ooo > 0) {
    diagnostics.push({ line: 0, severity: 'warning', message: `${ooo} event(s) were out of timestamp order and have been re-sorted` });
    events.sort((a, b) => a.ts - b.ts || a.idx - b.idx);
  }
  if (events.length === 0) {
    diagnostics.push({ line: 0, severity: 'error', message: 'no valid events found in trace' });
  }
  return { events, diagnostics, format };
}

// ---- serializers (used by scenarios, samples and round-trip tests) ----

const FIELDS = ['tid', 'name', 'prio', 'mutex', 'owner', 'irq', 'raised', 'budget', 'dst', 'seq'] as const;

export function toText(events: KernelEvent[]): string {
  const out = ['# QNXTraceStudio tracelogger-style export (µs timestamps)'];
  for (const e of events) {
    const kv = FIELDS.filter((k) => e[k] !== undefined && !(k === 'tid' && e.tid < 0)).map((k) => `${k}=${e[k]}`);
    out.push(`${Math.round(e.ts)} cpu${e.cpu} ${e.type} ${kv.join(' ')}`.trimEnd());
  }
  return out.join('\n') + '\n';
}

export function toCsv(events: KernelEvent[]): string {
  const header = ['ts', 'cpu', 'event', ...FIELDS];
  const rows = events.map((e) =>
    [Math.round(e.ts), e.cpu, e.type, ...FIELDS.map((k) => (k === 'tid' && e.tid < 0 ? '' : (e[k] ?? '')))].join(','),
  );
  return [header.join(','), ...rows].join('\n') + '\n';
}

export function toJson(events: KernelEvent[]): string {
  return JSON.stringify(
    events.map((e) => {
      const { idx: _idx, ...rest } = e;
      void _idx;
      return rest.tid < 0 ? { ...rest, tid: undefined } : rest;
    }),
    null,
    1,
  );
}
