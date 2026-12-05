/* ==========================================================================
   演示引擎 · 信号合成
   · EcgSynth       逐样本合成心电（P-QRS-T 高斯模板，支持窦性/过速/过缓/早搏/导联脱落/
                    50 Hz 工频干扰/体动伪影/DAC 自测）
   · genAccEnvelope 跌倒事件 25 Hz × 4 s 三轴合加速度包络（静止 → 失重谷 → 撞击峰 → 静止）
   · mulberry32     可复现的伪随机数（同一事件回放波形稳定）
   ========================================================================== */

export const mulberry32 = (seed) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const gauss = (x, mu, s) => {
  const d = (x - mu) / s
  return Math.exp(-0.5 * d * d)
}

export const DAC_BASE = 2048

/** 单个心搏的模板幅值（ts = 距该心搏起点的秒数） */
function beatWave(ts, pvc, rr) {
  if (pvc) {
    // 室性早搏：宽大畸形、无 P 波、T 波倒置
    return gauss(ts, 0.168, 0.021) * 1350 - gauss(ts, 0.222, 0.024) * 520 - gauss(ts, 0.47, 0.09) * 320
  }
  const k = Math.max(0.72, (rr / 0.86) ** 0.35)
  return (
    gauss(ts, 0.095 * k, 0.026) * 85 -
    gauss(ts, 0.151 * k, 0.0075) * 70 +
    gauss(ts, 0.168 * k, 0.0095) * 980 -
    gauss(ts, 0.187 * k, 0.008) * 160 +
    gauss(ts, 0.362 * k * k, 0.062 * k) * 255
  )
}

export class EcgSynth {
  /**
   * @param {() => number} rand 伪随机数源
   * @param {number} hr0 初始心率
   */
  constructor(rand = Math.random, hr0 = 76) {
    this.rand = rand
    this.t = 0
    this.phase = 0.5
    this.rr = 60 / hr0
    this.kind = false // 当前心搏是否为早搏
    this.prevKind = false
    this.prevRr = 0
    this.countdown = 5
    this.pause = false
  }

  _nextBeat(s) {
    const target = 60 / Math.min(220, Math.max(20, s.hr || 72))
    if (s.pvc) {
      if (this.pause) {
        // 代偿间歇
        this.rr = target * 1.62
        this.pause = false
        this.kind = false
        return
      }
      this.countdown--
      if (this.countdown <= 0) {
        this.rr = target * (0.46 + this.rand() * 0.08)
        this.kind = true
        this.pause = true
        this.countdown = 3 + Math.floor(this.rand() * 6)
        return
      }
    }
    this.pause = false
    this.kind = false
    this.rr = target * (1 + 0.022 * Math.sin((2 * Math.PI * this.t) / 7.4) + (this.rand() - 0.5) * 0.03)
  }

  /**
   * 生成下一个采样（float，由调用方取整限幅）
   * @param {object} s { hr, pvc, leadOff, hum, humAmp, artifact, dac }
   */
  next(s, dt) {
    const r = this.rand
    this.t += dt
    this.phase += dt / this.rr
    if (this.phase >= 1) {
      this.phase -= 1
      this.prevKind = this.kind
      this.prevRr = this.rr
      this._nextBeat(s)
    }
    if (s.dac) {
      // DAC 自测：纯净标准波形，固定 72 bpm
      if (!this._dacInit) {
        this._dacInit = true
        this.kind = this.prevKind = false
        this.rr = 60 / 72
        this.phase = 0.5
      }
      return DAC_BASE + beatWave(this.phase * this.rr, false, this.rr) * 0.9
    }
    if (s.leadOff) return DAC_BASE + (r() - 0.5) * 30 + Math.sin(this.t * Math.PI * 0.6) * 6

    const ts = this.phase * this.rr
    let v = beatWave(ts, this.kind, this.rr)
    if (this.prevRr) v += beatWave(ts + this.prevRr, this.prevKind, this.prevRr)
    // 呼吸性基线漂移 + 传感器噪声
    v += 12 * Math.sin(2 * Math.PI * 0.27 * this.t) + 6 * Math.sin(2 * Math.PI * 0.11 * this.t + 1.3)
    v += (r() - 0.5) * 18
    if (s.hum) v += s.humAmp * (Math.sin(2 * Math.PI * 50 * this.t) + 0.22 * Math.sin(2 * Math.PI * 150 * this.t + 0.6))
    if (s.artifact) {
      v += 230 * Math.sin(2 * Math.PI * 1.9 * this.t + 0.4) + 110 * Math.sin(2 * Math.PI * 3.7 * this.t) + (r() - 0.5) * 320
    }
    return DAC_BASE + v
  }
}

/**
 * 跌倒事件三轴合加速度包络（g），25 Hz × 4 s，共 100 点；撞击峰位于第 2.0 s
 */
export function genAccEnvelope(rand, impactG = 3.42) {
  const out = new Array(100)
  for (let i = 0; i < 100; i++) {
    const t = i / 25
    let g
    if (t < 1.72) g = 1 + (rand() - 0.5) * 0.06 // 静止 ≈ 1 g
    else if (t < 1.98) g = 0.2 + 0.8 * Math.abs((t - 1.85) / 0.13) ** 1.6 // 失重谷 ≈ 0.2 g
    else if (t < 2.04) g = 0.2 + (impactG - 0.2) * ((t - 1.98) / 0.06) // 撞击上升沿
    else if (t < 2.2) {
      const e = Math.exp(-(t - 2.04) * 20)
      g = impactG * e + (1 - e)
    } else g = 1 + 0.22 * Math.exp(-(t - 2.2) * 4.5) * Math.sin(2 * Math.PI * 2.2 * (t - 2.2)) + (rand() - 0.5) * 0.04
    out[i] = Math.round(Math.max(0, g) * 100) / 100
  }
  return out
}

/** 把 float 采样限幅取整为 ADC 原始标度 0..4095 */
export const toAdc = (v) => (v < 0 ? 0 : v > 4095 ? 4095 : Math.round(v))
