/* ==========================================================================
   轻量 radix-2 FFT（基-2 原位迭代）+ Hann 窗，用于 0–100 Hz 实时频谱
   纯 JS、零依赖；按点数缓存实例，避免每帧分配。
   ========================================================================== */

export class FFT {
  constructor(n) {
    this.n = n
    const bits = Math.log2(n) | 0
    this.rev = new Uint32Array(n)
    for (let i = 0; i < n; i++) {
      let r = 0
      for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1)
      this.rev[i] = r
    }
    this.cos = new Float64Array(n / 2)
    this.sin = new Float64Array(n / 2)
    for (let i = 0; i < n / 2; i++) {
      const a = (2 * Math.PI * i) / n
      this.cos[i] = Math.cos(a)
      this.sin[i] = Math.sin(a)
    }
    this.win = new Float64Array(n)
    let sum = 0
    for (let i = 0; i < n; i++) {
      // 周期 Hann 窗
      this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n)
      sum += this.win[i]
    }
    this.winSum = sum
    this.re = new Float64Array(n)
    this.im = new Float64Array(n)
    this.mag = new Float32Array(n / 2 + 1)
  }

  transform() {
    const { n, re, im, rev, cos, sin } = this
    for (let i = 0; i < n; i++) {
      const j = rev[i]
      if (j > i) {
        let tmp = re[i]
        re[i] = re[j]
        re[j] = tmp
        tmp = im[i]
        im[i] = im[j]
        im[j] = tmp
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1
      const step = n / size
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const wr = cos[k]
          const wi = -sin[k]
          const xr = re[j + half] * wr - im[j + half] * wi
          const xi = re[j + half] * wi + im[j + half] * wr
          re[j + half] = re[j] - xr
          im[j + half] = im[j] - xi
          re[j] += xr
          im[j] += xi
        }
      }
    }
  }

  /**
   * 计算幅度谱（dB，相对满量程正弦）。
   * @param getter (index) => sample 原始采样（index 为时间轴缓冲内的绝对下标）
   * @param i0 起始下标（含），共读取 n 个点
   * @param fullScale 满量程幅值（ADC counts，默认 2048 → 0 dB）
   * @returns Float32Array(n/2+1)，下标 k 对应频率 k·fs/n
   */
  spectrum(getter, i0, fullScale = 2048) {
    const { n, re, im, win } = this
    let mean = 0
    for (let i = 0; i < n; i++) mean += getter(i0 + i)
    mean /= n
    for (let i = 0; i < n; i++) {
      re[i] = (getter(i0 + i) - mean) * win[i]
      im[i] = 0
    }
    this.transform()
    const k = 2 / (this.winSum * fullScale)
    const m = this.mag
    for (let i = 0; i <= n / 2; i++) {
      const a = Math.hypot(re[i], im[i]) * k
      m[i] = a > 1e-9 ? 20 * Math.log10(a) : -200
    }
    return m
  }
}

const pool = new Map()
/** 取得最接近且不大于 maxN 的 2 的幂点数的 FFT 实例 */
export function getFFT(n) {
  let f = pool.get(n)
  if (!f) {
    f = new FFT(n)
    pool.set(n, f)
  }
  return f
}

export const pow2Floor = (n) => 2 ** Math.floor(Math.log2(Math.max(2, n)))
