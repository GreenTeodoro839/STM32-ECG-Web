/* ==========================================================================
   R 波检测器（Pan–Tompkins 简化实现，逐样本流式）
   用途：
     1. 实时心电条带上的 R 波打点标记
     2. 回放波形自动标注 R 波与卡尺测量的默认锚点（detectAll 批处理）
   注意：仅用于“打点”，心率 / 间期数值始终以设备端上报为准。
   --------------------------------------------------------------------------
   处理链：去直流 → 5–15 Hz 带通 → 一阶差分平方 → 120 ms 滑动积分
   检测：积分值越过自适应阈值形成候选，回落至峰值 45% 以下（或持续 130 ms）后确认；
         候选峰前约 0.2 s 内 |带通信号| 最大处即 R 峰位置。
   稳健性：
     · 启动期用积分值的 93 / 50 分位数初始化信号/噪声包络（不被首拍瞬态带偏）
     · 噪声包络只从“无候选窗口内的最小值”学习，QRS 上行沿不会被学成噪声
     · 超过 1.66 × 平均 RR 未检出 → 半阈值回溯搜索
   ========================================================================== */

function biquad(type, f0, fs, q) {
  const w0 = (2 * Math.PI * f0) / fs
  const alpha = Math.sin(w0) / (2 * q)
  const c = Math.cos(w0)
  const a0 = 1 + alpha
  const hp = type === 'highpass'
  return {
    b0: ((hp ? 1 + c : 1 - c) / 2) / a0,
    b1: (hp ? -(1 + c) : 1 - c) / a0,
    b2: ((hp ? 1 + c : 1 - c) / 2) / a0,
    a1: (-2 * c) / a0,
    a2: (1 - alpha) / a0,
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 0,
  }
}
const biq = (f, x) => {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2
  f.x2 = f.x1
  f.x1 = x
  f.y2 = f.y1
  f.y1 = y
  return y
}

export class RDetector {
  constructor(fs = 250) {
    this.fs = fs
    this._alloc()
  }

  _alloc() {
    const fs = this.fs
    this.hp = biquad('highpass', 5, fs, 0.707)
    this.lp = biquad('lowpass', 15, fs, 0.707)
    this.yPrev = 0
    this.dc = null
    // 120 ms 滑动积分
    this.intN = Math.max(2, Math.round(0.12 * fs))
    this.intBuf = new Float32Array(this.intN)
    this.intSum = 0
    this.intIdx = 0
    // 最近 0.6 s 历史（时间 / 带通值 / 积分值），用于回溯定位
    this.histN = Math.round(0.6 * fs)
    this.histT = new Float64Array(this.histN)
    this.histY = new Float32Array(this.histN)
    this.histE = new Float32Array(this.histN)
    this.histIdx = 0
    this.histFill = 0
    // 阈值状态
    this.spki = 0
    this.npki = 0
    this.thr1 = Infinity
    this.lastBeatT = -Infinity
    this.rrAvg = 0.9
    this.cand = null
    this.armed = true
    // 预热：用分位数初始化包络
    this.needWarm = Math.round(1.2 * fs)
    this.warm = 0
    this.warmBuf = new Float32Array(this.needWarm)
    // 噪声学习窗口（100 ms 取最小值）
    this.noiseN = Math.max(2, Math.round(0.1 * fs))
    this.noiseK = 0
    this.winMin = Infinity
  }

  setFs(fs) {
    if (fs === this.fs) return
    this.fs = fs
    this._alloc()
  }

  reset() {
    this._alloc()
  }

  /**
   * 定位 R 峰：历史环形缓冲中 [ta, tb] 内，自旧到新第一个达到“窗口最大 |y| 的 60%”的局部峰。
   * 取首个显著峰而非全局最大，可避开带通滤波器在 R 波之后的反冲振铃（其幅值可能更大）。
   * 无则 NaN。
   */
  _peakBetween(ta, tb) {
    const { histT, histY, histN, histIdx, histFill } = this
    const n = Math.min(histFill, histN)
    let newest = -1
    let oldest = n
    let maxA = 0
    for (let k = 1; k <= n; k++) {
      const i = (histIdx - k + histN) % histN
      const t = histT[i]
      if (t < ta) break
      if (t > tb) continue
      if (newest < 0) newest = k
      oldest = k
      const a = Math.abs(histY[i])
      if (a > maxA) maxA = a
    }
    if (newest < 0 || maxA <= 0) return NaN
    const thr = maxA * 0.6
    for (let k = oldest; k >= newest; k--) {
      const i = (histIdx - k + histN) % histN
      const a = Math.abs(histY[i])
      if (a >= thr && a >= Math.abs(histY[(i - 1 + histN) % histN]) && a >= Math.abs(histY[(i + 1) % histN])) return histT[i]
    }
    return histT[(histIdx - newest + histN) % histN]
  }

  /** 历史环形缓冲中 (ta, tb] 内积分值最大处的时间（无则 NaN） */
  _maxIntBetween(ta, tb) {
    const { histT, histE, histN, histIdx, histFill } = this
    let bestT = NaN
    let bestV = -1
    const n = Math.min(histFill, histN)
    for (let k = 1; k <= n; k++) {
      const i = (histIdx - k + histN) % histN
      const t = histT[i]
      if (t < ta) break
      if (t > tb) continue
      if (histE[i] > bestV) {
        bestV = histE[i]
        bestT = t
      }
    }
    return bestT
  }

