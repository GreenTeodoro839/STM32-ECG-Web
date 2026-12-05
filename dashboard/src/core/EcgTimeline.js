/* ==========================================================================
   EcgTimeline —— 心电时间轴缓冲（普通 JS 类，绝不进入 Vue reactive/ref）
   --------------------------------------------------------------------------
   · 保存最近 windowSec 秒的采样（时间 t / 幅值 v / 每点 ecg_flags f），定长环形缓冲
   · pushBlock 按 t0 续接：重叠样本丢弃、间断记为 gap（渲染时断笔，绝不插值伪造）
   · block_seq 不连续 → 统计丢块数
   · 自适应速率播放时钟 playT：游标恒定滞后最新样本 lag 秒，
     消除 200 ms 分块到达造成的“帧跳步”；长时间断流后直接吸附（snap）
   · 高频数组只被 Canvas 渲染循环按帧读取，Vue 层仅在低频读取汇总量
   ========================================================================== */
import { RDetector } from './RDetector'
import { FLAG, hasFlag } from './format'

const MAX_FS = 500
const BAND_BITS = [FLAG.ARTIFACT, FLAG.SOS]

export class EcgTimeline {
  /**
   * @param {object} opt
   * @param {number} opt.windowSec 保留时长（默认 35 s）
   * @param {number} opt.capSec     缓冲容量时长（默认 ≥45 s，容纳超宽屏）
   * @param {boolean} opt.detect    是否启用本地 R 波打点
   */
  constructor({ windowSec = 35, capSec = 48, detect = true } = {}) {
    this.windowSec = windowSec
    this.capSec = Math.max(capSec, windowSec)
    this.cap = Math.ceil(this.capSec * MAX_FS) + 4096
    this.t = new Float64Array(this.cap)
    this.v = new Float32Array(this.cap)
    this.f = new Uint8Array(this.cap)
    this.detect = detect
    this.detector = detect ? new RDetector(250) : null
    this.reset()
  }

  reset() {
    this.head = 0
    this.write = 0
    this.lastSeq = null
    this.lastT = NaN
    this.fs = 250
    this.gaps = [] // {t0, t1, blocks}
    this.bands = [] // {t0, t1, bit}
    this.curBands = new Map()
    this.markers = [] // {t, kind, severity, label, eventId}
    this.beats = [] // R 峰时间（秒，升序）
    this.lostBlocks = 0
    this.totalBlocks = 0
    // 播放时钟
    this.playT = NaN
    this.rate = 1
    this.lastNow = 0
    this.lag = 0.28
    this.newestT = NaN
    this.starved = false
    this.snapCount = 0
    // 到达抖动估计
    this.lastArrival = 0
    this.jitter = 0.01
    this.linkDelay = 0.08
    if (this.detector) this.detector.reset()
  }

  get size() {
    return this.write - this.head
  }

  get startT() {
    return this.size ? this.t[this.head] : NaN
  }

