/* ==========================================================================
   演示引擎 · 1 Hz 时序历史
   · HistStore  以“绝对秒”为键的环形列式存储（TypedArray 列，内存紧凑）
   · genDay     预置最近 24 小时的多模态历史：昼夜节律 + 各床个性化的病情片段
                （过速/过缓/早搏/导联脱落/跌倒/环境异常）+ 双次“断网 → SDRAM 补传”段
   ========================================================================== */

export const POSTURES = ['unknown', 'supine', 'sitting', 'standing', 'walking', 'fallen']
export const ENVS = ['comfort', 'warn', 'danger']
const POST_IDX = Object.fromEntries(POSTURES.map((p, i) => [p, i]))
const ENV_IDX = Object.fromEntries(ENVS.map((e, i) => [e, i]))

export class HistStore {
  constructor(cap = 93600) {
    this.cap = cap
    this.sec = new Int32Array(cap).fill(-1)
    this.hr = new Float32Array(cap)
    this.rr = new Float32Array(cap)
    this.sqi = new Uint8Array(cap)
    this.rhy = new Uint8Array(cap)
    this.post = new Uint8Array(cap)
    this.motion = new Uint8Array(cap)
    this.temp = new Float32Array(cap)
    this.humi = new Float32Array(cap)
    this.press = new Float32Array(cap)
    this.lux = new Float32Array(cap)
    this.env = new Uint8Array(cap)
    this.net = new Uint8Array(cap)
    this.src = new Uint8Array(cap)
    this.count = 0
  }

  /**
   * @param r {hr, rr_ms, sqi, rhythm_code, posture, motion_score, temp_c, humi_pct, press_hpa, lux, env_level, net, source}
   */
  put(sec, r) {
    const i = ((sec % this.cap) + this.cap) % this.cap
    if (this.sec[i] !== sec) this.count++
    this.sec[i] = sec
    this.hr[i] = r.hr > 0 ? r.hr : 0
    this.rr[i] = r.rr_ms > 0 ? r.rr_ms : 0
    this.sqi[i] = r.sqi ?? 0
    this.rhy[i] = r.rhythm_code ?? 0
    this.post[i] = POST_IDX[r.posture] ?? 0
    this.motion[i] = Math.min(255, Math.max(0, Math.round(r.motion_score ?? 0)))
    this.temp[i] = r.temp_c ?? 0
    this.humi[i] = r.humi_pct ?? 0
    this.press[i] = r.press_hpa ?? 0
    this.lux[i] = r.lux ?? 0
    this.env[i] = ENV_IDX[r.env_level] ?? 0
    this.net[i] = r.net === '4g' ? 1 : 0
    this.src[i] = r.source === 'backfill' ? 1 : 0
  }

  has(sec) {
    return this.sec[((sec % this.cap) + this.cap) % this.cap] === sec
  }

  row(sec) {
    const i = ((sec % this.cap) + this.cap) % this.cap
    if (this.sec[i] !== sec) return null
    const hr = this.hr[i]
    return {
      t_ms: sec * 1000,
      hr: hr > 0 ? Math.round(hr * 10) / 10 : null,
      rr_ms: this.rr[i] > 0 ? Math.round(this.rr[i]) : null,
      sqi: this.sqi[i],
      rhythm_code: this.rhy[i],
      posture: POSTURES[this.post[i]],
      motion_score: this.motion[i],
      temp_c: Math.round(this.temp[i] * 10) / 10,
      humi_pct: Math.round(this.humi[i] * 10) / 10,
      press_hpa: Math.round(this.press[i] * 10) / 10,
      lux: Math.round(this.lux[i]),
      env_level: ENVS[this.env[i]],
      net: this.net[i] ? '4g' : 'wifi',
      source: this.src[i] ? 'backfill' : 'live',
    }
  }

  /** [fromSec, toSec] 内的行（升序）；limit 取最近的 N 条 */
  rows(fromSec, toSec, limit = 0) {
    const out = []
    const a = Math.max(fromSec, toSec - this.cap + 2)
    for (let s = a; s <= toSec; s++) {
      const r = this.row(s)
      if (r) out.push(r)
    }
    return limit > 0 && out.length > limit ? out.slice(out.length - limit) : out
  }

