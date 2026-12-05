/* ==========================================================================
   ECharts 按需引入 + 统一深色图表样式
   图表准则：细线(2px)、实线发丝网格、文字用墨色（不用系列色着色文字）、
             十字准星 + 安全 DOM 提示框（textContent，绝不 innerHTML 拼接不可信数据）
   ========================================================================== */
import { onBeforeUnmount, onMounted, shallowRef } from 'vue'
import * as echarts from 'echarts/core'
import { BarChart, LineChart, ScatterChart } from 'echarts/charts'
import {
  AxisPointerComponent,
  DataZoomComponent,
  GridComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TooltipComponent,
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { C, FONT } from '../core/colors'

echarts.use([
  LineChart,
  ScatterChart,
  BarChart,
  GridComponent,
  TooltipComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkAreaComponent,
  MarkPointComponent,
  AxisPointerComponent,
  CanvasRenderer,
])

export { echarts }

export const AXIS_LABEL = { color: C.ink3, fontSize: 11, fontFamily: FONT }

/** 时间轴 */
export function timeAxis(over = {}) {
  return {
    type: 'time',
    axisLine: { lineStyle: { color: C.line2 } },
    axisTick: { show: false },
    axisLabel: { ...AXIS_LABEL, hideOverlap: true },
    splitLine: { show: false },
    axisPointer: { label: { show: false } },
    ...over,
  }
}

/** 数值轴 */
export function valAxis(over = {}) {
  return {
    type: 'value',
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { ...AXIS_LABEL },
    splitLine: { lineStyle: { color: C.line1, width: 1, type: 'solid' } },
    ...over,
  }
}

export const TOOLTIP = {
  trigger: 'axis',
  backgroundColor: 'rgba(27,29,33,0.97)',
  borderColor: C.line2,
  borderWidth: 1,
  padding: [8, 10],
  textStyle: { color: C.ink1, fontSize: 12, fontFamily: FONT },
  extraCssText: 'box-shadow:0 10px 30px rgba(0,0,0,.5);border-radius:8px;padding:8px 10px;',
  confine: true,
}

/**
 * 构造安全的提示框 DOM（值在前、名称在后；用短色线标识系列）
 * @param {string} title
 * @param {{color?: string, value: string, label: string}[]} rows
 */
export function tipEl(title, rows) {
  const root = document.createElement('div')
  root.className = 'viz-tip'
  if (title) {
    const t = document.createElement('div')
    t.className = 'viz-tip__t'
    t.textContent = title
    root.appendChild(t)
  }
  for (const r of rows) {
    const line = document.createElement('div')
    line.className = 'viz-tip__row'
    if (r.color) {
      const key = document.createElement('i')
      key.className = 'viz-tip__key'
      key.style.background = r.color
      line.appendChild(key)
    }
    const v = document.createElement('b')
    v.textContent = r.value
    const l = document.createElement('span')
    l.textContent = r.label
    line.append(v, l)
    root.appendChild(line)
  }
  return root
}

export const fmtTipTime = (ms) => {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * ECharts 生命周期：挂载初始化、尺寸自适应、卸载销毁
 * @param {import('vue').Ref<HTMLElement|null>|(() => HTMLElement|null)} elRef
 */
export function useChart(elRef) {
  const chart = shallowRef(null)
  let ro = null
  onMounted(() => {
    const el = typeof elRef === 'function' ? elRef() : elRef.value
    if (!el) return
    const c = echarts.init(el, null, { renderer: 'canvas', devicePixelRatio: Math.min(2, window.devicePixelRatio || 1) })
    chart.value = c
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => c.resize())
      ro.observe(el)
    }
    c.resize()
  })
  onBeforeUnmount(() => {
    ro?.disconnect()
    ro = null
    chart.value?.dispose()
    chart.value = null
  })
  return chart
}