  /** 二分：第一个 t >= ts 的下标 */
  lowerBound(ts) {
    let lo = this.head
    let hi = this.write
    const T = this.t
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (T[m] < ts) lo = m + 1
      else hi = m
    }
    return lo
  }

  _ensureSpace(need) {
    if (this.write + need <= this.cap) return
    let size = this.write - this.head
    if (size + need > this.cap) this.head += size + need - this.cap // 超容量：丢最旧
    if (this.head > 0) {
      const end = this.write
      this.t.copyWithin(0, this.head, end)
      this.v.copyWithin(0, this.head, end)
      this.f.copyWithin(0, this.head, end)
      this.write -= this.head
      this.head = 0
    }
  }

  _prune() {
    const keepFrom = this.lastT - this.windowSec
    const h = this.lowerBound(keepFrom)
    this.head = h
    const keepGap = (g) => g.t1 >= keepFrom
    if (this.gaps.length && !keepGap(this.gaps[0])) this.gaps = this.gaps.filter(keepGap)
    if (this.bands.length && !keepGap(this.bands[0])) this.bands = this.bands.filter(keepGap)
    if (this.markers.length && this.markers[0].t < keepFrom) this.markers = this.markers.filter((m) => m.t >= keepFrom)
    let b = 0
    while (b < this.beats.length && this.beats[b] < keepFrom) b++
    if (b) this.beats = this.beats.slice(b)
  }

  _trackBands(t0, t1, flags) {
    for (const bit of BAND_BITS) {
      if (!hasFlag(flags, bit)) continue
      const cur = this.curBands.get(bit)
      if (cur && t0 - cur.t1 < 0.6) cur.t1 = t1
      else {
        const b = { t0, t1, bit }
        this.bands.push(b)
        this.curBands.set(bit, b)
      }
    }
  }

  /**
   * 追加一个 ECG 块（契约 WS ecg：{t0, fs, samples, ecg_flags, block_seq, ...}）
   * @returns 新产生的间断 {t0,t1,blocks} 或 null
   */
  pushBlock(blk) {
    const { t0, fs, samples } = blk
    const n = samples ? samples.length : 0
    if (!n || !(fs > 0) || !Number.isFinite(t0)) return null
    let i0 = 0
    const hadData = this.size > 0 && Number.isFinite(this.lastT)
    if (hadData && t0 <= this.lastT) {
      i0 = Math.floor((this.lastT - t0) * fs + 1e-6) + 1
      if (i0 >= n) return null // 重传/重复块：丢弃
    }
    this._ensureSpace(n - i0)
    if (this.detector) this.detector.setFs(fs)
    this.fs = fs
    const flags = blk.ecg_flags | 0
    const noBeat = hasFlag(flags, FLAG.NO_HR) || hasFlag(flags, FLAG.ARTIFACT) || blk.rhythm_code === 5
    const gapTol = 1.6 / fs
    let gapInfo = null
    const { t, v, f } = this
    let w = this.write
    let lastT = this.lastT
    for (let i = i0; i < n; i++) {
      const ti = t0 + i / fs
      if (hadData && ti - lastT > gapTol) {
        gapInfo = { t0: lastT, t1: ti, blocks: 0 }
        this.gaps.push(gapInfo)
        this.curBands.clear()
      }
      t[w] = ti
      v[w] = samples[i]
      f[w] = flags
      if (this.detect && !noBeat) {
        const b = this.detector.push(ti, samples[i])
        if (b != null) this.beats.push(b)
      }
      w++
      lastT = ti
    }
    this.write = w
    this.lastT = lastT

    const seq = blk.block_seq
    if (Number.isFinite(seq)) {
      if (this.lastSeq != null) {
        const d = (seq - this.lastSeq) >>> 0 // uint32 回绕
        if (d > 1) {
          const lost = d - 1
          this.lostBlocks += lost
          if (gapInfo) gapInfo.blocks = lost
          else if (!hadData) this.lostBlocks += 0
        }
      }
      this.lastSeq = seq
    }
    this.totalBlocks++
    this._trackBands(t0 + i0 / fs, lastT, flags)

    if (!(lastT <= this.newestT)) this.newestT = lastT
    if (!Number.isFinite(this.playT)) {
      this.playT = this.newestT - this.lag
      this.lastNow = 0
    }
    this._prune()
    return gapInfo
  }

  /** 收到块时由流处理器调用：估计到达抖动并自适应目标滞后 lag */
  noteArrival(nowMs) {
    const arr = nowMs
    if (this.lastArrival) {
      const dt = Math.abs((arr - this.lastArrival) / 1000 - 0.2)
      if (dt < 1.5) this.jitter = 0.9 * this.jitter + 0.1 * dt
    }
    this.lastArrival = arr
    this.lag = Math.min(1.2, Math.max(0.26, 0.14 + this.linkDelay + 4 * this.jitter))
  }

  /** 链路延迟（秒）更新（来自 telemetry link.delay_ms） */
  noteLinkDelay(delayMs) {
    if (Number.isFinite(delayMs) && delayMs >= 0) this.linkDelay = delayMs / 1000
  }

  /** 推进播放时钟（每帧调用） */
  advance(nowMs) {
    if (!Number.isFinite(this.playT) || !Number.isFinite(this.newestT)) return
    let dt = this.lastNow ? (nowMs - this.lastNow) / 1000 : 0
    this.lastNow = nowMs
    if (!(dt > 0)) dt = 0
    if (dt > 0.1) dt = 0.1 // 页面挂起/长卡顿：不补播
    const newest = this.newestT
    const err = newest - this.lag - this.playT // >0：落后（尚有缓冲）；<0：缓冲不足
    if (err > 1.5) {
      // 长时间断流后恢复：游标直接吸附到最新数据，历史区间留作真实缺口
      this.playT = newest - this.lag
      this.rate = 1
      this.snapCount++
    } else {
      let target = 1
      const cushion = newest - this.playT
      if (err > 0.05) target = 1 + Math.min(0.25, err * 0.8)
      else if (err < -0.05 && cushion > 0.05) target = 1 - Math.min(0.1, -err * 0.8)
      this.rate += (target - this.rate) * Math.min(1, dt * 5)
      this.playT += dt * this.rate
    }
    this.starved = this.playT - newest > 0.15
  }

  /** 解除冻结后重新对齐到最新数据 */
  resync() {
    if (Number.isFinite(this.newestT)) {
      this.playT = this.newestT - this.lag
      this.rate = 1
      this.lastNow = 0
    }
  }

  /** 添加时间轴标记（事件：症状旗标 / 报警刻度） */
  addMarker(m) {
    if (!Number.isFinite(m.t)) return
    this.markers.push(m)
    this.markers.sort((a, b) => a.t - b.t)
  }

  /** 冻结当前视图（拷贝可见窗口，供渲染器离线绘制） */
  snapshotView() {
    const a = this.head
    const b = this.write
    return {
      t: this.t.slice(a, b),
      v: this.v.slice(a, b),
      f: this.f.slice(a, b),
      head: 0,
      write: b - a,
      playT: this.playT,
      newestT: this.newestT,
      starved: false,
      frozen: true,
      fs: this.fs,
      beats: this.beats.slice(),
      bands: this.bands.map((x) => ({ t0: x.t0, t1: x.t1, bit: x.bit })),
      gaps: this.gaps.map((x) => ({ ...x })),
      markers: this.markers.map((x) => ({ ...x })),
    }
  }
}
