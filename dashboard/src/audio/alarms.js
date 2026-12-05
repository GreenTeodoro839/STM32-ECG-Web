/* ==========================================================================
   Web Audio 合成多级临床提示音（参考 IEC 60601-1-8 报警声的节奏思想）
   · critical：SOS 紧急双音 —— 3 组 × 5 脉冲，960/760 Hz 双音交替，7.2 s 循环
   · high    ：高危告警音 —— 3 组 × 2 脉冲（660 → 520 Hz），10 s 循环
   · warn    ：预警提示音 —— 柔和双音提示（E5 → C5），60 s 循环
   浏览器要求用户手势后才能出声：首次交互时调用 ensure() 解锁 AudioContext。
   ========================================================================== */

class AlarmSynth {
  constructor() {
    this.ctx = null
    this.master = null
    this.level = 'none'
    this.nextAt = 0
    this.timer = 0
  }

  /** 创建/恢复 AudioContext；须在用户手势内调用 */
  ensure() {
    try {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext
        if (!AC) return false
        this.ctx = new AC()
        this.master = this.ctx.createGain()
        this.master.gain.value = 0.42
        this.master.connect(this.ctx.destination)
      }
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {})
      return this.ctx.state !== 'closed'
    } catch {
      return false
    }
  }

  tone(t0, dur, f0, f1 = null, { type = 'triangle', gain = 0.4 } = {}) {
    const ctx = this.ctx
    const o = ctx.createOscillator()
    o.type = type
    o.frequency.setValueAtTime(f0, t0)
    if (f1) o.frequency.linearRampToValueAtTime(f1, t0 + dur)
    const lp = ctx.createBiquadFilter()
    lp.type = 'lowpass'
    lp.frequency.value = 2600
    const g = ctx.createGain()
    g.gain.setValueAtTime(0, t0)
    g.gain.linearRampToValueAtTime(gain, t0 + 0.006)
    g.gain.setValueAtTime(gain, Math.max(t0 + 0.007, t0 + dur - 0.018))
    g.gain.linearRampToValueAtTime(0, t0 + dur)
    o.connect(lp)
    lp.connect(g)
    g.connect(this.master)
    o.start(t0)
    o.stop(t0 + dur + 0.03)
  }

  /** SOS 紧急双音：返回循环周期（秒） */
  patternCritical(t) {
    for (let b = 0; b < 3; b++) {
      const tb = t + b * 2.1
      let off = 0
      for (let p = 0; p < 5; p++) {
        this.tone(tb + off, 0.1, p % 2 ? 760 : 960, null, { type: 'square', gain: 0.15 })
        off += p === 1 ? 0.3 : 0.2
      }
    }
    return 7.2
  }

  /** 高危告警音 */
  patternHigh(t) {
    for (let b = 0; b < 3; b++) {
      const tb = t + b * 0.58
      this.tone(tb, 0.15, 660, null, { gain: 0.42 })
      this.tone(tb + 0.21, 0.15, 520, null, { gain: 0.42 })
    }
    return 10
  }

  /** 预警提示音（单次，柔和） */
  patternWarn(t) {
    this.tone(t, 0.14, 659.25, null, { type: 'sine', gain: 0.5 })
    this.tone(t + 0.17, 0.24, 523.25, null, { type: 'sine', gain: 0.5 })
    return 60
  }

  setLevel(level) {
    if (level === this.level) return
    this.level = level
    this.nextAt = 0
    this._arm()
  }

  _arm() {
    const active = this.level !== 'none' && !!this.ctx
    if (active && !this.timer) this.timer = setInterval(() => this._tick(), 120)
    else if (!active && this.timer) {
      clearInterval(this.timer)
      this.timer = 0
    }
  }

  _tick() {
    const ctx = this.ctx
    if (!ctx || this.level === 'none' || ctx.state !== 'running') return
    const now = ctx.currentTime
    if (now < this.nextAt) return
    const t = now + 0.06
    const period =
      this.level === 'critical' ? this.patternCritical(t) : this.level === 'high' ? this.patternHigh(t) : this.patternWarn(t)
    this.nextAt = now + period
  }

  stopAll() {
    this.level = 'none'
    this.nextAt = 0
    this._arm()
  }

  /** 界面反馈音 */
  ui(kind) {
    if (!this.ctx || this.ctx.state !== 'running') return
    const t = this.ctx.currentTime + 0.02
    if (kind === 'ok') {
      this.tone(t, 0.09, 660, null, { gain: 0.22 })
      this.tone(t + 0.1, 0.14, 880, null, { gain: 0.22 })
    } else if (kind === 'cmd') this.tone(t, 0.05, 1320, null, { gain: 0.12 })
    else if (kind === 'error') this.tone(t, 0.16, 220, 180, { gain: 0.22 })
  }
}

export const alarms = new AlarmSynth()
