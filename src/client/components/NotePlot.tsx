import { useEffect, useId, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react'
import {
  plotExpressionTex,
  plotFraction,
  plotInterpolate,
  samplePlot,
  type PlotPoint,
  type PlotRange,
} from '../../shared/plot-expression.ts'
import {
  plotKindTitle,
  type FunctionPlot,
  type PiePlot,
  type PlotData,
  type PlotToken,
  type ScatterPlot,
  type StatisticsPlot,
} from '../../shared/note-plot.ts'
import { mathMarkup } from '../note-math.ts'
import { useAtlasThemeContext } from '../theme.ts'

const LIGHT_COLORS = ['#557b97', '#b56b4d', '#5d876f', '#8e7396', '#b38b4d', '#6b858e'] as const
const DARK_COLORS = ['#7eb0d4', '#df9172', '#7eb592', '#b996c2', '#d7b06d', '#8bb2be'] as const
const LINE_DASHES = [undefined, '5 3', '2 2.5'] as const

type ChartTheme = {
  colors: readonly string[]
  grid: string
  axis: string
  label: string
  surface: string
  band: string
}

function chartTheme(dark: boolean): ChartTheme {
  return dark
    ? {
        colors: DARK_COLORS,
        grid: '#34302a',
        axis: '#7c7265',
        label: '#a79e90',
        surface: '#22201c',
        band: 'rgba(235, 230, 220, 0.05)',
      }
    : {
        colors: LIGHT_COLORS,
        grid: '#e7e0d3',
        axis: '#9a8f7f',
        label: '#766c5f',
        surface: '#fcfaf4',
        band: 'rgba(90, 74, 52, 0.045)',
      }
}

function formatNumber(value: number): string {
  if (Object.is(value, -0) || value === 0) return '0'
  const abs = Math.abs(value)
  if (abs >= 1e5 || (abs > 0 && abs < 1e-2)) return value.toExponential(1)
  return String(Number(value.toPrecision(4)))
}

function niceRange(lo: number, hi: number, includeZero = false): PlotRange {
  let min = includeZero ? Math.min(0, lo) : lo
  let max = includeZero ? Math.max(0, hi) : hi
  if (min === max) {
    if (min > 0) min = 0
    else if (max < 0) max = 0
    else return [0, 1]
  }
  const span = max - min
  const pad = span * 0.08
  if (!includeZero || min < 0) min -= pad
  if (!includeZero || max > 0) max += pad
  const rawStep = (max - min) / 4
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(rawStep, 1e-12)))
  const norm = rawStep / magnitude
  const niceStep = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * magnitude
  const niceMin = Math.floor(min / niceStep) * niceStep
  const niceMax = Math.ceil(max / niceStep) * niceStep
  return niceMin < niceMax ? [niceMin, niceMax] : [min, max]
}

function ticksFor(range: PlotRange, steps = 4): number[] {
  return Array.from({ length: steps + 1 }, (_, i) => plotInterpolate(range[0], range[1], i / steps))
}

