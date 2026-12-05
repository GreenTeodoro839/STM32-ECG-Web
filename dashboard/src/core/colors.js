/* ==========================================================================
   供 Canvas / ECharts 使用的颜色与字体（与 styles/tokens.css 保持一致）
   ========================================================================== */

export const C = {
  bg0: '#0d0e10',
  bg1: '#15161a',
  bg2: '#1b1d21',
  bg3: '#23252a',
  bg4: '#2d3036',
  plot: '#0b0c0e',

  line1: 'rgba(255,255,255,0.06)',
  line2: 'rgba(255,255,255,0.10)',
  line3: 'rgba(255,255,255,0.17)',

  ink1: '#ececee',
  ink2: '#a8acb4',
  ink3: '#7d828c',
  ink4: '#575c65',

  // 语义色
  ecg: '#34e27a',
  blue: '#4a95f0',
  violet: '#a48bf5',
  teal: '#19ae8f',
  cyan: '#2fcfea',
  amber: '#f2b24a',
  red: '#ff5468',
  info: '#93b4d8',

  // 半透明
  ecgA18: 'rgba(52,226,122,0.16)',
  cyanA10: 'rgba(47,207,234,0.10)',
  cyanA20: 'rgba(47,207,234,0.20)',
  cyanA40: 'rgba(47,207,234,0.40)',
  amberA14: 'rgba(242,178,74,0.14)',
  amberA30: 'rgba(242,178,74,0.30)',
  redA14: 'rgba(255,84,104,0.14)',
  redA32: 'rgba(255,84,104,0.32)',
}

/** 严重度 → 颜色（高危/危急同属“鲜红报警”类，危急另加脉冲与实底加以区分） */
export const SEV_COLOR = {
  none: C.ink4,
  info: C.info,
  warn: C.amber,
  high: C.red,
  critical: C.red,
}

/** 实体 → 系列色（颜色跟随实体，不随筛选或排序改变） */
export const SERIES = {
  hr: C.blue,
  temp: C.violet,
  humi: C.teal,
  motion: '#d9dce1',
  backfill: C.cyan,
  ecg: C.ecg,
}

export const FONT =
  "'Segoe UI Variable Text','Segoe UI',system-ui,-apple-system,'PingFang SC','Microsoft YaHei UI','Microsoft YaHei','Noto Sans SC',sans-serif"

/** 打印用浅色医疗报告配色 */
export const PRINT = {
  ink: '#1b2430',
  ink2: '#55627a',
  grid: '#e3e8ef',
  hr: '#1f6fc4',
  temp: '#7a4fd6',
  humi: '#0b8a74',
  motion: '#5b6b80',
  backfill: '#0aa3c2',
  red: '#d92638',
  amber: '#c98a0a',
}
