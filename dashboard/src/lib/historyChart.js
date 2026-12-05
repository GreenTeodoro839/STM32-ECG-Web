/* ==========================================================================
   历史三轨联动图表（心率 / 温度·湿度 / 体动强度，共享时间轴与十字准星）
   · 三个独立 grid = 小倍数（small multiples），绝不使用双 Y 轴
   · 每个实体一条折线；SDRAM 补传段（source === 'backfill'）画为青色线段
     （与实时线段共享端点、首尾相连），并叠加青色色带作为二次编码
     （色觉障碍下仍可辨认）。ECharts 的 visualMap 只能按 x/y 维度给折线着色，
     因此这里用「实时 / 补传」成对序列实现，而不是第 3 维着色。
   · 温度实线 / 湿度虚线：同图两条线的非颜色二次编码
   · 仅曲线末端做直接标注（endLabel），其余数值由轴、十字准星与数据表承载
   ========================================================================== */
import { FONT } from '../core/colors'
import { tipEl, fmtTipTime } from './echarts'

export const DARK = {
  surface: '#11161d',
  ink: '#e9eff7',
  ink2: '#9fb0c6',
  ink3: '#7f8fa4',
  grid: 'rgba(154,184,220,0.10)',
  axis: 'rgba(154,184,220,0.17)',
  hr: '#338ced',
  temp: '#a285f7',
  humi: '#00a888',
  motion: '#dfe6f0',
  backfill: '#27d3f2',
  band: 'rgba(39,211,242,0.13)',
  normal: 'rgba(51,140,237,0.045)',
  motionArea: 'rgba(223,230,240,0.10)',
  amber: '#f5b545',
  red: '#ff4d5e',
}

export const LIGHT = {
  surface: '#ffffff',
  ink: '#1b2430',
  ink2: '#55627a',
  ink3: '#7b879c',
  grid: '#e6ebf2',
  axis: '#c5cdd9',
  hr: '#1f6fc4',
  temp: '#7a4fd6',
  humi: '#0b8a74',
  motion: '#5b6b80',
  backfill: '#0a9cbd',
  band: 'rgba(10,156,189,0.13)',
  normal: 'rgba(31,111,196,0.06)',
  motionArea: 'rgba(91,107,128,0.10)',
  amber: '#c98a0a',
  red: '#d92638',
}

const BF = '（SDRAM 补传）'
const r1 = (v) => String(Math.round(v * 10) / 10)

/**
 * 从行数组提取补传区间（用于青色色带）
 * @param {object[]} rows 升序时序行
 * @param {{minFrac?: number, labelColor?: string}} [opt] 宽度 ≥ 时间跨度 minFrac 的补传段加文字标注
 */
export function backfillAreas(rows, { minFrac = 0, labelColor } = {}) {
  const out = []
  let a = null
  const span = rows.length > 1 ? rows[rows.length - 1].t_ms - rows[0].t_ms : 0
  const pair = (seg) => {
    const wide = minFrac > 0 && span > 0 && (seg[1] - seg[0]) / span >= minFrac
    const label = wide && labelColor ? { label: { show: true, position: 'insideTop', distance: 4, color: labelColor, fontSize: 10, formatter: 'SDRAM 补传' } } : {}
    return [{ xAxis: seg[0] }, { xAxis: seg[1] + 1000, ...label }]
  }
  for (const r of rows) {
    if (r.source === 'backfill') {
      if (!a) a = [r.t_ms, r.t_ms]
      else a[1] = r.t_ms
    } else if (a) {
      out.push(pair(a))
      a = null
    }
  }
  if (a) out.push(pair(a))
  return out
}

/**
 * @param {object} p
 * @param {{hr: SeriesPair, temp: SeriesPair, humi: SeriesPair, motion: SeriesPair}} p.s  buildSeries() 的 {live, backfill}
 * @param {object} p.areas  backfillAreas(rows)
 * @param {{t:number,sev:string}[]} [p.events] 报警事件（在心率轨顶部标记）
 * @param {object} p.thr  {lo, hi, tempHigh, tempLow, humiHigh}
 * @param {object} p.theme  DARK | LIGHT
 * @param {{start:number,end:number}=} [p.zoom] 保留上次的缩放区间
 * @param {boolean} [p.print] 打印模式（无交互、无动画）
 */
