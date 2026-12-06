// Small hand-drawn SVG charts for the owner dashboard (no chart library). Colours are the validated categorical slots 1 to 4 (blue, orange,
// aqua, yellow) as CSS variables --ch1..--ch4 in styles.css, with a light and a dark step. Every chart has a legend when it has two or more
// series, a hover readout, and a table view for people who cannot rely on colour. Charts always read left to right (numbers do).
import { useState } from 'react';

export const SERIES = ['var(--ch1)', 'var(--ch2)', 'var(--ch3)', 'var(--ch4)'];

/** A round maximum for an axis: 1, 2, 2.5 or 5 times a power of ten. */
export function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}
const short = (n: number) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n));

/** A line with a soft fill under it, no axes: the trend inside a KPI card. */
export function Spark({ values, color = 'var(--ch1)', label }: { values: number[]; color?: string; label: string }) {
  const w = 160, h = 40, max = Math.max(...values, 1), min = Math.min(...values, 0);
  const x = (i: number) => (values.length < 2 ? w / 2 : (i / (values.length - 1)) * (w - 4) + 2);
  const y = (v: number) => h - 4 - ((v - min) / (max - min || 1)) * (h - 10);
  const pts = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label} preserveAspectRatio="none" style={{ direction: 'ltr' }}>
      {values.length > 1 && <polygon points={`${x(0)},${h} ${pts} ${x(values.length - 1)},${h}`} fill={color} opacity="0.12" />}
      <polyline points={pts} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      {values.length > 0 && <circle cx={x(values.length - 1)} cy={y(values[values.length - 1]!)} r="3" fill={color} stroke="var(--card)" strokeWidth="2" />}
    </svg>
  );
}

export interface Series { name: string; values: number[] }

const Legend = ({ names }: { names: string[] }) => names.length < 2 ? null : (
  <div className="legend small" style={{ display: 'flex', gap: 14, flexWrap: 'wrap', margin: '4px 0 8px' }}>
    {names.map((n, i) => <span key={n} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><i style={{ width: 10, height: 10, borderRadius: 3, background: SERIES[i % 4], display: 'inline-block' }} />{n}</span>)}
  </div>);

/** The same numbers as a table, for screen readers and anyone who prefers figures. */
function TableView({ title, labels, series, fmtV }: { title: string; labels: string[]; series: Series[]; fmtV: (n: number) => string }) {
  return (
    <details className="small mut" style={{ marginTop: 6 }}>
      <summary>{title}</summary>
      <div className="wrap"><table><thead><tr><th />{series.map((s) => <th key={s.name} className="num">{s.name}</th>)}</tr></thead>
        <tbody>{labels.map((l, i) => <tr key={l}><td>{l}</td>{series.map((s) => <td key={s.name} className="num ltr">{fmtV(s.values[i] ?? 0)}</td>)}</tr>)}</tbody></table></div>
    </details>);
}

/** Stacked columns: one column per label, one segment per series (bottom series first). */
export function StackedBars({ labels, series, fmtV, ariaLabel, tableTitle }: { labels: string[]; series: Series[]; fmtV: (n: number) => string; ariaLabel: string; tableTitle: string }) {
  const [hover, setHover] = useState<number>();
  const W = 640, H = 220, L = 44, R = 8, T = 10, B = 24;
  const totals = labels.map((_, i) => series.reduce((s, x) => s + (x.values[i] ?? 0), 0));
  const max = niceMax(Math.max(...totals, 0));
  const bw = ((W - L - R) / labels.length) * 0.62, step = (W - L - R) / labels.length;
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  return (
    <div style={{ position: 'relative', direction: 'ltr' }}>
      <Legend names={series.map((s) => s.name)} />
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={ariaLabel} style={{ width: '100%', height: 'auto', display: 'block' }} onMouseLeave={() => setHover(undefined)}>
        {[0, 0.25, 0.5, 0.75, 1].map((f) => <g key={f}><line x1={L} x2={W - R} y1={y(max * f)} y2={y(max * f)} stroke="var(--line)" strokeWidth="1" /><text x={L - 6} y={y(max * f) + 4} textAnchor="end" fontSize="11" fill="var(--mut)">{short(max * f)}</text></g>)}
        {labels.map((l, i) => {
          const x0 = L + i * step + (step - bw) / 2;
          let acc = 0;
          return (
            <g key={l} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0}>
              <rect x={L + i * step} y={T} width={step} height={H - T - B} fill="transparent" />
              {series.map((s, k) => {
                const v = s.values[i] ?? 0; if (v <= 0) return null;
                const top = y(acc + v), bottom = y(acc); acc += v;
                return <rect key={s.name} x={x0} y={top} width={bw} height={Math.max(0, bottom - top - 2)} rx={k === series.length - 1 ? 4 : 0} fill={SERIES[k % 4]} opacity={hover === undefined || hover === i ? 1 : 0.55} />;
              })}
              <text x={x0 + bw / 2} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--mut)">{l}</text>
            </g>);
        })}
      </svg>
      {hover !== undefined && (
        <div className="chart-tip small" role="status" style={{ position: 'absolute', top: 30, insetInlineStart: `${Math.min(70, ((L + hover * step) / W) * 100)}%`, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 10, padding: '6px 10px', boxShadow: '0 2px 8px rgba(0,0,0,.12)', pointerEvents: 'none' }}>
          <b>{labels[hover]}</b>
          {series.map((s, k) => <div key={s.name}><i style={{ width: 8, height: 8, borderRadius: 2, background: SERIES[k % 4], display: 'inline-block', marginInlineEnd: 6 }} />{s.name}: <span className="ltr">{fmtV(s.values[hover] ?? 0)}</span></div>)}
        </div>)}
      <TableView title={tableTitle} labels={labels} series={series} fmtV={fmtV} />
    </div>
  );
}