function roundedBarPath(x: number, y: number, w: number, h: number, radius: number, roundTop: boolean): string {
  const r = Math.min(radius, w / 2, h)
  if (r <= 0.1) return `M${x},${y}h${w}v${h}h${-w}Z`
  if (roundTop) {
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
  }
  return `M${x},${y}H${x + w}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x + r}Q${x},${y + h} ${x},${y + h - r}Z`
}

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
  theme,
  uid,
}: {
  plot: FunctionPlot
  expressions: NonNullable<PlotToken['expressions']>
  theme: ChartTheme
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

  const xTicks = ticksFor(plot.xRange, 4)
  const yTicks = ticksFor(plot.yRange, 4)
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
          color: theme.colors[index % theme.colors.length],
          label: s.label ?? `y = ${s.expression}`,
          value: formatNumber(best[1]),
        })
      }
    })
    setTip(rows.length ? { xPct: pos.xPct, yPct: pos.yPct, title: `x = ${formatNumber(xVal)}`, rows } : null)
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
                <line x1={pad.left} y1={y} x2={pad.left + pw} y2={y} stroke={theme.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
                <text x={pad.left - 7} y={y + 3.5} textAnchor="end" fontSize={9.5} fill={theme.label} className="note-plot-tick">{formatNumber(val)}</text>
              </g>
            )
          })}
          {xTicks.map((val, i) => {
            const x = sx(val)
            return (
              <g key={`x-${i}`}>
                <line x1={x} y1={pad.top} x2={x} y2={pad.top + ph} stroke={theme.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
                <text x={x} y={pad.top + ph + 15} textAnchor="middle" fontSize={9.5} fill={theme.label} className="note-plot-tick">{formatNumber(val)}</text>
              </g>
            )
          })}
          <line x1={pad.left} y1={zeroY} x2={pad.left + pw + 6} y2={zeroY} stroke={theme.axis} strokeWidth={1.25} />
          <line x1={zeroX} y1={pad.top - 5} x2={zeroX} y2={pad.top + ph} stroke={theme.axis} strokeWidth={1.25} />
          <text x={pad.left + pw + 11} y={zeroY + 3.5} textAnchor="middle" fontSize={10} fontStyle="italic" fill={theme.label}>x</text>
          <text x={zeroX} y={pad.top - 9} textAnchor="middle" fontSize={10} fontStyle="italic" fill={theme.label}>y</text>

          <g clipPath={`url(#${uid}-clip)`}>
            {sampled.map((pieces, index) => {
              const color = theme.colors[index % theme.colors.length]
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
                      strokeDasharray={LINE_DASHES[index % LINE_DASHES.length]}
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
              <line x1={sx(hoverX)} y1={pad.top} x2={sx(hoverX)} y2={pad.top + ph} stroke={theme.axis} strokeWidth={1} strokeDasharray="3 3" opacity={0.75} />
            )}
            {activeDots.map(dot => {
              const color = theme.colors[dot.series % theme.colors.length]
              return (
                <g key={dot.series}>
                  <circle cx={sx(dot.x)} cy={sy(dot.y)} r={5.5} fill={color} opacity={0.2} />
                  <circle cx={sx(dot.x)} cy={sy(dot.y)} r={3.2} fill={theme.surface} stroke={color} strokeWidth={2} />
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

function StatisticsChart({
  plot,
  theme,
  uid,
}: {
  plot: StatisticsPlot
  theme: ChartTheme
  uid: string
}) {
  const W = 360
  const H = 216
  const pad = { top: 14, right: 16, bottom: 30, left: 44 }
  const pw = W - pad.left - pad.right
  const ph = H - pad.top - pad.bottom

  const values = plot.series.flatMap(item => item.values).filter((v): v is number => v !== null)
  const hasValues = values.length > 0
  const yRange: PlotRange = useMemo(() => {
    if (!values.length) return [0, 1]
    return niceRange(Math.min(...values), Math.max(...values), plot.kind === 'bar' || plot.kind === 'area')
  }, [plot, values.length])

  const count = plot.categories.length
  const slotW = pw / Math.max(1, count)
  const sx = (index: number) => pad.left + (index + 0.5) * slotW
  const sy = (value: number) => pad.top + (1 - plotFraction(value, ...yRange)) * ph
  const baseValue = yRange[0] <= 0 && yRange[1] >= 0 ? 0 : yRange[0]
  const baseY = sy(baseValue)
  const yTicks = ticksFor(yRange, 4)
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
        color: theme.colors[si % theme.colors.length],
        label: s.label,
        value: s.values[idx] === null ? '缺值' : `${formatNumber(s.values[idx]!)}${s.unit ? ' ' + s.unit : ''}`,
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
              const color = theme.colors[si % theme.colors.length]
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
                <line x1={pad.left} y1={y} x2={pad.left + pw} y2={y} stroke={theme.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
                <text x={pad.left - 7} y={y + 3.5} textAnchor="end" fontSize={9.5} fill={theme.label} className="note-plot-tick">{formatNumber(val)}</text>
              </g>
            )
          })}

          {activeIndex !== null && (
            <rect
              x={pad.left + activeIndex * slotW}
              y={pad.top}
              width={slotW}
              height={ph}
              fill={theme.band}
              rx={3}
            />
          )}

          <line x1={pad.left} y1={baseY} x2={pad.left + pw} y2={baseY} stroke={theme.axis} strokeWidth={1.2} />
          <line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + ph} stroke={theme.axis} strokeWidth={1.1} opacity={0.65} />

          {plot.kind === 'bar' ? (
            plot.series.map((item, si) => {
              const color = theme.colors[si % theme.colors.length]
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
              const color = theme.colors[si % theme.colors.length]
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
                        strokeDasharray={LINE_DASHES[si % LINE_DASHES.length]}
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
                        {markerShape(si, pt.x, pt.y, isActive ? 3.5 : 2.6, color, theme.surface)}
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
              <text key={i} x={sx(i)} y={pad.top + ph + 16} textAnchor="middle" fontSize={9.5} fill={theme.label}>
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

function ScatterChart({ plot, theme, uid }: { plot: ScatterPlot; theme: ChartTheme; uid: string }) {
  const W = 360
  const H = 220
  const pad = { top: 14, right: 16, bottom: 32, left: 46 }
  const pw = W - pad.left - pad.right
  const ph = H - pad.top - pad.bottom

  const allPoints = plot.series.flatMap(s => s.points)
  const xRange = useMemo<PlotRange>(() => {
    if (plot.xRange) return plot.xRange
    const xs = allPoints.map(p => p[0])
    return xs.length ? niceRange(Math.min(...xs), Math.max(...xs), false) : [0, 1]
  }, [plot.xRange, allPoints])
  const yRange = useMemo<PlotRange>(() => {
    if (plot.yRange) return plot.yRange
    const ys = allPoints.map(p => p[1])
    return ys.length ? niceRange(Math.min(...ys), Math.max(...ys), false) : [0, 1]
  }, [plot.yRange, allPoints])

  const sx = (x: number) => pad.left + plotFraction(x, ...xRange) * pw
  const sy = (y: number) => pad.top + (1 - plotFraction(y, ...yRange)) * ph
  const xTicks = ticksFor(xRange, 4)
  const yTicks = ticksFor(yRange, 4)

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
        { color: theme.colors[best.series % theme.colors.length], label: plot.xLabel ?? 'x', value: formatNumber(best.x) },
        { label: plot.yLabel ?? 'y', value: `${formatNumber(best.y)}${s.unit ? ' ' + s.unit : ''}` },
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
              <line x1={pad.left} y1={y} x2={pad.left + pw} y2={y} stroke={theme.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
              <text x={pad.left - 7} y={y + 3.5} textAnchor="end" fontSize={9.5} fill={theme.label} className="note-plot-tick">{formatNumber(val)}</text>
            </g>
          )
        })}
        {xTicks.map((val, i) => {
          const x = sx(val)
          return (
            <g key={`x-${i}`}>
              <line x1={x} y1={pad.top} x2={x} y2={pad.top + ph} stroke={theme.grid} strokeWidth={1} strokeDasharray={i === 0 ? undefined : '2.5 3'} />
              <text x={x} y={pad.top + ph + 15} textAnchor="middle" fontSize={9.5} fill={theme.label} className="note-plot-tick">{formatNumber(val)}</text>
            </g>
          )
        })}
        <line x1={pad.left} y1={pad.top + ph} x2={pad.left + pw} y2={pad.top + ph} stroke={theme.axis} strokeWidth={1.2} />
        <line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + ph} stroke={theme.axis} strokeWidth={1.2} />
        {plot.xLabel && <text x={pad.left + pw / 2} y={H - 3} textAnchor="middle" fontSize={9.5} fill={theme.label}>{plot.xLabel}</text>}
        {plot.yLabel && <text x={11} y={pad.top + ph / 2} textAnchor="middle" fontSize={9.5} fill={theme.label} transform={`rotate(-90 11 ${pad.top + ph / 2})`}>{plot.yLabel}</text>}

        <g clipPath={`url(#${uid}-clip)`}>
          {plot.series.map((s, si) => {
            const color = theme.colors[si % theme.colors.length]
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

function arcSectorPath(cx: number, cy: number, outerR: number, innerR: number, startAngle: number, endAngle: number): string {
  const large = endAngle - startAngle > Math.PI ? 1 : 0
  const x1 = cx + outerR * Math.cos(startAngle)
  const y1 = cy + outerR * Math.sin(startAngle)
  const x2 = cx + outerR * Math.cos(endAngle)
  const y2 = cy + outerR * Math.sin(endAngle)
  if (innerR <= 0) {
    return `M${cx},${cy}L${x1.toFixed(2)},${y1.toFixed(2)}A${outerR},${outerR} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)}Z`
  }
  const ix1 = cx + innerR * Math.cos(endAngle)
  const iy1 = cy + innerR * Math.sin(endAngle)
  const ix2 = cx + innerR * Math.cos(startAngle)
  const iy2 = cy + innerR * Math.sin(startAngle)
  return `M${x1.toFixed(2)},${y1.toFixed(2)}A${outerR},${outerR} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)}L${ix1.toFixed(2)},${iy1.toFixed(2)}A${innerR},${innerR} 0 ${large} 0 ${ix2.toFixed(2)},${iy2.toFixed(2)}Z`
}

function PieChart({ plot, theme }: { plot: PiePlot; theme: ChartTheme }) {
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
        color: theme.colors[index % theme.colors.length],
      }
    })
  }, [plot.items, total, theme.colors])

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
                value: `${formatNumber(slice.item.value)}${plot.unit ? ' ' + plot.unit : ''}`,
              }],
            })
          }
          if (nonZeroCount === 1) {
            return (
              <g key={slice.index} onMouseEnter={handleHover} style={{ cursor: 'pointer' }}>
                <circle cx={cx} cy={cy} r={outerR} fill={slice.color} />
                {innerR > 0 && <circle cx={cx} cy={cy} r={innerR} fill={theme.surface} />}
              </g>
            )
          }
          return (
            <path
              key={slice.index}
              d={arcSectorPath(cx, cy, outerR, innerR, slice.start, slice.end)}
              fill={slice.color}
              stroke={theme.surface}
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
            <text x={cx} y={cy - 3} textAnchor="middle" fontSize={14} fontWeight={700} fill={theme.axis} className="note-plot-donut-main">
              {activeSlice ? `${(activeSlice.share * 100).toFixed(1)}%` : formatNumber(total)}
            </text>
            <text x={cx} y={cy + 13} textAnchor="middle" fontSize={9.5} fill={theme.label}>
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

type PlotControls = { remove: () => void; startDrag: (event: DragEvent<HTMLButtonElement>) => void; endDrag: () => void }

export function NotePlot({ token, onReference, controls }: { token: PlotToken; onReference?: (data: PlotData) => void; controls?: PlotControls }) {
  const { dark } = useAtlasThemeContext()
  const theme = chartTheme(dark)
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const root = useRef<HTMLElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState(false)
  useEffect(() => { if (menu) button.current?.focus({ preventScroll: true }) }, [menu])
  const { data } = token
  if (!data) return (
    <figure className="note-plot note-plot-invalid">
      <figcaption>{token.error ?? '图块无法读取'}</figcaption>
      <pre><code>{token.source}</code></pre>
    </figure>
  )
  const title = data.title ?? plotKindTitle[data.kind]
  const close = () => { setMenu(false); root.current?.focus({ preventScroll: true }) }
  const open = () => {
    const selection = root.current?.ownerDocument.getSelection()
    if (selection?.anchorNode && root.current?.closest('.inspector')?.contains(selection.anchorNode))
      selection.removeAllRanges()
    setMenu(true)
  }
  const pieTotal = data.kind === 'pie' || data.kind === 'donut'
    ? data.items.reduce((sum, item) => sum + item.value, 0)
    : 0

  return (
    <figure
      className="note-plot"
      ref={root}
      data-note-plot={data.id}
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
      <figcaption>{title}</figcaption>
      {data.kind === 'function' ? (
        <FunctionChart plot={data} expressions={token.expressions ?? []} theme={theme} uid={uid} />
      ) : data.kind === 'scatter' ? (
        <ScatterChart plot={data} theme={theme} uid={uid} />
      ) : data.kind === 'pie' || data.kind === 'donut' ? (
        <PieChart plot={data} theme={theme} />
      ) : (
        <StatisticsChart plot={data} theme={theme} uid={uid} />
      )}

      <ul className="note-plot-legend">
        {data.kind === 'function' ? data.series.map((item, i) => {
          const formula = token.expressions?.[i]
          const html = formula && mathMarkup('y=' + plotExpressionTex(formula), false)
          return (
            <li key={i}>
              <span className="note-plot-key" style={{ color: theme.colors[i % theme.colors.length] }} data-plot-art aria-hidden="true">{['━', '┄', '┅'][i % 3]}</span>
              {item.label && <span>{item.label}</span>}
              <span
                className="note-plot-formula"
                data-note-formula={'y = ' + item.expression}
                dangerouslySetInnerHTML={html ? { __html: html } : undefined}
              >
                {html ? undefined : 'y = ' + item.expression}
              </span>
            </li>
          )
        }) : data.kind === 'pie' || data.kind === 'donut' ? data.items.map((item, i) => {
          const pct = pieTotal > 0 ? ((item.value / pieTotal) * 100).toFixed(1) : '0.0'
          return (
            <li key={i}>
              <span className="note-plot-key" style={{ color: theme.colors[i % theme.colors.length] }} data-plot-art aria-hidden="true">●</span>
              <span>{item.label} {pct}%</span>
            </li>
          )
        }) : data.series.map((item, i) => (
          <li key={i}>
            <span className="note-plot-key" style={{ color: theme.colors[i % theme.colors.length] }} data-plot-art aria-hidden="true">{['●', '■', '◆'][i % 3]}</span>
            <span>{item.label}{item.unit && '（' + item.unit + '）'}</span>
          </li>
        ))}
      </ul>

      {data.kind === 'function' ? (
        <p className="note-plot-range">x ∈ [{data.xRange.join(', ')}]，y ∈ [{data.yRange.join(', ')}]</p>
      ) : data.kind === 'scatter' ? (
        <details className="note-plot-data">
          <summary>数据</summary>
          <table>
            <thead>
              <tr>
                <th scope="col">系列</th>
                <th scope="col">{data.xLabel ?? 'X'}</th>
                <th scope="col">{data.yLabel ?? 'Y'}</th>
              </tr>
            </thead>
            <tbody>
              {data.series.flatMap((item, si) =>
                item.points.map(([x, y], pi) => (
                  <tr key={`${si}-${pi}`}>
                    <th scope="row">{item.label}</th>
                    <td>{formatNumber(x)}</td>
                    <td>{formatNumber(y)}{item.unit ? ` ${item.unit}` : ''}</td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </details>
      ) : data.kind === 'pie' || data.kind === 'donut' ? (
        <details className="note-plot-data">
          <summary>数据</summary>
          <table>
            <thead>
              <tr>
                <th scope="col">类目</th>
                <th scope="col">数值{data.unit ? `（${data.unit}）` : ''}</th>
                <th scope="col">占比</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((item, index) => (
                <tr key={index}>
                  <th scope="row">{item.label}</th>
                  <td>{formatNumber(item.value)}</td>
                  <td>{pieTotal > 0 ? ((item.value / pieTotal) * 100).toFixed(1) : '0.0'}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : (
        <details className="note-plot-data">
          <summary>数据</summary>
          <table>
            <thead>
              <tr>
                <th scope="col">类目</th>
                {data.series.map((item, index) => (
                  <th scope="col" key={index}>{item.label}{item.unit && '（' + item.unit + '）'}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.categories.map((label, index) => (
                <tr key={index}>
                  <th scope="row">{label}</th>
                  {data.series.map((item, series) => (
                    <td key={series}>{item.values[index] ?? '缺值'}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      {menu && onReference && (
        <div className="note-plot-menu" role="menu" aria-label="图块操作">
          <button type="button" role="menuitem" ref={button} onClick={() => { close(); onReference(data) }}>添加到 DSH 提问框</button>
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
