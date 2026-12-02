import { useEffect, useId, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react'
import {
  plotFraction,
  plotInterpolate,
  samplePlot,
  type PlotPoint,
  type PlotRange,
} from '../../shared/plot-expression.ts'
import {
  arcSectorPath,
  formatPlotNumber,
  nicePlotRange,
  plotKindTitle,
  plotTicksFor,
  roundedBarPath,
  SERIES_COLOR_VARS,
  VISUAL_LINE_DASHES,
  type FunctionPlot,
  type NoteVisualToken,
  type PiePlot,
  type SafeThemedSvgArtifact,
  type ScatterPlot,
  type StatisticsPlot,
} from '../../shared/note-visual.ts'
import { mathMarkup } from '../note-math.ts'
import { InlineRichText } from './InlineRichText.tsx'

const CSS_THEME = {
  colors: SERIES_COLOR_VARS,
  grid: 'var(--atlas-grid)',
  axis: 'var(--atlas-subtle)',
  label: 'var(--atlas-muted)',
  surface: 'var(--atlas-surface)',
  band: 'var(--atlas-band)',
} as const

function markerShape(seriesIndex: number, cx: number, cy: number, r: number, color: string, fill: string) {
  const kind = seriesIndex % 3
  if (kind === 1) {
    return <rect x={cx - r} y={cy - r} width={r * 2} height={r * 2} rx={1} fill={fill} stroke={color} strokeWidth={1.6} />
  }
  if (kind === 2) {
    const d = r * 1.25
    return <polygon points={`${cx},${cy - d} ${cx + d},${cy} ${cx},${cy + d} ${cx - d},${cy}`} fill={fill} stroke={color} strokeWidth={1.6} />
  }
  return <circle cx={cx} cy={cy} r={r} fill={fill} stroke={color} strokeWidth={1.6} />
}

type TooltipState = {
  xPct: number
  yPct: number
  title: string
  rows: Array<{ color?: string; label: string; value: string }>
}

function Tooltip({ tip }: { tip: TooltipState | null }) {
  if (!tip) return null
  const flip = tip.xPct > 58
  return (
    <div
      className={`note-plot-tooltip${flip ? ' is-left' : ''}`}
      style={{
        left: `${Math.max(4, Math.min(96, tip.xPct))}%`,
        top: `${Math.max(8, Math.min(82, tip.yPct))}%`,
      }}
      aria-hidden="true"
    >
      <div className="note-plot-tooltip-title">{tip.title}</div>
      {tip.rows.map((row, index) => (
        <div className="note-plot-tooltip-row" key={index}>
          {row.color && <span className="note-plot-tooltip-dot" style={{ background: row.color }} />}
          <span className="note-plot-tooltip-label">{row.label}</span>
          <strong className="note-plot-tooltip-value">{row.value}</strong>
        </div>
      ))}
    </div>
  )
}

function pointerFraction(event: MouseEvent<SVGSVGElement>): { vx: number; vy: number; xPct: number; yPct: number } | undefined {
  const rect = event.currentTarget.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const viewBox = event.currentTarget.viewBox.baseVal
  const nx = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
  const ny = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
  return { vx: nx * viewBox.width, vy: ny * viewBox.height, xPct: nx * 100, yPct: ny * 100 }
}

function FunctionChart({
  plot,
  expressions,
  uid,
}: {
  plot: FunctionPlot
  expressions: NonNullable<NoteVisualToken['expressions']>
  uid: string
}) {
  const W = 360
  const H = 216
  const pad = { top: 18, right: 20, bottom: 28, left: 44 }
  const pw = W - pad.left - pad.right
  const ph = H - pad.top - pad.bottom
  const sx = (x: number) => pad.left + plotFraction(x, ...plot.xRange) * pw
  const sy = (y: number) => pad.top + (1 - plotFraction(y, ...plot.yRange)) * ph

  const sampled = useMemo(
    () => expressions.map(expr => samplePlot(expr, plot.xRange, plot.yRange)),
    [expressions, plot.xRange, plot.yRange],
  )
  const hasPoints = sampled.some(pieces => pieces.length > 0)
  const [hoverX, setHoverX] = useState<number | null>(null)
  const [tip, setTip] = useState<TooltipState | null>(null)

  const xTicks = plotTicksFor(plot.xRange, 4)
  const yTicks = plotTicksFor(plot.yRange, 4)
  const zeroX = plot.xRange[0] <= 0 && plot.xRange[1] >= 0 ? sx(0) : pad.left
  const zeroY = plot.yRange[0] <= 0 && plot.yRange[1] >= 0 ? sy(0) : pad.top + ph

  const activeDots = useMemo(() => {
    if (hoverX === null) return []
    const hits: Array<{ series: number; x: number; y: number }> = []
    sampled.forEach((pieces, series) => {
      let best: PlotPoint | undefined
      let bestDist = Infinity
      for (const piece of pieces) {
        for (const pt of piece) {
          const dist = Math.abs(pt[0] - hoverX)
          if (dist < bestDist) {
            bestDist = dist
            best = pt
          }
        }
      }
      if (best && bestDist <= (plot.xRange[1] - plot.xRange[0]) * 0.04) {
        hits.push({ series, x: best[0], y: best[1] })
      }
    })
    return hits
  }, [hoverX, sampled, plot.xRange])

  const onMove = (event: MouseEvent<SVGSVGElement>) => {
    const pos = pointerFraction(event)
    if (!pos || !hasPoints) return
    if (pos.vx < pad.left || pos.vx > pad.left + pw || pos.vy < pad.top || pos.vy > pad.top + ph) {
      setHoverX(null)
      setTip(null)
      return
    }
    const frac = (pos.vx - pad.left) / pw
    const xVal = plotInterpolate(plot.xRange[0], plot.xRange[1], frac)
    setHoverX(xVal)
    const rows: TooltipState['rows'] = []
    sampled.forEach((pieces, index) => {
      let best: PlotPoint | undefined
      let bestDist = Infinity
      for (const piece of pieces) {
        for (const pt of piece) {
          const dist = Math.abs(pt[0] - xVal)
          if (dist < bestDist) {
            bestDist = dist
            best = pt
          }
        }
      }
      if (best && bestDist <= (plot.xRange[1] - plot.xRange[0]) * 0.04) {
        const s = plot.series[index]
        rows.push({
          color: CSS_THEME.colors[index % CSS_THEME.colors.length],
          label: s.label ?? `y = ${s.expression}`,
          value: formatPlotNumber(best[1]),
        })
      }
    })
    setTip(rows.length ? { xPct: pos.xPct, yPct: pos.yPct, title: `x = ${formatPlotNumber(xVal)}`, rows } : null)
  }

  return (
    <>
      <div className="note-plot-surface" data-plot-art>
        <svg
          className="note-plot-svg"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={plot.title ?? plotKindTitle.function}
          onMouseMove={onMove}
          onMouseLeave={() => { setHoverX(null); setTip(null) }}
        >
          <defs>
            <clipPath id={`${uid}-clip`}>
              <rect x={pad.left} y={pad.top} width={pw} height={ph} />
            </clipPath>
          </defs>
          {yTicks.map((val, i) => {
            const y = sy(val)
            return (
              <g key={`y-${i}`}>
                <line x1={pad.left} y1={y} x2={pad.left + pw} y2={y} stroke={CSS_THEME.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
                <text x={pad.left - 7} y={y + 3.5} textAnchor="end" fontSize={9.5} fill={CSS_THEME.label} className="note-plot-tick">{formatPlotNumber(val)}</text>
              </g>
            )
          })}
          {xTicks.map((val, i) => {
            const x = sx(val)
            return (
              <g key={`x-${i}`}>
                <line x1={x} y1={pad.top} x2={x} y2={pad.top + ph} stroke={CSS_THEME.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
                <text x={x} y={pad.top + ph + 15} textAnchor="middle" fontSize={9.5} fill={CSS_THEME.label} className="note-plot-tick">{formatPlotNumber(val)}</text>
              </g>
            )
          })}
          <line x1={pad.left} y1={zeroY} x2={pad.left + pw + 6} y2={zeroY} stroke={CSS_THEME.axis} strokeWidth={1.25} />
          <line x1={zeroX} y1={pad.top - 5} x2={zeroX} y2={pad.top + ph} stroke={CSS_THEME.axis} strokeWidth={1.25} />
          <text x={pad.left + pw + 11} y={zeroY + 3.5} textAnchor="middle" fontSize={10} fontStyle="italic" fill={CSS_THEME.label}>x</text>
          <text x={zeroX} y={pad.top - 9} textAnchor="middle" fontSize={10} fontStyle="italic" fill={CSS_THEME.label}>y</text>

          <g clipPath={`url(#${uid}-clip)`}>
            {sampled.map((pieces, index) => {
              const color = CSS_THEME.colors[index % CSS_THEME.colors.length]
              const pathParts: string[] = []
              const isolated: PlotPoint[] = []
              for (const piece of pieces) {
                if (piece.length === 1) isolated.push(piece[0])
                else if (piece.length >= 2) {
                  pathParts.push(
                    piece.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${sx(px).toFixed(2)},${sy(py).toFixed(2)}`).join(''),
                  )
                }
              }
              return (
                <g key={index}>
                  {pathParts.length > 0 && (
                    <path
                      d={pathParts.join(' ')}
                      fill="none"
                      stroke={color}
                      strokeWidth={2.2}
                      strokeDasharray={VISUAL_LINE_DASHES[index % VISUAL_LINE_DASHES.length]}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                  {isolated.slice(0, 80).map(([px, py], j) => (
                    <circle key={j} cx={sx(px)} cy={sy(py)} r={2.6} fill={color} />
                  ))}
                </g>
              )
            })}
            {hoverX !== null && (
              <line x1={sx(hoverX)} y1={pad.top} x2={sx(hoverX)} y2={pad.top + ph} stroke={CSS_THEME.axis} strokeWidth={1} strokeDasharray="3 3" opacity={0.75} />
            )}
            {activeDots.map(dot => {
              const color = CSS_THEME.colors[dot.series % CSS_THEME.colors.length]
              return (
                <g key={dot.series}>
                  <circle cx={sx(dot.x)} cy={sy(dot.y)} r={5.5} fill={color} opacity={0.2} />
                  <circle cx={sx(dot.x)} cy={sy(dot.y)} r={3.2} fill={CSS_THEME.surface} stroke={color} strokeWidth={2} />
                </g>
              )
            })}
          </g>
        </svg>
        <Tooltip tip={tip} />
      </div>
      {!hasPoints && <p className="note-plot-status" role="status">此范围内没有可绘制的点</p>}
    </>
  )
}

function StatisticsChart({ plot, uid }: { plot: StatisticsPlot; uid: string }) {
  const W = 360
  const H = 216
  const pad = { top: 14, right: 16, bottom: 30, left: 44 }
  const pw = W - pad.left - pad.right
  const ph = H - pad.top - pad.bottom

  const values = plot.series.flatMap(item => item.values).filter((v): v is number => v !== null)
  const hasValues = values.length > 0
  const yRange: PlotRange = useMemo(() => {
    if (!values.length) return [0, 1]
    return nicePlotRange(Math.min(...values), Math.max(...values), plot.kind === 'bar' || plot.kind === 'area')
  }, [plot, values.length])

  const count = plot.categories.length
  const slotW = pw / Math.max(1, count)
  const sx = (index: number) => pad.left + (index + 0.5) * slotW
  const sy = (value: number) => pad.top + (1 - plotFraction(value, ...yRange)) * ph
  const baseValue = yRange[0] <= 0 && yRange[1] >= 0 ? 0 : yRange[0]
  const baseY = sy(baseValue)
  const yTicks = plotTicksFor(yRange, 4)
  const labelStep = Math.max(1, Math.ceil(count / 6))

  const [activeIndex, setActiveIndex] = useState<number | null>(null)
  const [tip, setTip] = useState<TooltipState | null>(null)

  const onMove = (event: MouseEvent<SVGSVGElement>) => {
    const pos = pointerFraction(event)
    if (!pos || !hasValues) return
    if (pos.vx < pad.left || pos.vx > pad.left + pw || pos.vy < pad.top || pos.vy > pad.top + ph) {
      setActiveIndex(null)
      setTip(null)
      return
    }
    const idx = Math.max(0, Math.min(count - 1, Math.floor((pos.vx - pad.left) / slotW)))
    setActiveIndex(idx)
    setTip({
      xPct: pos.xPct,
      yPct: pos.yPct,
      title: plot.categories[idx],
      rows: plot.series.map((s, si) => ({
        color: CSS_THEME.colors[si % CSS_THEME.colors.length],
        label: s.label,
        value: s.values[idx] === null ? '缺值' : `${formatPlotNumber(s.values[idx]!)}${s.unit ? ' ' + s.unit : ''}`,
      })),
    })
  }

  return (
    <>
      <div className="note-plot-surface" data-plot-art>
        <svg
          className="note-plot-svg"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={plot.title ?? plotKindTitle[plot.kind]}
          onMouseMove={onMove}
          onMouseLeave={() => { setActiveIndex(null); setTip(null) }}
        >
          <defs>
            {plot.series.map((_, si) => {
              const color = CSS_THEME.colors[si % CSS_THEME.colors.length]
              return (
                <linearGradient key={si} id={`${uid}-grad-${si}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={color} stopOpacity={plot.kind === 'bar' ? 0.92 : 0.3} />
                  <stop offset="100%" stopColor={color} stopOpacity={plot.kind === 'bar' ? 0.68 : 0.03} />
                </linearGradient>
              )
            })}
          </defs>

          {yTicks.map((val, i) => {
            const y = sy(val)
            return (
              <g key={`y-${i}`}>
                <line x1={pad.left} y1={y} x2={pad.left + pw} y2={y} stroke={CSS_THEME.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
                <text x={pad.left - 7} y={y + 3.5} textAnchor="end" fontSize={9.5} fill={CSS_THEME.label} className="note-plot-tick">{formatPlotNumber(val)}</text>
              </g>
            )
          })}

          {activeIndex !== null && (
            <rect
              x={pad.left + activeIndex * slotW}
              y={pad.top}
              width={slotW}
              height={ph}
              fill={CSS_THEME.band}
              rx={3}
            />
          )}

          <line x1={pad.left} y1={baseY} x2={pad.left + pw} y2={baseY} stroke={CSS_THEME.axis} strokeWidth={1.2} />
          <line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + ph} stroke={CSS_THEME.axis} strokeWidth={1.1} opacity={0.65} />

          {plot.kind === 'bar' ? (
            plot.series.map((item, si) => {
              const color = CSS_THEME.colors[si % CSS_THEME.colors.length]
              const groupSpan = Math.min(slotW * 0.72, 64)
              const barW = Math.max(4, (groupSpan - (plot.series.length - 1) * 3) / plot.series.length)
              const offset = -groupSpan / 2 + si * (barW + 3)
              return (
                <g key={si}>
                  {item.values.map((val, i) => {
                    if (val === null) return null
                    const cx = sx(i) + offset
                    const yVal = sy(val)
                    const top = Math.min(yVal, baseY)
                    const h = Math.abs(yVal - baseY)
                    const isActive = activeIndex === i
                    if (h < 0.8) {
                      return <line key={i} x1={cx} y1={baseY} x2={cx + barW} y2={baseY} stroke={color} strokeWidth={2} />
                    }
                    return (
                      <path
                        key={i}
                        d={roundedBarPath(cx, top, barW, h, 3.5, val >= baseValue)}
                        fill={`url(#${uid}-grad-${si})`}
                        stroke={color}
                        strokeWidth={isActive ? 1.4 : 0.6}
                        opacity={activeIndex === null || isActive ? 1 : 0.7}
                      />
                    )
                  })}
                </g>
              )
            })
          ) : (
            plot.series.map((item, si) => {
              const color = CSS_THEME.colors[si % CSS_THEME.colors.length]
              const segments: Array<Array<{ i: number; x: number; y: number }>> = [[]]
              item.values.forEach((val, i) => {
                if (val === null) {
                  if (segments.at(-1)?.length) segments.push([])
                  return
                }
                segments.at(-1)!.push({ i, x: sx(i), y: sy(val) })
              })
              const showAllDots = count <= 24
              return (
                <g key={si}>
                  {plot.kind === 'area' && segments.map((seg, k) => {
                    if (seg.length < 2) return null
                    const topPath = seg.map((p, j) => `${j === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join('')
                    const areaPath = `${topPath}L${seg.at(-1)!.x.toFixed(2)},${baseY.toFixed(2)}L${seg[0].x.toFixed(2)},${baseY.toFixed(2)}Z`
                    return <path key={`a-${k}`} d={areaPath} fill={`url(#${uid}-grad-${si})`} />
                  })}
                  {segments.map((seg, k) => {
                    if (seg.length < 2) return null
                    const d = seg.map((p, j) => `${j === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join('')
                    return (
                      <path
                        key={`l-${k}`}
                        d={d}
                        fill="none"
                        stroke={color}
                        strokeWidth={2.2}
                        strokeDasharray={VISUAL_LINE_DASHES[si % VISUAL_LINE_DASHES.length]}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )
                  })}
                  {segments.flat().map(pt => {
                    const isActive = activeIndex === pt.i
                    if (!showAllDots && !isActive && segments.every(seg => seg.length > 1)) return null
                    return (
                      <g key={`p-${pt.i}`}>
                        {isActive && <circle cx={pt.x} cy={pt.y} r={6} fill={color} opacity={0.2} />}
                        {markerShape(si, pt.x, pt.y, isActive ? 3.5 : 2.6, color, CSS_THEME.surface)}
                      </g>
                    )
                  })}
                </g>
              )
            })
          )}

          {plot.categories.map((cat, i) => {
            if (i % labelStep !== 0 && i !== count - 1) return null
            if (i === count - 1 && i > 0 && i % labelStep !== 0 && count - 1 - Math.floor((count - 1) / labelStep) * labelStep < labelStep * 0.45)
              return null
            const text = cat.length > 9 ? cat.slice(0, 8) + '…' : cat
            return (
              <text key={i} x={sx(i)} y={pad.top + ph + 16} textAnchor="middle" fontSize={9.5} fill={CSS_THEME.label}>
                {text}
              </text>
            )
          })}
        </svg>
        <Tooltip tip={tip} />
      </div>
      {!hasValues && <p className="note-plot-status" role="status">此图暂无可绘制的数据</p>}
    </>
  )
}

function ScatterChart({ plot, uid }: { plot: ScatterPlot; uid: string }) {
  const W = 360
  const H = 220
  const pad = { top: 14, right: 16, bottom: 32, left: 46 }
  const pw = W - pad.left - pad.right
  const ph = H - pad.top - pad.bottom

  const allPoints = plot.series.flatMap(s => s.points)
  const xRange = useMemo<PlotRange>(() => {
    if (plot.xRange) return plot.xRange
    const xs = allPoints.map(p => p[0])
    return xs.length ? nicePlotRange(Math.min(...xs), Math.max(...xs), false) : [0, 1]
  }, [plot.xRange, allPoints])
  const yRange = useMemo<PlotRange>(() => {
    if (plot.yRange) return plot.yRange
    const ys = allPoints.map(p => p[1])
    return ys.length ? nicePlotRange(Math.min(...ys), Math.max(...ys), false) : [0, 1]
  }, [plot.yRange, allPoints])

  const sx = (x: number) => pad.left + plotFraction(x, ...xRange) * pw
  const sy = (y: number) => pad.top + (1 - plotFraction(y, ...yRange)) * ph
  const xTicks = plotTicksFor(xRange, 4)
  const yTicks = plotTicksFor(yRange, 4)

  const [active, setActive] = useState<{ series: number; index: number } | null>(null)
  const [tip, setTip] = useState<TooltipState | null>(null)

  const onMove = (event: MouseEvent<SVGSVGElement>) => {
    const pos = pointerFraction(event)
    if (!pos) return
    let best: { series: number; index: number; dist: number; x: number; y: number } | undefined
    plot.series.forEach((s, si) => {
      s.points.forEach(([px, py], idx) => {
        const dist = Math.hypot(sx(px) - pos.vx, sy(py) - pos.vy)
        if (dist < 22 && (!best || dist < best.dist)) {
          best = { series: si, index: idx, dist, x: px, y: py }
        }
      })
    })
    if (!best) {
      setActive(null)
      setTip(null)
      return
    }
    setActive({ series: best.series, index: best.index })
    const s = plot.series[best.series]
    setTip({
      xPct: (sx(best.x) / W) * 100,
      yPct: (sy(best.y) / H) * 100,
      title: s.label,
      rows: [
        { color: CSS_THEME.colors[best.series % CSS_THEME.colors.length], label: plot.xLabel ?? 'x', value: formatPlotNumber(best.x) },
        { label: plot.yLabel ?? 'y', value: `${formatPlotNumber(best.y)}${s.unit ? ' ' + s.unit : ''}` },
      ],
    })
  }

  return (
    <div className="note-plot-surface" data-plot-art>
      <svg
        className="note-plot-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={plot.title ?? plotKindTitle.scatter}
        onMouseMove={onMove}
        onMouseLeave={() => { setActive(null); setTip(null) }}
      >
        <defs>
          <clipPath id={`${uid}-clip`}>
            <rect x={pad.left - 6} y={pad.top - 6} width={pw + 12} height={ph + 12} />
          </clipPath>
        </defs>
        {yTicks.map((val, i) => {
          const y = sy(val)
          return (
            <g key={`y-${i}`}>
              <line x1={pad.left} y1={y} x2={pad.left + pw} y2={y} stroke={CSS_THEME.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
              <text x={pad.left - 7} y={y + 3.5} textAnchor="end" fontSize={9.5} fill={CSS_THEME.label} className="note-plot-tick">{formatPlotNumber(val)}</text>
            </g>
          )
        })}
        {xTicks.map((val, i) => {
          const x = sx(val)
          return (
            <g key={`x-${i}`}>
              <line x1={x} y1={pad.top} x2={x} y2={pad.top + ph} stroke={CSS_THEME.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
              <text x={x} y={pad.top + ph + 15} textAnchor="middle" fontSize={9.5} fill={CSS_THEME.label} className="note-plot-tick">{formatPlotNumber(val)}</text>
            </g>
          )
        })}
        <line x1={pad.left} y1={pad.top + ph} x2={pad.left + pw} y2={pad.top + ph} stroke={CSS_THEME.axis} strokeWidth={1.2} />
        <line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + ph} stroke={CSS_THEME.axis} strokeWidth={1.2} />
        {plot.xLabel && <text x={pad.left + pw / 2} y={H - 3} textAnchor="middle" fontSize={9.5} fill={CSS_THEME.label}>{plot.xLabel}</text>}
        {plot.yLabel && <text x={11} y={pad.top + ph / 2} textAnchor="middle" fontSize={9.5} fill={CSS_THEME.label} transform={`rotate(-90 11 ${pad.top + ph / 2})`}>{plot.yLabel}</text>}

        <g clipPath={`url(#${uid}-clip)`}>
          {plot.series.map((s, si) => {
            const color = CSS_THEME.colors[si % CSS_THEME.colors.length]
            return (
              <g key={si}>
                {s.points.map(([px, py], idx) => {
                  const cx = sx(px)
                  const cy = sy(py)
                  const isActive = active?.series === si && active.index === idx
                  return (
                    <g key={idx} opacity={active && !isActive ? 0.55 : 0.92}>
                      {isActive && <circle cx={cx} cy={cy} r={7} fill={color} opacity={0.22} />}
                      {markerShape(si, cx, cy, isActive ? 4.2 : 3.2, color, color)}
                    </g>
                  )
                })}
              </g>
            )
          })}
        </g>
      </svg>
      <Tooltip tip={tip} />
    </div>
  )
}

function PieChart({ plot }: { plot: PiePlot }) {
  const W = 320
  const H = 188
  const cx = W / 2
  const cy = H / 2
  const outerR = 72
  const innerR = plot.kind === 'donut' ? 42 : 0
  const total = plot.items.reduce((sum, item) => sum + item.value, 0)
  const nonZeroCount = plot.items.filter(item => item.value > 0).length
  const [active, setActive] = useState<number | null>(null)
  const [tip, setTip] = useState<TooltipState | null>(null)

  const slices = useMemo(() => {
    let angle = -Math.PI / 2
    return plot.items.map((item, index) => {
      const share = total > 0 ? item.value / total : 0
      const span = share * Math.PI * 2
      const start = angle
      const end = angle + span
      angle = end
      return {
        index,
        item,
        share,
        start,
        end,
        mid: (start + end) / 2,
        color: CSS_THEME.colors[index % CSS_THEME.colors.length],
      }
    })
  }, [plot.items, total])

  const activeSlice = active !== null ? slices[active] : undefined

  return (
    <div className="note-plot-surface" data-plot-art>
      <svg
        className="note-plot-svg note-plot-svg-pie"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={plot.title ?? plotKindTitle[plot.kind]}
        onMouseLeave={() => { setActive(null); setTip(null) }}
      >
        {slices.map(slice => {
          if (slice.item.value <= 0) return null
          const isActive = active === slice.index
          const shift = isActive && nonZeroCount > 1 ? 4.5 : 0
          const tx = Math.cos(slice.mid) * shift
          const ty = Math.sin(slice.mid) * shift
          const handleHover = () => {
            setActive(slice.index)
            const px = ((cx + Math.cos(slice.mid) * (outerR * 0.72)) / W) * 100
            const py = ((cy + Math.sin(slice.mid) * (outerR * 0.72)) / H) * 100
            setTip({
              xPct: px,
              yPct: py,
              title: slice.item.label,
              rows: [{
                color: slice.color,
                label: `${(slice.share * 100).toFixed(1)}%`,
                value: `${formatPlotNumber(slice.item.value)}${plot.unit ? ' ' + plot.unit : ''}`,
              }],
            })
          }
          if (nonZeroCount === 1) {
            return (
              <g key={slice.index} onMouseEnter={handleHover} style={{ cursor: 'pointer' }}>
                <circle cx={cx} cy={cy} r={outerR} fill={slice.color} />
                {innerR > 0 && <circle cx={cx} cy={cy} r={innerR} fill={CSS_THEME.surface} />}
              </g>
            )
          }
          return (
            <path
              key={slice.index}
              d={arcSectorPath(cx, cy, outerR, innerR, slice.start, slice.end)}
              fill={slice.color}
              stroke={CSS_THEME.surface}
              strokeWidth={1.6}
              transform={`translate(${tx.toFixed(2)} ${ty.toFixed(2)})`}
              opacity={active === null || isActive ? 0.94 : 0.62}
              style={{ transition: 'transform 140ms ease, opacity 140ms ease', cursor: 'pointer' }}
              onMouseEnter={handleHover}
            />
          )
        })}
        {plot.kind === 'donut' && (
          <g pointerEvents="none">
            <text x={cx} y={cy - 3} textAnchor="middle" fontSize={14} fontWeight={700} fill={CSS_THEME.axis} className="note-plot-donut-main">
              {activeSlice ? `${(activeSlice.share * 100).toFixed(1)}%` : formatPlotNumber(total)}
            </text>
            <text x={cx} y={cy + 13} textAnchor="middle" fontSize={9.5} fill={CSS_THEME.label}>
              {activeSlice
                ? (activeSlice.item.label.length > 8 ? activeSlice.item.label.slice(0, 7) + '…' : activeSlice.item.label)
                : (plot.unit ? `总计 (${plot.unit})` : '总计')}
            </text>
          </g>
        )}
      </svg>
      <Tooltip tip={tip} />
    </div>
  )
}

export type VisualControls = {
  remove: () => void
  startDrag: (event: DragEvent<HTMLButtonElement>) => void
  endDrag: () => void
}

export function NoteVisual({
  token,
  onReference,
  controls,
}: {
  token: NoteVisualToken
  onReference?: (artifact: SafeThemedSvgArtifact) => void
  controls?: VisualControls
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const root = useRef<HTMLElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState(false)
  useEffect(() => { if (menu) button.current?.focus({ preventScroll: true }) }, [menu])

  const { artifact } = token
  if (!artifact) {
    return (
      <figure className="note-plot note-plot-invalid">
        <figcaption>{token.error ?? '图块无法读取'}</figcaption>
        <pre><code>{token.source}</code></pre>
      </figure>
    )
  }

  const { title, plot } = artifact
  const hasFormulaTitle = title.includes('$') || title.includes('\\(')
  const close = () => { setMenu(false); root.current?.focus({ preventScroll: true }) }
  const open = () => {
    const selection = root.current?.ownerDocument.getSelection()
    if (selection?.anchorNode && root.current?.closest('.inspector')?.contains(selection.anchorNode))
      selection.removeAllRanges()
    setMenu(true)
  }

  return (
    <figure
      className={`note-plot${artifact.kind === 'svg' ? ' note-visual-svg-figure' : ''}`}
      ref={root}
      data-note-plot={artifact.id}
      data-visual-kind={artifact.kind}
      tabIndex={onReference ? 0 : undefined}
      aria-label={title}
      onContextMenu={onReference ? event => { event.preventDefault(); event.stopPropagation(); open() } : undefined}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false) }}
      onKeyDown={onReference ? event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault(); event.stopPropagation(); open()
        } else if (menu && event.key === 'Escape') {
          event.preventDefault(); event.stopPropagation(); close()
        }
      } : undefined}
    >
      <figcaption>{hasFormulaTitle ? <InlineRichText text={title} /> : title}</figcaption>

      {artifact.kind === 'svg' || !plot ? (
        <div
          className="note-plot-surface note-visual-svg-surface"
          data-plot-art
          dangerouslySetInnerHTML={{ __html: artifact.svg }}
        />
      ) : plot.kind === 'function' ? (
        <FunctionChart plot={plot} expressions={artifact.expressions ?? []} uid={uid} />
      ) : plot.kind === 'scatter' ? (
        <ScatterChart plot={plot} uid={uid} />
      ) : plot.kind === 'pie' || plot.kind === 'donut' ? (
        <PieChart plot={plot} />
      ) : (
        <StatisticsChart plot={plot} uid={uid} />
      )}

      {artifact.legend && artifact.legend.length > 0 && (
        <ul className="note-plot-legend">
          {artifact.legend.map((item, i) => {
            const html = item.formulaTex ? mathMarkup(item.formulaTex, false) : null
            return (
              <li key={i}>
                <span className="note-plot-key" style={{ color: item.colorVar }} data-plot-art aria-hidden="true">{item.symbol}</span>
                {item.label && <span>{item.label}</span>}
                {item.formulaSource && (
                  <span
                    className="note-plot-formula"
                    data-note-formula={item.formulaSource}
                    dangerouslySetInnerHTML={html ? { __html: html } : undefined}
                  >
                    {html ? undefined : item.formulaSource}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {artifact.rangeText && <p className="note-plot-range">{artifact.rangeText}</p>}

      {artifact.table && (
        <details className="note-plot-data">
          <summary>数据</summary>
          <table>
            <thead>
              <tr>
                {artifact.table.headers.map((header, i) => (
                  <th scope="col" key={i}>{header}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {artifact.table.rows.map((row, ri) => (
                <tr key={ri}>
                  <th scope="row">{row[0]}</th>
                  {row.slice(1).map((cell, ci) => (
                    <td key={ci}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      {menu && onReference && (
        <div className="note-plot-menu" role="menu" aria-label="图块操作">
          <button type="button" role="menuitem" ref={button} onClick={() => { close(); onReference(artifact) }}>添加到 DSH 提问框</button>
        </div>
      )}
      {controls && (
        <div className="note-plot-controls" data-plot-art>
          <button
            className="note-plot-drag"
            type="button"
            draggable
            aria-label="拖动图表"
            title="拖动图表"
            onDragStart={controls.startDrag}
            onDragEnd={controls.endDrag}
          >⠿</button>
          <button type="button" aria-label="删除图表" title="删除图表" onClick={controls.remove}>×</button>
        </div>
      )}
    </figure>
  )
}
