import { useEffect, useMemo, useRef, useState } from 'react';
import { fmtUs, type AnalysisReport, type Anomaly } from '../engine/qnxTrace';

export type GanttMode = 'thread' | 'core';

interface Props {
  report: AnalysisReport;
  mode: GanttMode;
  selected?: Anomaly;
  onSelect: (a?: Anomaly) => void;
}

interface Item {
  row: number;
  start: number;
  end: number;
  fill: string;
  stroke?: string;
  label?: string;
  tip: string[];
  yOff: number;
  h: number;
  hatch?: boolean;
}

interface Row {
  key: string;
  label: string;
  sub: string;
  tid?: number;
}

export const STATE_COLOR = { READY: '#d9a441', RUNNING: '#3fb97f', BLOCKED: '#7b6cf0', ISR: '#f0883e' } as const;
const LABEL_W = 156;
const MINI_H = 24;
const AXIS_H = 28;
const FLAG_H = 22;
const PAD_R = 14;
const hue = (tid: number) => `hsl(${(tid * 67 + 140) % 360} 58% 50%)`;

function niceStep(span: number, target: number): number {
  const raw = span / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const f = raw / pow;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * pow;
}

export default function Gantt({ report, mode, selected, onSelect }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [W, setW] = useState(1000);
  const full = useMemo<[number, number]>(() => {
    const pad = Math.max(1, report.meta.durationUs * 0.01);
    return [report.meta.startUs - pad, report.meta.endUs + pad];
  }, [report]);
  const [view, setView] = useState<[number, number]>(full);
  const [tip, setTip] = useState<{ x: number; y: number; lines: string[] } | null>(null);
  const drag = useRef<{ x: number; v: [number, number] } | null>(null);

  useEffect(() => setView(full), [full]);
  useEffect(() => {
    if (!selected) return;
    const pad = Math.max(selected.durationUs * 0.35, 40);
    setView([Math.max(full[0], selected.startUs - pad), Math.min(full[1], selected.endUs + pad)]);
  }, [selected, full]);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(520, el.clientWidth)));
    ro.observe(el);
    setW(Math.max(520, el.clientWidth));
    return () => ro.disconnect();
  }, []);

  const plotW = W - LABEL_W - PAD_R;
  const x = (t: number) => LABEL_W + ((t - view[0]) / (view[1] - view[0])) * plotW;

  // ---- row / item model -------------------------------------------------
  const model = useMemo(() => {
    const rows: Row[] = [];
    const items: Item[] = [];
    const rowH = mode === 'core' ? 46 : 26;
    if (mode === 'thread') {
      const isrCpus = [...new Set(report.isrSpans.map((s) => s.cpu))].sort((a, b) => a - b);
      for (const c of isrCpus) rows.push({ key: `isr${c}`, label: `IRQ · cpu${c}`, sub: 'interrupts' });
      for (const t of report.threads) rows.push({ key: `t${t.tid}`, label: t.name, sub: `p${t.prio} · tid ${t.tid}`, tid: t.tid });
      const tidRow = new Map(report.threads.map((t) => [t.tid, rows.findIndex((r) => r.tid === t.tid)]));
      for (const s of report.spans) {
        const row = tidRow.get(s.tid)!;
        const inv = s.state === 'BLOCKED' && s.mutex !== undefined;
        items.push({
          row, start: s.start, end: s.end, fill: STATE_COLOR[s.state], yOff: 4, h: rowH - 8, hatch: inv,
          label: s.state === 'RUNNING' ? `c${s.cpu}` : undefined,
          tip: [`${s.name}  p${s.prio}`, `${s.state}${s.cause ? ` (${s.cause})` : ''} · cpu${s.cpu}${s.mutex ? ` · waiting '${s.mutex}'` : ''}`, `${fmtUs(s.start)} → ${fmtUs(s.end)}  (${fmtUs(s.end - s.start)})`],
        });
      }
      for (const s of report.isrSpans) {
        const over = s.duration > s.budget;
        items.push({
          row: isrCpus.indexOf(s.cpu), start: s.start, end: Math.max(s.end, s.start + 1), fill: STATE_COLOR.ISR, yOff: 4, h: rowH - 8,
          stroke: over ? '#ff4d5e' : undefined,
          tip: [`IRQ ${s.irq} · cpu${s.cpu}`, `handler ${fmtUs(s.duration)} (budget ${fmtUs(s.budget)})${over ? ' ⚠ OVERRUN' : ''}`, s.latency !== undefined ? `assert→entry ${fmtUs(s.latency)}` : 'no assert timestamp', `${fmtUs(s.start)} → ${fmtUs(s.end)}`],
        });
      }
    } else {
      for (const c of report.meta.cpus) rows.push({ key: `c${c}`, label: `cpu${c}`, sub: 'core' });
      const idx = new Map(report.meta.cpus.map((c, i) => [c, i]));
      for (const s of report.spans) {
        if (s.state !== 'RUNNING') continue;
        items.push({
          row: idx.get(s.cpu)!, start: s.start, end: s.end, fill: hue(s.tid), yOff: 4, h: 26, label: s.name,
          tip: [`${s.name}  p${s.prio}`, `RUNNING on cpu${s.cpu}`, `${fmtUs(s.start)} → ${fmtUs(s.end)}  (${fmtUs(s.end - s.start)})`],
        });
      }
      for (const s of report.isrSpans) {
        const over = s.duration > s.budget;
        items.push({
          row: idx.get(s.cpu)!, start: s.start, end: Math.max(s.end, s.start + 1), fill: STATE_COLOR.ISR, yOff: 32, h: 11,
          stroke: over ? '#ff4d5e' : undefined,
          tip: [`IRQ ${s.irq} · cpu${s.cpu}`, `handler ${fmtUs(s.duration)} (budget ${fmtUs(s.budget)})${over ? ' ⚠ OVERRUN' : ''}`, `${fmtUs(s.start)} → ${fmtUs(s.end)}`],
        });
      }
    }
    return { rows, items, rowH };
  }, [report, mode]);

  const top = MINI_H + AXIS_H + FLAG_H;
  const H = top + model.rows.length * model.rowH + 10;

  // ---- interaction ---------------------------------------------------------
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      setView((v) => {
        const t = v[0] + ((px - LABEL_W) / plotW) * (v[1] - v[0]);
        const k = Math.exp(Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 120) * 0.0016);
        const span = Math.min(full[1] - full[0], Math.max(2, (v[1] - v[0]) * k));
        let a = t - ((t - v[0]) / (v[1] - v[0])) * span;
        a = Math.min(Math.max(a, full[0]), full[1] - span);
        return [a, a + span];
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [plotW, full]);

  const zoomBy = (k: number) =>
    setView((v) => {
      const mid = (v[0] + v[1]) / 2;
      const span = Math.min(full[1] - full[0], Math.max(2, (v[1] - v[0]) * k));
      const a = Math.min(Math.max(mid - span / 2, full[0]), full[1] - span);
      return [a, a + span];
    });

  const onDown = (e: React.PointerEvent) => {
    drag.current = { x: e.clientX, v: view };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const span = d.v[1] - d.v[0];
    let a = d.v[0] - ((e.clientX - d.x) / plotW) * span;
    a = Math.min(Math.max(a, full[0]), full[1] - span);
    setView([a, a + span]);
  };
  const onUp = () => (drag.current = null);

  const showTip = (e: React.MouseEvent, lines: string[]) => {
    const r = wrap.current!.getBoundingClientRect();
    setTip({ x: e.clientX - r.left, y: e.clientY - r.top, lines });
  };

  // ---- axis ticks --------------------------------------------------------------
  const step = niceStep(view[1] - view[0], Math.max(4, plotW / 110));
  const ticks: number[] = [];
  for (let t = Math.ceil(view[0] / step) * step; t <= view[1]; t += step) ticks.push(t);

  const rowOfTid = (tid: number) => model.rows.findIndex((r) => r.tid === tid);
  const inv = report.anomalies.filter((a) => a.inversion);
  const starve = report.anomalies.filter((a) => a.kind === 'STARVATION');
  const miniX = (t: number) => LABEL_W + ((t - full[0]) / (full[1] - full[0])) * plotW;
  const zoomPct = ((full[1] - full[0]) / (view[1] - view[0]));

  return (
    <div className="gantt" ref={wrap}>
      <div className="gantt-bar">
        <div className="legend">
          {mode === 'thread' ? (
            (['RUNNING', 'READY', 'BLOCKED', 'ISR'] as const).map((s) => (
              <span key={s}><i style={{ background: STATE_COLOR[s] }} />{s}</span>
            ))
          ) : (
            <span><i style={{ background: hue(1) }} />thread (colour per tid)</span>
          )}
          <span><i className="inv" />priority inversion</span>
          <span><i style={{ outline: '2px solid #ff4d5e', background: STATE_COLOR.ISR }} />ISR over budget</span>
        </div>
        <div className="zoom">
          <span className="muted">{fmtUs(view[1] - view[0])} view · {zoomPct.toFixed(1)}×</span>
          <button onClick={() => zoomBy(0.5)} aria-label="Zoom in">＋</button>
          <button onClick={() => zoomBy(2)} aria-label="Zoom out">－</button>
          <button onClick={() => { setView(full); onSelect(undefined); }}>Fit</button>
        </div>
      </div>
      <svg ref={svgRef} width={W} height={H} role="img" aria-label="Multi-core thread-state timeline" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => setTip(null)}>
        <defs>
          <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="6" height="6" fill="#5a2330" />
            <rect width="3" height="6" fill="#ff4d5e" />
          </pattern>
          <clipPath id="plot"><rect x={LABEL_W} y={0} width={plotW} height={H} /></clipPath>
          <marker id="arrow" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" fill="#ff4d5e" />
          </marker>
        </defs>

        {/* minimap */}
        <g onPointerDown={(e) => { e.stopPropagation(); const r = svgRef.current!.getBoundingClientRect(); const t = full[0] + ((e.clientX - r.left - LABEL_W) / plotW) * (full[1] - full[0]); const sp = view[1] - view[0]; const a = Math.min(Math.max(t - sp / 2, full[0]), full[1] - sp); setView([a, a + sp]); }} style={{ cursor: 'pointer' }}>
          <text x={LABEL_W - 10} y={16} textAnchor="end" className="axis-label">overview</text>
          <rect x={LABEL_W} y={4} width={plotW} height={MINI_H - 10} rx={3} className="mini-bg" />
          {report.anomalies.map((a) => (
            <rect key={a.id} x={miniX(a.startUs)} y={4} width={Math.max(2, miniX(a.endUs) - miniX(a.startUs))} height={MINI_H - 10} fill={a.kind.startsWith('PRIORITY') ? '#ff4d5e' : a.kind === 'STARVATION' ? '#d9a441' : '#f0883e'} opacity={0.7} />
          ))}
          <rect x={miniX(view[0])} y={2} width={Math.max(4, miniX(view[1]) - miniX(view[0]))} height={MINI_H - 6} rx={3} className="mini-view" />
        </g>

        {/* axis */}
        <g>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={x(t)} x2={x(t)} y1={MINI_H + AXIS_H - 6} y2={H - 6} className="grid" />
              <text x={x(t)} y={MINI_H + AXIS_H - 12} textAnchor="middle" className="axis-label">{fmtUs(t - report.meta.startUs)}</text>
            </g>
          ))}
        </g>

        {/* rows */}
        {model.rows.map((r, i) => (
          <g key={r.key}>
            <rect x={0} y={top + i * model.rowH} width={W} height={model.rowH} className={i % 2 ? 'row-a' : 'row-b'} />
            <text x={10} y={top + i * model.rowH + model.rowH / 2 - 1} className="row-name">{r.label}</text>
            <text x={10} y={top + i * model.rowH + model.rowH / 2 + 10} className="row-sub">{r.sub}</text>
          </g>
        ))}

        <g clipPath="url(#plot)">
          <rect x={LABEL_W} y={top} width={plotW} height={model.rows.length * model.rowH} fill="transparent" style={{ cursor: drag.current ? 'grabbing' : 'grab' }} />
          {/* bars */}
          {model.items.map((it, k) => {
            if (it.end < view[0] || it.start > view[1]) return null;
            const x1 = x(it.start);
            const w = Math.max(1.5, x(it.end) - x1);
            const y = top + it.row * model.rowH + it.yOff;
            return (
              <g key={k} onMouseMove={(e) => showTip(e, it.tip)} onMouseLeave={() => setTip(null)}>
                <rect x={x1} y={y} width={w} height={it.h} rx={2} fill={it.hatch ? 'url(#hatch)' : it.fill} stroke={it.stroke ?? 'rgba(0,0,0,.35)'} strokeWidth={it.stroke ? 2 : 1} opacity={it.fill === STATE_COLOR.READY ? 0.75 : 1} />
                {it.label && w > 34 && (
                  <text x={x1 + 5} y={y + it.h / 2 + 4} className="bar-label" style={{ pointerEvents: 'none' }}>{w > 70 || it.label.length < 4 ? it.label : it.label.slice(0, Math.floor(w / 7))}</text>
                )}
              </g>
            );
          })}

          {/* starvation outlines */}
          {mode === 'thread' && starve.map((a) => {
            const r = rowOfTid(a.tids[0]);
            if (r < 0) return null;
            return <rect key={a.id} x={x(a.startUs)} y={top + r * model.rowH + 2} width={Math.max(2, x(a.endUs) - x(a.startUs))} height={model.rowH - 4} fill="none" stroke="#d9a441" strokeDasharray="4 3" strokeWidth={1.5} style={{ pointerEvents: 'none' }} />;
          })}

          {/* priority inversion callouts */}
          {inv.map((a) => {
            const x1 = x(a.startUs);
            const x2 = x(a.endUs);
            const sel = selected?.id === a.id;
            const d = a.inversion!;
            return (
              <g key={a.id}>
                <rect x={x1} y={top - FLAG_H + 2} width={Math.max(2, x2 - x1)} height={H - top + FLAG_H - 8} fill="rgba(255,77,94,0.09)" stroke={sel ? '#ff8a96' : 'rgba(255,77,94,.55)'} strokeDasharray="5 4" style={{ pointerEvents: 'none' }} />
                {mode === 'thread' && (() => {
                  const v = rowOfTid(d.victimTid);
                  let from = v;
                  const out: React.ReactElement[] = [];
                  d.chain.slice(1).forEach((tid, i) => {
                    const to = rowOfTid(tid);
                    if (from >= 0 && to >= 0) {
                      const xx = x1 + 6 + i * 7;
                      const y1 = top + from * model.rowH + model.rowH - 5;
                      const y2 = top + to * model.rowH + 5 * (to > from ? 1 : -1) + (to > from ? 0 : model.rowH);
                      out.push(<line key={i} x1={xx} x2={xx} y1={y1} y2={y2} stroke="#ff4d5e" strokeWidth={1.6} markerEnd="url(#arrow)" style={{ pointerEvents: 'none' }} />);
                    }
                    from = to;
                  });
                  return out;
                })()}
              </g>
            );
          })}
          {inv.map((a) => {
            const x1 = Math.max(x(a.startUs), LABEL_W + 2);
            const w = Math.min(230, Math.max(92, x(a.endUs) - x(a.startUs)));
            const sel = selected?.id === a.id;
            const label = `⚠ ${a.kind === 'PRIORITY_INVERSION_CHAINED' ? 'CHAINED PI' : a.kind === 'PRIORITY_INVERSION_BOUNDED' ? 'BOUNDED' : 'PRIO INVERSION'} ${fmtUs(a.durationUs)}`;
            return (
              <g key={`f${a.id}`} style={{ cursor: 'pointer' }} onPointerDown={(e) => e.stopPropagation()} onClick={() => onSelect(sel ? undefined : a)}
                onMouseMove={(e) => showTip(e, [a.title, a.detail])} onMouseLeave={() => setTip(null)}>
                <rect x={x1} y={top - FLAG_H + 3} width={w} height={17} rx={3} fill={a.severity === 'low' ? '#3a4c66' : sel ? '#ff6b7a' : '#d6334a'} />
                <text x={x1 + 6} y={top - FLAG_H + 15} className="flag-text">{label}</text>
              </g>
            );
          })}
        </g>
      </svg>
      {tip && (
        <div className="tooltip" style={{ left: Math.min(tip.x + 14, W - 320), top: tip.y + 16 }}>
          {tip.lines.map((l, i) => <div key={i} className={i === 0 ? 'tt-head' : ''}>{l}</div>)}
        </div>
      )}
      <div className="hint muted">scroll to zoom · drag to pan · click a red flag to inspect</div>
    </div>
  );
}