/** Up to four lines on one axis, with a crosshair readout. */
export function Lines({ labels, series, fmtV, ariaLabel, tableTitle }: { labels: string[]; series: Series[]; fmtV: (n: number) => string; ariaLabel: string; tableTitle: string }) {
  const [hover, setHover] = useState<number>();
  const W = 640, H = 200, L = 36, R = 10, T = 10, B = 24;
  const max = niceMax(Math.max(...series.flatMap((s) => s.values), 0));
  const step = labels.length > 1 ? (W - L - R) / (labels.length - 1) : 0;
  const x = (i: number) => L + i * step, y = (v: number) => T + (1 - v / max) * (H - T - B);
  return (
    <div style={{ position: 'relative', direction: 'ltr' }}>
      <Legend names={series.map((s) => s.name)} />
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={ariaLabel} style={{ width: '100%', height: 'auto', display: 'block' }} onMouseLeave={() => setHover(undefined)}
        onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const px = ((e.clientX - r.left) / r.width) * W; setHover(Math.max(0, Math.min(labels.length - 1, Math.round((px - L) / (step || 1))))); }}>
        {[0, 0.5, 1].map((f) => <g key={f}><line x1={L} x2={W - R} y1={y(max * f)} y2={y(max * f)} stroke="var(--line)" strokeWidth="1" /><text x={L - 6} y={y(max * f) + 4} textAnchor="end" fontSize="11" fill="var(--mut)">{short(max * f)}</text></g>)}
        {labels.map((l, i) => (i % 2 === 0 || labels.length < 8) && <text key={l} x={x(i)} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--mut)">{l}</text>)}
        {hover !== undefined && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} stroke="var(--mut)" strokeWidth="1" strokeDasharray="3 3" />}
        {series.map((s, k) => <g key={s.name}>
          <polyline points={s.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')} fill="none" stroke={SERIES[k % 4]} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          {hover !== undefined && <circle cx={x(hover)} cy={y(s.values[hover] ?? 0)} r="4" fill={SERIES[k % 4]} stroke="var(--card)" strokeWidth="2" />}
        </g>)}
      </svg>
      {hover !== undefined && (
        <div className="chart-tip small" role="status" style={{ position: 'absolute', top: 30, insetInlineStart: `${Math.min(70, (x(hover) / W) * 100)}%`, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 10, padding: '6px 10px', boxShadow: '0 2px 8px rgba(0,0,0,.12)', pointerEvents: 'none' }}>
          <b>{labels[hover]}</b>
          {series.map((s, k) => <div key={s.name}><i style={{ width: 8, height: 8, borderRadius: 2, background: SERIES[k % 4], display: 'inline-block', marginInlineEnd: 6 }} />{s.name}: <span className="ltr">{fmtV(s.values[hover] ?? 0)}</span></div>)}
        </div>)}
      <TableView title={tableTitle} labels={labels} series={series} fmtV={fmtV} />
    </div>
  );
}