  /** 标记一段区间为补传来源（用于断网期间写入的行） */
  markBackfill(fromSec, toSec) {
    for (let s = fromSec; s <= toSec; s++) {
      const i = ((s % this.cap) + this.cap) % this.cap
      if (this.sec[i] === s) this.src[i] = 1
    }
  }
}

/** 各床画像：基础生理值 + 最近 24 小时内的病情/环境片段 */
export const PROFILES = {
  'ecg-01': {
    seed: 1101,
    hrBase: 74,
    tempBase: 24.6,
    humiBase: 52.3,
    pressBase: 1013.2,
    luxDay: 320,
    g4gSinceMin: 0,
    episodes: [
      { kind: 'tachy', agoMin: 186, durSec: 240, hr: 134, ackLat: 21, ackBy: '值班护士' },
      { kind: 'symptom', agoMin: 312, durSec: 2, ackLat: 48, ackBy: '值班护士' },
      { kind: 'arrhythmia', agoMin: 452, durSec: 360 },
      { kind: 'env_pressure', agoMin: 640, durSec: 1800, ackLat: 95, ackBy: '夜班护士' },
      { kind: 'local_mute', agoMin: 95, durSec: 1 },
    ],
    outages: [
      { agoMin: 144, durSec: 45 },
      { agoMin: 38, durSec: 30 },
    ],
  },
  'ecg-02': {
    seed: 2202,
    hrBase: 58,
    tempBase: 23.9,
    humiBase: 55.1,
    pressBase: 1011.8,
    luxDay: 180,
    g4gSinceMin: 0,
    episodes: [
      { kind: 'brady', agoMin: 538, durSec: 620, ackLat: 36, ackBy: '值班护士' },
      { kind: 'brady', agoMin: 261, durSec: 380, ackLat: 52, ackBy: '值班护士' },
      { kind: 'env_humi', agoMin: 772, durSec: 2400 },
      { kind: 'local_mute', agoMin: 210, durSec: 1 },
    ],
    outages: [{ agoMin: 322, durSec: 36 }],
  },
  'ecg-03': {
    seed: 3303,
    hrBase: 80,
    tempBase: 25.1,
    humiBase: 49.6,
    pressBase: 1014.6,
    luxDay: 410,
    g4gSinceMin: 52,
    episodes: [
      { kind: 'fall', agoMin: 126, durSec: 190, ackLat: 38, ackBy: '值班护士' },
      { kind: 'env_temp', agoMin: 305, durSec: 1500, ackLat: 84, ackBy: '护工张敏' },
      { kind: 'arrhythmia', agoMin: 690, durSec: 900 },
      { kind: 'symptom', agoMin: 988, durSec: 2 },
    ],
    outages: [{ agoMin: 61, durSec: 28 }],
  },
  'ecg-04': {
    seed: 4404,
    hrBase: 68,
    tempBase: 24.2,
    humiBase: 53.4,
    pressBase: 1012.4,
    luxDay: 60,
    g4gSinceMin: 0,
    episodes: [
      { kind: 'lead_off', agoMin: 78, durSec: 720, ackLat: 110, ackBy: '夜班护士' },
      { kind: 'lead_off', agoMin: 604, durSec: 540, ackLat: 63, ackBy: '夜班护士' },
      { kind: 'local_mute', agoMin: 40, durSec: 1 },
      { kind: 'net_switch', agoMin: 333, durSec: 1 },
    ],
    outages: [{ agoMin: 205, durSec: 22 }],
  },
}