  _thr() {
    // 阈值 = 噪声包络 + 0.25·(信号包络 − 噪声包络)，并保底为噪声包络的 2.2 倍
    this.thr1 = Math.max(this.npki + 0.25 * Math.max(0, this.spki - this.npki), this.npki * 2.2)
  }

  _accept(tInteg, val) {
    const peak = this._peakBetween(tInteg - 0.22, tInteg + 0.06)
    const tPeak = Number.isFinite(peak) ? peak : tInteg
    const rr = tPeak - this.lastBeatT
    if (rr > 0.25 && rr < 2.6) this.rrAvg = 0.875 * this.rrAvg + 0.125 * rr
    this.lastBeatT = tPeak
    this.spki = 0.125 * val + 0.875 * this.spki
    this._thr()
    this.cand = null
    this.armed = false // 需等积分值回落到阈值以下，才允许开始下一次检测（避免把 QRS 尾部当成新搏动）
    return tPeak
  }

  _learnNoise(integ) {
    // 只在无候选时累积窗口最小值；每 100 ms 学习一次
    if (integ < this.winMin) this.winMin = integ
    if (++this.noiseK >= this.noiseN) {
      this.noiseK = 0
      const m = this.winMin
      this.winMin = Infinity
      if (Number.isFinite(m)) {
        this.npki = 0.125 * m + 0.875 * this.npki
        this._thr()
      }
    }
  }

  /**
   * 喂入单个采样；若确认一次心搏则返回 R 峰时间（与 t 同一时间基），否则返回 null
   */
  push(t, v) {
    if (this.dc === null) this.dc = v
    const x = v - this.dc
    this.dc += (v - this.dc) * 0.002
    const y = biq(this.lp, biq(this.hp, x))
    const d = y - this.yPrev
    this.yPrev = y
    const e = d * d
    this.intSum += e - this.intBuf[this.intIdx]
    this.intBuf[this.intIdx] = e
    this.intIdx = (this.intIdx + 1) % this.intN
    const integ = this.intSum / this.intN

    const i = this.histIdx
    this.histT[i] = t
    this.histY[i] = y
    this.histE[i] = integ
    this.histIdx = (i + 1) % this.histN
    if (this.histFill < this.histN) this.histFill++

    // 预热：分位数初始化
    if (this.warm < this.needWarm) {
      this.warmBuf[this.warm++] = integ
      if (this.warm === this.needWarm) {
        const s = Float32Array.from(this.warmBuf).sort()
        this.spki = s[Math.min(s.length - 1, Math.floor(s.length * 0.93))]
        this.npki = s[Math.floor(s.length * 0.5)]
        this._thr()
      }
      return null
    }

    const refr = 0.2
    const sinceBeat = t - this.lastBeatT

    // 上一搏之后：等待积分值回落（QRS 尾期不产生候选、不学习噪声）
    if (!this.armed) {
      if (integ < this.thr1 * 0.6) this.armed = true
      return null
    }

    // 待确认候选：跟踪峰值，回落或超时后确认
    if (this.cand) {
      if (integ > this.cand.val) {
        this.cand.val = integ
        this.cand.t = t
      }
      if (integ < this.cand.val * 0.45 || t - this.cand.t > 0.13) {
        const c = this.cand
        this.cand = null
        if (c.val > this.thr1) return this._accept(c.t, c.val)
      }
    }

    if (!this.cand && sinceBeat > refr) {
      if (integ > this.thr1) this.cand = { val: integ, t }
      else this._learnNoise(integ)
      // 回溯搜索：长时间未检出 → 半阈值寻找被漏掉的较小峰
      if (Number.isFinite(this.lastBeatT) && t - this.lastBeatT > Math.max(1.2, 1.66 * this.rrAvg)) {
        const tSmall = this._maxIntBetween(this.lastBeatT + refr, t - 0.05)
        if (Number.isFinite(tSmall)) {
          const k = this._histIndexOf(tSmall)
          if (k >= 0 && this.histE[k] > 0.5 * this.thr1) return this._accept(tSmall, this.histE[k])
        }
      }
    }
    return null
  }

  _histIndexOf(t) {
    const { histT, histN, histIdx, histFill } = this
    const n = Math.min(histFill, histN)
    for (let k = 1; k <= n; k++) {
      const i = (histIdx - k + histN) % histN
      if (histT[i] === t) return i
      if (histT[i] < t) break
    }
    return -1
  }
}

/**
 * 批量检测：第一遍校准自适应阈值，第二遍输出全部 R 峰时间
 * @param tArr 时间（秒）
 * @param vArr 采样
 * @param n 点数
 */
export function detectAll(tArr, vArr, n, fs = 250) {
  if (!(n >= fs * 0.6)) return []
  const det = new RDetector(fs)
  for (let i = 0; i < n; i++) det.push(tArr[i], vArr[i])
  const spki = det.spki
  const npki = det.npki
  det.reset()
  det.warm = det.needWarm
  det.spki = spki
  det.npki = npki
  det._thr()
  const out = []
  for (let i = 0; i < n; i++) {
    const b = det.push(tArr[i], vArr[i])
    if (b != null) out.push(b)
  }
  return out
}
