/* ==========================================================================
   供 Canvas / ECharts 使用的颜色与字体（与 styles/tokens.css 保持一致）
   ========================================================================== */

export const C = {
  bg0: '#090c10',
  bg1: '#11161d',
  bg2: '#161d26',
  bg3: '#1d2632',
  bg4: '#253040',
  plot: '#0a0f15',

  line1: 'rgba(154,184,220,0.10)',
  line2: 'rgba(154,184,220,0.17)',
  line3: 'rgba(154,184,220,0.28)',

  ink1: '#e9eff7',
  ink2: '#a6b4c6',
  ink3: '#7f8fa4',
  ink4: '#5a6a7f',

  // 语义色
  ecg: '#2ee66b',
  blue: '#338ced',
  violet: '#a285f7',
  teal: '#00a888',
  cyan: '#27d3f2',
  amber: '#f5b545',
  red: '#ff4d5e',
  info: '#8fb8e6',

  // 半透明
  ecgA18: 'rgba(46,230,107,0.18)',
  cyanA10: 'rgba(39,211,242,0.10)',
  cyanA20: 'rgba(39,211,242,0.20)',
  cyanA40: 'rgba(39,211,242,0.40)',
  amberA14: 'rgba(245,181,69,0.14)',
  amberA30: 'rgba(245,181,69,0.30)',
  redA14: 'rgba(255,77,94,0.14)',
  redA32: 'rgba(255,77,94,0.32)',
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
  motion: '#dfe6f0',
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