/** 预置最近 24 小时历史；返回带绝对时间的片段列表（供引擎生成事件记录） */
export function genDay(store, prof, nowMs) {
  const rand = mulberry(prof.seed)
  const nowSec = Math.floor(nowMs / 1000)
  const tz = new Date(nowMs).getTimezoneOffset() * 60
  const start = nowSec - 86400
  const eps = prof.episodes.map((e) => ({ ...e, startSec: nowSec - Math.round(e.agoMin * 60), endSec: nowSec - Math.round(e.agoMin * 60) + e.durSec }))
  const outs = prof.outages.map((o) => ({ startSec: nowSec - Math.round(o.agoMin * 60), endSec: nowSec - Math.round(o.agoMin * 60) + o.durSec }))
  const walkSeed = prof.seed % 997

  for (let s = start; s < nowSec; s++) {
    const tod = (((s - tz) % 86400) + 86400) % 86400 / 86400
    const day = Math.sin(2 * Math.PI * (tod - 0.28))
    let hr = prof.hrBase + 5 * day + 2.2 * Math.sin(s / 95 + prof.seed) + (rand() - 0.5) * 1.4
    let rhythm = 1
    let sqi = 95 + Math.round((rand() - 0.5) * 5)
    let temp = prof.tempBase + 1.6 * Math.sin(2 * Math.PI * (tod - 0.33)) + 0.12 * Math.sin(s / 700)
    let humi = prof.humiBase - 3.5 * Math.sin(2 * Math.PI * (tod - 0.33)) + (rand() - 0.5) * 0.7
    let press = prof.pressBase + 1.7 * Math.sin(s / 5400 + prof.seed) + 0.45 * Math.sin(s / 1300)
    const daytime = tod > 0.29 && tod < 0.79
    const lux = daytime ? Math.round(prof.luxDay * (0.55 + 0.45 * Math.sin(Math.PI * ((tod - 0.29) / 0.5))) + (rand() - 0.5) * 12) : Math.round(6 + rand() * 14)
    const night = tod < 0.24 || tod > 0.9
    const walking = !night && (s + walkSeed * 131) % 1370 < 88
    let posture = night ? 'supine' : walking ? 'walking' : (s + walkSeed) % 5200 < 3600 ? 'sitting' : 'standing'
    let motion = night ? 2 + rand() * 4 : walking ? 38 + rand() * 30 : 4 + rand() * 9
    let env = 'comfort'

    for (const e of eps) {
      if (s < e.startSec || s >= e.endSec) continue
      const el = s - e.startSec
      switch (e.kind) {
        case 'tachy':
          hr = e.hr - 8 * Math.exp(-el / 60) + (rand() - 0.5) * 3
          rhythm = 2
          break
        case 'brady':
          hr = 42.5 + (rand() - 0.5) * 2
          rhythm = 3
          break
        case 'arrhythmia':
          rhythm = 4
          sqi = 62 + Math.round(rand() * 4)
          hr += (rand() - 0.5) * 6
          break
        case 'lead_off':
          hr = 0
          rhythm = 5
          sqi = 4 + Math.round(rand() * 3)
          break
        case 'fall':
          posture = 'fallen'
          motion = el < 4 ? 92 : 1 + rand() * 2
          hr = 128 - 40 * Math.min(1, el / e.durSec)
          break
        case 'env_temp':
          temp = 34.2 - 0.8 * Math.exp(-el / 400)
          env = 'danger'
          break
        case 'env_humi':
          humi = 86 + (rand() - 0.5)
          env = 'warn'
          break
        case 'env_pressure':
          press -= 4.6 * Math.sin((Math.PI * el) / e.durSec)
          env = 'warn'
          break
        default:
          break
      }
    }
    if (temp >= 32) env = 'danger'
    else if (humi >= 80 && env === 'comfort') env = 'warn'
    if (rhythm === 5) hr = 0

    const src = outs.some((o) => s >= o.startSec && s < o.endSec) ? 'backfill' : 'live'
    const net = prof.g4gSinceMin > 0 && nowSec - s < prof.g4gSinceMin * 60 ? '4g' : 'wifi'
    store.put(s, {
      hr,
      rr_ms: hr > 0 ? 60000 / hr : 0,
      sqi,
      rhythm_code: rhythm,
      posture,
      motion_score: motion,
      temp_c: temp,
      humi_pct: humi,
      press_hpa: press,
      lux,
      env_level: env,
      net,
      source: src,
    })
  }
  return { episodes: eps, outages: outs }
}

/** 简单可复现随机数（线性同余，足够历史预置使用） */
function mulberry(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
