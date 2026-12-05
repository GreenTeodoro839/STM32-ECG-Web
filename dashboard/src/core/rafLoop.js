/* ==========================================================================
   全局 requestAnimationFrame 循环：所有 Canvas 渲染器共用一条循环，
   无订阅者时自动停止；页面隐藏时暂停推进。
   ========================================================================== */

class RafLoop {
  constructor() {
    this.fns = new Set()
    this.id = 0
    this.running = false
    this._tick = this._tick.bind(this)
  }

  /** 注册每帧回调，返回取消函数 */
  add(fn) {
    this.fns.add(fn)
    this._start()
    return () => this.remove(fn)
  }

  remove(fn) {
    this.fns.delete(fn)
    if (!this.fns.size) this._stop()
  }

  _start() {
    if (this.running) return
    this.running = true
    this.id = requestAnimationFrame(this._tick)
  }

  _stop() {
    if (!this.running) return
    this.running = false
    cancelAnimationFrame(this.id)
  }

  _tick(ts) {
    if (!this.running) return
    this.id = requestAnimationFrame(this._tick)
    if (typeof document !== 'undefined' && document.hidden) return
    for (const fn of this.fns) {
      try {
        fn(ts)
      } catch (e) {
        console.error('[rafLoop]', e)
      }
    }
  }
}

export const rafLoop = new RafLoop()

/** 简单的 ResizeObserver 封装：元素尺寸变化时回调 {width,height} */
export function observeSize(el, cb) {
  if (!el || typeof ResizeObserver === 'undefined') return () => {}
  let lastW = 0
  let lastH = 0
  const ro = new ResizeObserver((entries) => {
    const r = entries[0].contentRect
    const w = Math.round(r.width)
    const h = Math.round(r.height)
    if (w === lastW && h === lastH) return
    lastW = w
    lastH = h
    cb(w, h)
  })
  ro.observe(el)
  return () => ro.disconnect()
}