export function buildHistoryOption({ s, areas, events, thr, theme, zoom, print = false }) {
  const small = print ? 9 : 11
  const axisLabel = { color: theme.ink3, fontSize: small, fontFamily: FONT }
  const split = { lineStyle: { color: theme.grid, width: 1, type: 'solid' } }
  const H = print ? [120, 88, 60] : [132, 100, 72]
  const GAP = print ? 22 : 22
  const TOP = 26
  const LEFT = print ? 40 : 52
  const RIGHT = print ? 50 : 60
  const LW = print ? 1.6 : 2
  const top1 = TOP + H[0] + GAP
  const top2 = top1 + H[1] + GAP
  const height = top2 + H[2] + (print ? 22 : 38)

  const timeAxis = (gi, showLabel) => ({
    type: 'time',
    gridIndex: gi,
    axisLine: { lineStyle: { color: theme.axis } },
    axisTick: { show: false },
    axisLabel: { ...axisLabel, show: showLabel, hideOverlap: true },
    splitLine: { show: false },
    axisPointer: { label: { show: false } },
    min: 'dataMin',
    max: 'dataMax',
  })
  const nameStyle = { color: theme.ink2, fontSize: small, align: 'left' }
  const valAxis = (gi, over = {}) => ({
    type: 'value',
    gridIndex: gi,
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel,
    splitLine: split,
    nameLocation: 'end',
    nameGap: 9,
    nameTextStyle: nameStyle,
    ...over,
  })

  const line = (name, data, extra = {}) => ({
    name,
    type: 'line',
    data,
    showSymbol: false,
    symbol: 'none',
    connectNulls: false,
    lineStyle: { width: LW },
    emphasis: { disabled: true },
    animation: false,
    ...extra,
  })
  const endLabel = print
    ? undefined
    : {
        show: true,
        formatter: (p) => (p.value && p.value[1] != null ? r1(p.value[1]) : ''),
        color: theme.ink2,
        fontSize: 11,
        fontFamily: FONT,
        offset: [5, 0],
        valueAnimation: false,
      }
  /** 一条「实体线」= 实时段 + 补传段（青色），两者共享来源切换处的端点 */
  const addPair = (name, d, color, extra = {}, extraLive = {}) => {
    series.push(line(name, d.live, { lineStyle: { width: LW, color }, ...extra, ...extraLive }))
    if (d.backfill.length) series.push(line(name + BF, d.backfill, { ...extra, lineStyle: { ...extra.lineStyle, width: LW, color: theme.backfill } }))
  }
  const series = []

  // ---- 心率轨：覆盖数据与阈值，按 10 取整 ----
  let mn = Math.min(Number(thr?.lo) || 50, 60)
  let mx = Math.max(Number(thr?.hi) || 120, 100)
  for (const arr of [s.hr.live, s.hr.backfill]) {
    for (const p of arr) {
      if (p[1] != null && p[1] > 0) {
        if (p[1] < mn) mn = p[1]
        if (p[1] > mx) mx = p[1]
      }
    }
  }
  const y0 = [Math.max(20, Math.floor((mn - 12) / 10) * 10), Math.ceil((mx + 16) / 10) * 10]

  // ---- 温湿度轨：两条线共用一条固定的 0–100 数值轴（%RH 天然 0–100，°C 同量级；
  //      固定刻度保证新数据到达或缩放时曲线不会因纵轴重标而跳动）----
  const tempHigh = Number(thr?.tempHigh)
  const humiHigh = Number(thr?.humiHigh)
  const tempLow = Number(thr?.tempLow)
  const nearLow = [...s.temp.live, ...s.temp.backfill].some((p) => p[1] != null && p[1] < tempLow + 6)

  const marks = (events ?? []).map((e) => ({
    coord: [e.t, y0[1]],
    symbol: 'triangle',
    symbolSize: print ? 7 : 9,
    symbolOffset: [0, '58%'],
    itemStyle: { color: e.sev === 'warn' ? theme.amber : theme.red },
  }))
  const thrLine = (y, text) => ({
    yAxis: y,
    lineStyle: { color: theme.amber, type: 'dashed', width: 1 },
    label: { show: !print, color: theme.ink2, fontSize: 10.5, position: 'insideEndTop', distance: 3, formatter: text },
  })
  const areaData = areas ?? []
  const band = { silent: true, itemStyle: { color: theme.band }, data: areaData }

  addPair(
    '心率',
    s.hr,
    theme.hr,
    {
      xAxisIndex: 0,
      yAxisIndex: 0,
      markArea: {
        silent: true,
        data: [[{ yAxis: y0[0] }, { yAxis: y0[1], itemStyle: { color: theme.normal } }], ...areaData.map((a) => [a[0], { ...a[1], itemStyle: { color: theme.band } }])],
      },
      markLine: {
        silent: true,
        symbol: 'none',
        data: [thrLine(Number(thr?.lo) || 50, `下限 ${thr?.lo ?? 50}`), thrLine(Number(thr?.hi) || 120, `上限 ${thr?.hi ?? 120}`)],
      },
      markPoint: { silent: true, data: marks },
    },
    { endLabel },
  )
  addPair(
    '温度',
    s.temp,
    theme.temp,
    {
      xAxisIndex: 1,
      yAxisIndex: 1,
      markArea: band,
      markLine: {
        silent: true,
        symbol: 'none',
        data: [
          ...(Number.isFinite(tempHigh) ? [thrLine(tempHigh, `温度上限 ${thr.tempHigh}`)] : []),
          ...(nearLow ? [thrLine(tempLow, `温度下限 ${thr.tempLow}`)] : []),
          ...(Number.isFinite(humiHigh) ? [thrLine(humiHigh, `湿度上限 ${thr.humiHigh}`)] : []),
        ],
      },
    },
    { endLabel },
  )
  addPair('湿度', s.humi, theme.humi, { xAxisIndex: 1, yAxisIndex: 1, lineStyle: { width: LW, color: theme.humi, type: 'dashed' } }, { endLabel })
  addPair('体动强度', s.motion, theme.motion, { xAxisIndex: 2, yAxisIndex: 2, areaStyle: { color: theme.motionArea }, markArea: band }, { endLabel })

  const hit = (ps, name, unit) => {
    for (const p of ps) {
      if (!Array.isArray(p.value) || p.value[1] == null) continue
      if (p.seriesName === name) return { color: p.color, value: `${r1(p.value[1])} ${unit}`, label: name }
      if (p.seriesName === name + BF) return { color: p.color, value: `${r1(p.value[1])} ${unit}`, label: `${name} · SDRAM 补传` }
    }
    return null
  }

  return {
    animation: false,
    backgroundColor: theme.surface,
    grid: [
      { left: LEFT, right: RIGHT, top: TOP, height: H[0] },
      { left: LEFT, right: RIGHT, top: top1, height: H[1] },
      { left: LEFT, right: RIGHT, top: top2, height: H[2] },
    ],
    axisPointer: print
      ? undefined
      : {
          link: [{ xAxisIndex: 'all' }],
          label: { backgroundColor: 'rgba(17,22,29,0.94)', borderColor: theme.axis, color: theme.ink, fontSize: 11, fontFamily: FONT },
        },
    tooltip: print
      ? undefined
      : {
          trigger: 'axis',
          axisPointer: { type: 'cross', crossStyle: { color: theme.ink3, width: 1 }, lineStyle: { color: theme.ink3 } },
          backgroundColor: 'rgba(17,22,29,0.96)',
          borderColor: theme.axis,
          borderWidth: 1,
          padding: [8, 10],
          textStyle: { color: theme.ink, fontSize: 12, fontFamily: FONT },
          extraCssText: 'box-shadow:0 10px 30px rgba(0,0,0,.5);border-radius:8px;',
          confine: true,
          formatter: (ps) => {
            const first = ps.find((p) => Array.isArray(p.value))
            const rows = [hit(ps, '心率', 'bpm'), hit(ps, '温度', '°C'), hit(ps, '湿度', '%RH'), hit(ps, '体动强度', '')].filter(Boolean)
            return tipEl(first ? fmtTipTime(first.value[0]) : '', rows)
          },
        },
    xAxis: [timeAxis(0, false), timeAxis(1, false), timeAxis(2, true)],
    yAxis: [
      valAxis(0, { min: y0[0], max: y0[1], name: '心率 bpm' }),
      valAxis(1, { min: 0, max: 100, interval: 25, name: '温度 °C（实线） / 湿度 %RH（虚线）' }),
      valAxis(2, { min: 0, max: 100, interval: 50, name: '体动强度' }),
    ],
    dataZoom: print
      ? undefined
      : [
          { type: 'inside', xAxisIndex: [0, 1, 2], filterMode: 'none', start: zoom?.start ?? 0, end: zoom?.end ?? 100 },
          {
            type: 'slider',
            xAxisIndex: [0, 1, 2],
            filterMode: 'none',
            height: 16,
            bottom: 6,
            start: zoom?.start ?? 0,
            end: zoom?.end ?? 100,
            borderColor: theme.axis,
            backgroundColor: 'transparent',
            fillerColor: 'rgba(154,184,220,0.12)',
            handleStyle: { color: theme.ink2, borderColor: theme.ink2 },
            moveHandleStyle: { color: theme.ink3 },
            dataBackground: { lineStyle: { color: theme.ink3, opacity: 0.6 }, areaStyle: { color: theme.ink3, opacity: 0.15 } },
            selectedDataBackground: { lineStyle: { color: theme.hr, opacity: 0.6 }, areaStyle: { color: theme.hr, opacity: 0.15 } },
            textStyle: { color: theme.ink3, fontSize: 10 },
            brushSelect: false,
          },
        ],
    series,
    height,
  }
}
