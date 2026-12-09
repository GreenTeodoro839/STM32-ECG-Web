/**
 * Dependency-free charts for the ECG dashboard.
 * Packets retain their raw 12-bit ADC samples; the chart displays ADC-pin volts.
 * This is not a calibration of voltage at the body's electrodes.
 */

const TRACE = '#217b70';
const FONT = 'Inter, "PingFang SC", "Microsoft YaHei", sans-serif';
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const number = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
};
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const size = (value, fallback, minimum) => Math.max(minimum, number(value) ?? fallback);
const ADC_MAX = 4095;
const ADC_REFERENCE_VOLTS = 3.3;
const DISPLAY_BUFFER_SECONDS = 0.32;
const RETAINED_SECONDS = 12;
// The longest viewport is ten seconds. Rejoin the live edge before its
// playback delay can make retention discard samples still on screen.
const MAX_LIVE_LAG_SECONDS = 1.5;
const rawSample = (value) => {
  const sample = number(value);
  return sample !== null && sample >= 0 && sample <= ADC_MAX ? sample : null;
};

/** 12-bit ADC-pin voltage. Invalid samples remain gaps, never clipped values. */
export function adcToVoltage(value) {
  const sample = rawSample(value);
  return sample === null ? null : sample * ADC_REFERENCE_VOLTS / ADC_MAX;
}

/**
 * The clock in ECG packets is device-relative seconds, not a Unix timestamp.
 * A 320 ms buffer absorbs normal 200 ms packet delivery and modest jitter.
 * The playhead follows the display clock, not the arrival time of each packet.
 */
export class ECGChart {
  constructor(canvas, { seconds = 5, live = true, streaming = true, onFrame = () => {} } = {}) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new TypeError('ECGChart requires a canvas element.');
    }
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this.seconds = seconds === 10 ? 10 : 5;
    this.live = Boolean(live);
    this._streaming = Boolean(streaming);
    this._awaitingLivePacket = false;
    this.paused = false;
    this.amplitude = 1;
    this.onFrame = typeof onFrame === 'function' ? onFrame : () => {};
    this._segments = [];
    this._latest = null;
    this._receivedAt = 0;
    this._frozen = null;
    this._replay = false;
    this._destroyed = false;
    this._width = 0;
    this._height = 0;
    this._ratio = 1;
    this._frame = null;
    this._dirty = true;
    this._layout = null;
    this._grid = null;
    this._gridContext = null;
    this._gridDirty = true;
    this._trace = null;
    this._playhead = null;
    this._clockAt = null;
    this._clockStarted = false;
    this._playbackRate = 1;
    this._targetRate = 1;
    this._lastNotice = 0;
    this._frameTimes = new Float64Array(512);
    this._timeHead = 0;
    this._timeCount = 0;
    this._drawCount = 0;
    this._drawTotalMs = 0;
    this._drawPeakMs = 0;
    this._document = canvas.ownerDocument || globalThis.document;
    this._tick = this._tick.bind(this);
    this._resize = this._resize.bind(this);
    this._visibilityChanged = this._visibilityChanged.bind(this);
    this._document?.addEventListener('visibilitychange', this._visibilityChanged);
    this._observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(this._resize) : null;
    this._observer?.observe(canvas);
    if (!this._observer && typeof window !== 'undefined') {
      window.addEventListener('resize', this._resize);
    }
    this._resize();
    this._schedule();
  }

  /** Append one decoded packet; return whether new samples were accepted. */
  push({ t0, fs, samples } = {}) {
    if (this._destroyed || this._replay) return false;
    const start = number(t0);
    const rate = number(fs);
    if (start === null || rate === null || rate <= 0 || rate > 100000) return false;
    if (!Array.isArray(samples) && !ArrayBuffer.isView(samples)) return false;
    if (!samples.length) return false;

    // Keep at most twelve seconds, even when a backlog arrives in one block.
    const offset = Math.max(0, samples.length - Math.ceil(rate * RETAINED_SECONDS));
    const values = Array.from(samples.slice(offset), rawSample);
    const packetStart = start + offset / rate;
    const end = packetStart + (values.length - 1) / rate;

    // A reconnect may restart the device-relative clock, even by less than
    // twelve seconds. A delayed packet during an uninterrupted stream must
    // not erase good history; explicit boot changes are reset by the caller.
    const resuming = this._awaitingLivePacket;
    if (resuming && this._latest !== null && end < this._latest - 0.5 / rate) this.reset();
    const last = this._segments.at(-1);
    if (last && end <= last.end && packetStart >= last.start) return false;

    let skip = 0;
    if (last && packetStart <= last.end) {
      skip = Math.floor((last.end - packetStart) * rate + 1.00001);
    }
    if (skip >= values.length) return false;
    const segment = {
      start: packetStart + skip / rate,
      end,
      fs: rate,
      samples: skip ? values.slice(skip) : values,
    };
    const now = performance.now();
    // Advance using the old buffer before admitting a new packet. Arrival never
    // snaps a running playhead forwards or backwards.
    this._advanceClock(now);
    this._segments.push(segment);
    this._latest = end;
    this._receivedAt = now;
    this._awaitingLivePacket = false;
    // Offline snapshots are static. Enabling a connection alone does not
    // restart them; the first accepted live packet establishes the new clock.
    if (!this._streaming) this._primeClock(now);
    else if (!this._clockStarted || resuming
      || (!this.paused && this._playhead < end - MAX_LIVE_LAG_SECONDS)) this._primeClock(now);
    else {
      const lag = this._latest - this._playhead;
      // Slow, bounded drift correction; the frame clock smooths even this small
      // rate change. The packet's 200 ms sawtooth is never used as a frame clock.
      this._targetRate = clamp(1 + (lag - DISPLAY_BUFFER_SECONDS) * 0.08, 0.98, 1.02);
    }
    const cutoff = end - RETAINED_SECONDS;
    while (this._segments.length && this._segments[0].end < cutoff) {
      this._segments.shift();
    }
    // Trim a large leading block rather than retaining hidden older samples.
    const first = this._segments[0];
    if (first && first.start < cutoff) {
      const trim = Math.ceil((cutoff - first.start) * first.fs);
      this._segments[0] = {
        ...first,
        start: first.start + trim / first.fs,
        samples: first.samples.slice(trim),
      };
    }
    if (!this.paused) {
      this._trace = null;
      this._dirty = true;
      this._schedule();
    }
    return true;
  }

  /**
   * Load a server backlog atomically. An offline backlog is a static capture,
   * not newly received live data, so it must not consume the playback buffer.
   */
  setSnapshot(blocks = [], { streaming = this._streaming } = {}) {
    if (this._destroyed) return;
    this._streaming = false;
    this._awaitingLivePacket = false;
    this.reset();
    for (const block of Array.isArray(blocks) ? blocks : []) this.push(block);
    this._streaming = Boolean(streaming);
    this._primeClock(performance.now());
    if (this.paused) this._frozen = {
      segments: this._segments.slice(),
      end: this._playhead ?? this.seconds,
    };
    this._dirty = true;
    this._schedule();
  }

  /** Device/transport availability, independent of the user's pause button. */
  setStreaming(streaming) {
    if (this._destroyed) return;
    const next = Boolean(streaming);
    if (next === this._streaming) return;
    if (!next) this._advanceClock(performance.now());
    this._streaming = next;
    this._awaitingLivePacket = next;
    this._clockAt = null;
    this._timeHead = 0;
    this._timeCount = 0;
    if (this._frame !== null) cancelAnimationFrame(this._frame);
    this._frame = null;
    this._dirty = true;
    this._schedule();
  }

  reset() {
    if (this._destroyed) return;
    this._segments = [];
    this._latest = null;
    this._receivedAt = 0;
    this._frozen = this.paused ? { segments: [], end: this.seconds } : null;
    this._replay = false;
    this._playhead = null;
    this._clockAt = null;
    this._clockStarted = false;
    this._playbackRate = 1;
    this._targetRate = 1;
    this._trace = null;
    this._gridDirty = true;
    this._timeHead = 0;
    this._timeCount = 0;
    this._drawCount = 0;
    this._drawTotalMs = 0;
    this._drawPeakMs = 0;
    this._dirty = true;
    this._schedule();
  }

  setSeconds(seconds) {
    if (this._destroyed) return;
    this.seconds = seconds === 10 ? 10 : 5;
    this._invalidateLayout();
    this._dirty = true;
    this._schedule();
  }

  setPaused(paused) {
    if (this._destroyed) return;
    const next = Boolean(paused);
    if (next === this.paused) return;
    if (next) {
      // Segments are immutable after insertion. Retain exactly the visible frame.
      this._frozen = {
        segments: this._segments.slice(),
        end: this._displayEnd(performance.now()),
      };
    } else {
      this._frozen = null;
      // Resume the current live window instead of replaying time spent paused.
      if (this._streaming && !this._awaitingLivePacket) this._primeClock(performance.now());
    }
    this.paused = next;
    this._trace = null;
    this._dirty = true;
    this._schedule();
  }

  setAmplitude(amplitude = 1) {
    if (this._destroyed) return;
    this.amplitude = clamp(number(amplitude) ?? 1, 0.25, 4);
    this._invalidateLayout();
    this._dirty = true;
    this._schedule();
  }

  /** Show a static event capture. duration is an optional visible span in seconds. */
  setReplay({ samples = [], fs = 250 } = {}, { duration } = {}) {
    if (this._destroyed) return;
    this.reset();
    this._replay = true;
    this.paused = false;
    const rate = number(fs);
    if ((!Array.isArray(samples) && !ArrayBuffer.isView(samples)) || !rate || rate < 0 || rate > 100000) {
      return;
    }
    const values = Array.from(samples.slice(0, Math.ceil(rate * 12)), rawSample);
    const span = values.length / rate;
    this.seconds = clamp(number(duration) ?? (span || 10), 0.1, 12);
    if (values.length) {
      this._segments = [{ start: 0, end: (values.length - 1) / rate, fs: rate, samples: values }];
      this._latest = this.seconds;
    }
    this._invalidateLayout();
    this._dirty = true;
    this._schedule();
  }

  destroy() {
    this._destroyed = true;
    if (this._frame !== null) cancelAnimationFrame(this._frame);
    this._frame = null;
    this._observer?.disconnect();
    if (!this._observer && typeof window !== 'undefined') {
      window.removeEventListener('resize', this._resize);
    }
    this._document?.removeEventListener('visibilitychange', this._visibilityChanged);
    this._segments = [];
    this._frozen = null;
    this._trace = null;
    this._grid = null;
    this._gridContext = null;
  }

  /** Renderer diagnostics only; refresh cadence is measured, never promised. */
  getStats() {
    const now = performance.now();
    const first = this._frameTimes[this._timeHead];
    const last = this._frameTimes[(this._timeHead + this._timeCount - 1) % this._frameTimes.length];
    const interval = this._timeCount > 1 && last > first
      ? (last - first) / (this._timeCount - 1) : 0;
    // Some browsers throttle painting while still delivering data/timers.
    // Keep a slow but genuine cadence observable between its frames, rather
    // than turning every reading more than 250 ms after a paint into zero.
    const fresh = interval > 0 && now - last <= Math.max(250, interval * 2);
    const active = !this._destroyed && !this.paused && !this._document?.hidden
      && this.live && this._streaming && !this._awaitingLivePacket
      && !this._replay && this._latest !== null && this._playhead < this._latest;
    return {
      // _frame is briefly null inside _tick, including the public onFrame
      // callback. It is a scheduling handle, not evidence that rendering stopped.
      fps: active && fresh ? 1000 / interval : 0,
      frames: this._drawCount,
      averageDrawMs: this._drawCount ? this._drawTotalMs / this._drawCount : 0,
      peakDrawMs: this._drawPeakMs,
    };
  }

  _invalidateLayout() {
    this._layout = null;
    this._gridDirty = true;
    this._trace = null;
  }

  _visibilityChanged() {
    if (this._destroyed) return;
    if (this._document?.hidden) {
      if (this._frame !== null) cancelAnimationFrame(this._frame);
      this._frame = null;
      this._clockAt = null;
    } else {
      if (!this.paused && !this._replay && this._streaming && !this._awaitingLivePacket) {
        this._primeClock(performance.now());
      }
      this._dirty = true;
      this._schedule();
    }
  }

  _resize() {
    if (this._destroyed) return;
    const bounds = this.canvas.getBoundingClientRect();
    this._width = Math.max(0, bounds.width);
    this._height = Math.max(0, bounds.height);
    this._ratio = clamp(globalThis.devicePixelRatio || 1, 1, 3);
    const width = Math.round(this._width * this._ratio);
    const height = Math.round(this._height * this._ratio);
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this._invalidateLayout();
    this._dirty = true;
    this._schedule();
  }

  _schedule() {
    if (!this._destroyed && !this._document?.hidden && this._frame === null
      && typeof requestAnimationFrame === 'function') {
      this._frame = requestAnimationFrame(this._tick);
    }
  }

  _displayEnd(now) {
    if (this._latest === null) return this.seconds;
    if (this._replay || !this.live) return this._latest;
    this._advanceClock(now);
    return this._playhead;
  }

  _primeClock(now) {
    const buffered = this._streaming && !this._awaitingLivePacket && this.live && !this._replay;
    this._playhead = this._latest === null ? null : this._latest - (buffered ? DISPLAY_BUFFER_SECONDS : 0);
    this._clockAt = now;
    this._playbackRate = 1;
    this._targetRate = 1;
  }

  _advanceClock(now) {
    if (this._latest === null || this._playhead === null || !this.live || !this._streaming
      || this._awaitingLivePacket || this._replay
      || this.paused || this._document?.hidden) return;
    const clockAt = Math.max(now, this._clockAt ?? now);
    const elapsed = this._clockAt === null ? 0 : (clockAt - this._clockAt) / 1000;
    this._clockAt = clockAt;
    const previousRate = this._playbackRate;
    this._playbackRate += (this._targetRate - this._playbackRate) * Math.min(1, elapsed);
    // Never extrapolate unseen samples. When the buffer runs dry the final
    // known frame stays still, and no further animation callbacks are needed.
    this._playhead = Math.min(this._latest,
      this._playhead + elapsed * (previousRate + this._playbackRate) / 2);
  }

  _tick(now) {
    this._frame = null;
    if (this._destroyed || this._document?.hidden || !this.context
      || this._width < 30 || this._height < 30) return;
    const previousEnd = this._playhead;
    const end = this.paused && this._frozen ? this._frozen.end : this._displayEnd(now);
    const moving = this.live && this._streaming && !this._awaitingLivePacket
      && !this.paused && !this._replay && this._latest !== null;
    // One draw per requested animation frame: 60/120/144 Hz are all supported
    // without a timer cap. Frame work is a cached grid plus one translated path.
    if (this._dirty || (moving && previousEnd !== end)) {
      const started = performance.now();
      this._draw(now, end);
      this._recordFrame(now, Math.max(0, performance.now() - started));
      this._dirty = false;
    }
    if (moving) this._clockStarted = true;
    if (this._dirty || (moving && this._playhead < this._latest)) this._schedule();
  }

  _recordFrame(now, duration) {
    this._drawCount += 1;
    this._drawTotalMs += duration;
    this._drawPeakMs = Math.max(this._drawPeakMs, duration);
    const times = this._frameTimes;
    if (this._timeCount === times.length) {
      this._timeHead = (this._timeHead + 1) % times.length;
      this._timeCount -= 1;
    }
    times[(this._timeHead + this._timeCount) % times.length] = now;
    this._timeCount += 1;
    // At low display cadences retain the last two real frames so there is still
    // a measurable interval; a one-second window alone may contain only one.
    while (this._timeCount > 2 && times[this._timeHead] < now - 1000) {
      this._timeHead = (this._timeHead + 1) % times.length;
      this._timeCount -= 1;
    }
  }

  _getLayout() {
    if (this._layout) return this._layout;
    const width = this._width;
    const height = this._height;
    const left = width < 420 ? 42 : 48;
    const right = 14;
    const top = 25;
    const bottom = 27;
    const plotWidth = Math.max(1, width - left - right);
    const plotHeight = Math.max(1, height - top - bottom);
    const midpoint = ADC_REFERENCE_VOLTS / 2;
    const halfRange = midpoint / this.amplitude;
    const minY = midpoint - halfRange;
    const maxY = midpoint + halfRange;
    const pxPerVolt = plotHeight / (maxY - minY);
    this._layout = {
      left, top, plotWidth, plotHeight, minY, maxY,
      pxPerSecond: plotWidth / this.seconds,
      pxPerVolt, yBase: top + maxY * pxPerVolt,
    };
    return this._layout;
  }

  _drawGrid(ctx, layout) {
    const { left, top, plotWidth, plotHeight, minY, maxY, pxPerVolt, yBase } = layout;
    const width = this._width;
    ctx.setTransform(this._ratio, 0, 0, this._ratio, 0, 0);
    ctx.clearRect(0, 0, width, this._height);

    ctx.fillStyle = '#fefcfc';
    ctx.fillRect(left, top, plotWidth, plotHeight);
    ctx.lineWidth = 0.65;
    // Five fine divisions per major vertical grid interval.
    const majorSeconds = this.seconds <= 5 ? 1 : 2;
    const gridSeconds = majorSeconds / 5;
    for (let value = 0; value <= this.seconds + 0.001; value += gridSeconds) {
      const px = left + value / this.seconds * plotWidth;
      const major = Math.abs(value / majorSeconds - Math.round(value / majorSeconds)) < 0.01;
      ctx.strokeStyle = major ? '#eadedd' : '#f3eaea';
      ctx.beginPath();
      ctx.moveTo(px, top);
      ctx.lineTo(px, top + plotHeight);
      ctx.stroke();
    }
    for (let index = 0; index <= 20; index += 1) {
      const py = top + index / 20 * plotHeight;
      const major = index % 5 === 0;
      ctx.strokeStyle = major ? '#e9dddc' : '#f3eaea';
      ctx.beginPath();
      ctx.moveTo(left, py);
      ctx.lineTo(left + plotWidth, py);
      ctx.stroke();
    }
    ctx.font = `12px ${FONT}`;
    ctx.fillStyle = '#879392';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const value of [minY, ADC_REFERENCE_VOLTS / 2, maxY]) {
      ctx.fillText(String(Number(value.toFixed(3))), left - 9, yBase - value * pxPerVolt);
    }
    ctx.textAlign = 'left';
    ctx.font = `10px ${FONT}`;
    ctx.fillText('V', 3, 12);
    ctx.font = `12px ${FONT}`;
    ctx.textBaseline = 'top';
    const tickCount = width < 420 ? 3 : 5;
    for (let index = 0; index <= tickCount; index += 1) {
      const value = index * this.seconds / tickCount;
      const label = this._replay ? value : value - this.seconds;
      const rounded = Math.abs(label) < 0.001 ? 0 : Math.round(label * 10) / 10;
      ctx.textAlign = index === 0 ? 'left' : index === tickCount ? 'right' : 'center';
      ctx.fillText(`${rounded} s`, left + value / this.seconds * plotWidth, top + plotHeight + 10);
    }

  }

  _prepareGrid(layout) {
    if (!this._grid) {
      this._grid = typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(1, 1) : this._document?.createElement('canvas');
      this._gridContext = this._grid?.getContext('2d') || null;
    }
    if (this._gridDirty && this._gridContext) {
      this._grid.width = this.canvas.width;
      this._grid.height = this.canvas.height;
      this._drawGrid(this._gridContext, layout);
      this._gridDirty = false;
    }
  }

  _prepareTrace(segments, layout) {
    if (this._trace) return this._trace;
    const path = typeof Path2D === 'function' ? new Path2D() : null;
    const commands = path ? null : [];
    const ranges = [];
    const origin = segments[0]?.start || 0;
    const rawScale = ADC_REFERENCE_VOLTS / ADC_MAX * layout.pxPerVolt;
    let previousTime = null;
    let previousRate = null;
    let drawing = false;
    let range = null;
    let bucket = null;
    let firstTime = 0, firstValue = 0, lastTime = 0, lastValue = 0;
    let minTime = 0, minValue = 0, maxTime = 0, maxValue = 0;
    const append = (time, value) => {
      const x = (time - origin) * layout.pxPerSecond;
      const y = layout.yBase - value * rawScale;
      if (path) {
        if (drawing) path.lineTo(x, y);
        else path.moveTo(x, y);
      } else commands.push(drawing ? 1 : 0, x, y);
      drawing = true;
    };
    const flush = () => {
      if (bucket === null) return;
      append(firstTime, firstValue);
      // Keep first/last and both extrema in their original time order. Dense
      // samples share a physical-pixel column; peaks are never averaged away.
      if (minTime < maxTime) {
        if (minTime > firstTime) append(minTime, minValue);
        if (maxTime > firstTime) append(maxTime, maxValue);
      } else {
        if (maxTime > firstTime) append(maxTime, maxValue);
        if (minTime > firstTime && minTime !== maxTime) append(minTime, minValue);
      }
      if (lastTime > Math.max(firstTime, minTime, maxTime)) append(lastTime, lastValue);
      bucket = null;
    };
    const split = () => {
      flush();
      drawing = false;
      range = null;
      previousTime = null;
    };
    for (const segment of segments) {
      for (let i = 0; i < segment.samples.length; i += 1) {
        const time = segment.start + i / segment.fs;
        const value = segment.samples[i];
        if (value === null) {
          split();
          continue;
        }
        const gap = previousTime !== null
          && time - previousTime > 1.8 / Math.min(previousRate || segment.fs, segment.fs);
        if (gap) split();
        if (!range) {
          range = { start: time, end: time };
          ranges.push(range);
        } else range.end = time;
        const column = Math.floor((time - origin) * layout.pxPerSecond * this._ratio);
        if (column !== bucket) {
          flush();
          bucket = column;
          firstTime = minTime = maxTime = lastTime = time;
          firstValue = minValue = maxValue = lastValue = value;
        } else {
          lastTime = time;
          lastValue = value;
          if (value < minValue) { minTime = time; minValue = value; }
          if (value > maxValue) { maxTime = time; maxValue = value; }
        }
        previousTime = time;
        previousRate = segment.fs;
      }
    }
    flush();
    this._trace = { path, commands, ranges, origin };
    return this._trace;
  }

  _draw(now, end) {
    const ctx = this.context;
    const layout = this._getLayout();
    const { left, top, plotWidth, plotHeight, pxPerSecond } = layout;
    const start = end - this.seconds;
    const segments = this.paused && this._frozen ? this._frozen.segments : this._segments;
    this._prepareGrid(layout);
    ctx.setTransform(this._ratio, 0, 0, this._ratio, 0, 0);
    ctx.clearRect(0, 0, this._width, this._height);
    if (this._gridContext) ctx.drawImage(this._grid, 0, 0, this._width, this._height);
    else this._drawGrid(ctx, layout);
    const trace = this._prepareTrace(segments, layout);
    let hasVisible = false;
    for (const range of trace.ranges) {
      if (range.end >= start && range.start <= end) { hasVisible = true; break; }
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, plotWidth, plotHeight);
    ctx.clip();
    ctx.translate(left + (trace.origin - start) * pxPerSecond, 0);
    ctx.strokeStyle = TRACE;
    ctx.lineWidth = 1.65;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (trace.path) ctx.stroke(trace.path);
    else {
      ctx.beginPath();
      for (let i = 0; i < trace.commands.length; i += 3) {
        const x = trace.commands[i + 1], y = trace.commands[i + 2];
        if (trace.commands[i]) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      }
      ctx.stroke();
    }
    ctx.restore();
    if (!hasVisible) {
      ctx.fillStyle = 'rgba(254, 252, 252, .94)';
      const textWidth = Math.min(190, plotWidth - 8);
      ctx.fillRect(left + (plotWidth - textWidth) / 2, top + plotHeight / 2 - 20, textWidth, 40);
      ctx.fillStyle = '#879392';
      ctx.font = `13px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(this._replay ? '暂无可回放的波形' : '等待心电数据', left + plotWidth / 2, top + plotHeight / 2);
    }
    if (now - this._lastNotice >= 500) {
      this._lastNotice = now;
      this.onFrame({ hasData: hasVisible, paused: this.paused, seconds: this.seconds, end });
    }
  }
}

/** Compact decorative summaries. Null values always split the trace. */
export function sparkline(values = [], { width = 120, height = 36, color = '#267c70', fill = false } = {}) {
  const w = size(width, 120, 10);
  const h = size(height, 36, 10);
  const input = Array.isArray(values) || ArrayBuffer.isView(values) ? Array.from(values, number) : [];
  const valid = input.filter((value) => value !== null);
  const label = '趋势示意';
  if (!valid.length) {
    return `<svg class="sparkline sparkline-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="M2 ${h / 2}H${w - 2}" fill="none" stroke="#e0e7e5" stroke-width="1.5"/></svg>`;
  }
  let min = Infinity;
  let max = -Infinity;
  for (const value of valid) { min = Math.min(min, value); max = Math.max(max, value); }
  if (min === max) { min -= 1; max += 1; }
  const x = (index) => 2 + index / Math.max(1, input.length - 1) * (w - 4);
  const y = (value) => h - 4 - (value - min) / (max - min) * (h - 8);
  const groups = [];
  let points = [];
  input.forEach((value, index) => {
    if (value === null) { if (points.length) groups.push(points); points = []; }
    else points.push([x(index), y(value)]);
  });
  if (points.length) groups.push(points);
  const stroke = escape(color);
  const paths = groups.map((group) => {
    const d = group.map(([px, py], index) => `${index ? 'L' : 'M'}${px.toFixed(2)},${py.toFixed(2)}`).join(' ');
    const area = fill ? `<path d="${d}L${group.at(-1)[0].toFixed(2)},${h}L${group[0][0].toFixed(2)},${h}Z" fill="${stroke}" fill-opacity=".08"/>` : '';
    return `${area}<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
  }).join('');
  return `<svg class="sparkline sparkline-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${label}">${paths}</svg>`;
}

function reducedGroup(group, budget) {
  if (group.length <= budget) return group;
  const result = [group[0]];
  const bucketSize = Math.max(1, Math.ceil(group.length / Math.max(1, (budget - 2) / 2)));
  for (let index = 1; index < group.length - 1; index += bucketSize) {
    const bucket = group.slice(index, Math.min(group.length - 1, index + bucketSize));
    let min = bucket[0];
    let max = bucket[0];
    for (const point of bucket) {
      if (point.value < min.value) min = point;
      if (point.value > max.value) max = point;
    }
    if (min.time <= max.time) { result.push(min); if (min !== max) result.push(max); }
    else { result.push(max); if (min !== max) result.push(min); }
  }
  result.push(group.at(-1));
  return result;
}

/** Historical trend with true timestamp spacing and preserved bucket extrema. */
export function trendChart(rows = [], { metric = 'hr', width = 900, height = 200 } = {}) {
  const w = size(width, 900, 280);
  const h = size(height, 200, 130);
  const left = 43, right = 16, top = 23, bottom = 33;
  const pw = w - left - right;
  const ph = h - top - bottom;
  const units = { hr: 'bpm', rr_ms: 'ms', sqi: '%', temp_c: '°C', humi_pct: '%', motion_score: '' };
  const names = { hr: '心率', rr_ms: 'R-R 间期', sqi: '信号质量', temp_c: '环境温度', humi_pct: '环境湿度', motion_score: '体动强度' };
  const unit = units[metric] || '';
  const name = names[metric] || String(metric);
  const points = (Array.isArray(rows) ? rows : [])
    .map((row) => ({ time: number(row?.t_ms), value: number(row?.[metric]) }))
    .filter((point) => point.time !== null).sort((a, b) => a.time - b.time);
  const valid = points.filter((point) => point.value !== null);
  const open = `<svg class="trend-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escape(name)}趋势，单位 ${escape(unit)}" xmlns="http://www.w3.org/2000/svg">`;
  if (!valid.length) {
    return `${open}<line x1="${left}" y1="${h - bottom}" x2="${w - right}" y2="${h - bottom}" stroke="#e7eeec"/><text x="${w / 2}" y="${h / 2}" text-anchor="middle" font-family="${escape(FONT)}" font-size="14" fill="#81908d">所选时段暂无数据</text></svg>`;
  }
  const first = points[0].time;
  const last = points.at(-1).time;
  const rangeTime = Math.max(1000, last - first);
  let min = Infinity, max = -Infinity;
  for (const point of valid) { min = Math.min(min, point.value); max = Math.max(max, point.value); }
  const minimumSpan = metric === 'hr' ? 20 : metric === 'rr_ms' ? 100 : metric === 'sqi' ? 20 : 4;
  const span = Math.max(minimumSpan, max - min);
  const midpoint = (min + max) / 2;
  const roughStep = span / 4;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const step = [1, 2, 2.5, 5, 10].map((value) => value * magnitude).find((value) => value >= roughStep) || magnitude * 10;
  const yMin = Math.floor((midpoint - span / 2 - step * 0.15) / step) * step;
  const yMax = Math.ceil((midpoint + span / 2 + step * 0.15) / step) * step;
  const x = (time) => left + (time - first) / rangeTime * pw;
  const y = (value) => top + (yMax - value) / Math.max(0.01, yMax - yMin) * ph;
  const format = (time, full = false) => new Date(time).toLocaleString('zh-CN', full
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
    : { hour: '2-digit', minute: '2-digit', ...(rangeTime < 120000 ? { second: '2-digit' } : {}), hour12: false });
  const parts = [open, `<g font-family="${escape(FONT)}" font-size="12" fill="#83918d">`];
  const yIntervals = Math.max(1, Math.round((yMax - yMin) / step));
  for (let index = 0; index <= yIntervals; index += 1) {
    const py = top + ph * index / yIntervals;
    const value = yMax - step * index;
    parts.push(`<line x1="${left}" y1="${py}" x2="${w - right}" y2="${py}" stroke="#e7eeec" stroke-dasharray="3 4"/><text x="${left - 10}" y="${py + 4}" text-anchor="end">${Number(value.toFixed(1))}</text>`);
  }
  const xIntervals = w < 450 ? 3 : w < 700 ? 4 : 5;
  for (let index = 0; index <= xIntervals; index += 1) {
    const time = first + rangeTime * index / xIntervals;
    parts.push(`<text x="${left + pw * index / xIntervals}" y="${h - 8}" text-anchor="${index === 0 ? 'start' : index === xIntervals ? 'end' : 'middle'}">${escape(format(time))}</text>`);
  }
  parts.push(`<text x="4" y="13" fill="#8b9894">${escape(unit)}</text></g>`);
  const differences = points.slice(1, 500).map((point, index) => point.time - points[index].time).filter((value) => value > 0).sort((a, b) => a - b);
  const typicalGap = differences[Math.floor(differences.length / 2)] || rangeTime;
  const groups = [];
  let group = [];
  let previous = null;
  for (const point of points) {
    if (point.value === null || (previous !== null && point.time - previous > typicalGap * 5)) {
      if (group.length) groups.push(group);
      group = [];
    }
    if (point.value !== null) group.push(point);
    previous = point.time;
  }
  if (group.length) groups.push(group);
  const budget = Math.max(80, Math.round(w / 2));
  for (const raw of groups) {
    const reduced = reducedGroup(raw, Math.max(4, Math.round(budget * raw.length / valid.length)));
    const d = reduced.map((point, index) => `${index ? 'L' : 'M'}${x(point.time).toFixed(2)},${y(point.value).toFixed(2)}`).join(' ');
    parts.push(`<path d="${d}L${x(reduced.at(-1).time).toFixed(2)},${top + ph}L${x(reduced[0].time).toFixed(2)},${top + ph}Z" fill="${TRACE}" fill-opacity=".045"/><path d="${d}" fill="none" stroke="${TRACE}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`);
    if (reduced.length === 1) parts.push(`<circle cx="${x(reduced[0].time)}" cy="${y(reduced[0].value)}" r="3" fill="${TRACE}"/>`);
    const tooltipStep = Math.max(1, Math.ceil(reduced.length / 100));
    for (let index = 0; index < reduced.length; index += tooltipStep) {
      const point = reduced[index];
      parts.push(`<circle cx="${x(point.time).toFixed(2)}" cy="${y(point.value).toFixed(2)}" r="7" fill="transparent"><title>${escape(format(point.time, true))} · ${escape(name)} ${point.value} ${escape(unit)}</title></circle>`);
    }
  }
  parts.push('</svg>');
  return parts.join('');
}

/** Fall impact acceleration magnitude envelope (g) for event replay modals. */
export function accEnvelopeChart(samples = [], { fs = 8, width = 660, height = 136 } = {}) {
  const w = size(width, 660, 260);
  const h = size(height, 136, 100);
  const left = 38, right = 14, top = 20, bottom = 26;
  const pw = w - left - right;
  const ph = h - top - bottom;
  const rate = number(fs) > 0 ? number(fs) : 8;
  const values = (Array.isArray(samples) ? samples : []).map((sample) => number(sample));
  const valid = values.filter((value) => value !== null && value >= 0);
  const open = `<svg class="trend-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="跌倒冲击加速度包络，单位 g" xmlns="http://www.w3.org/2000/svg">`;
  if (!valid.length) {
    return `${open}<line x1="${left}" y1="${h - bottom}" x2="${w - right}" y2="${h - bottom}" stroke="#e7eeec"/><text x="${w / 2}" y="${h / 2}" text-anchor="middle" font-family="${escape(FONT)}" font-size="13" fill="#81908d">暂无加速度包络数据</text></svg>`;
  }
  let peak = 0, peakIndex = 0;
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] !== null && values[index] > peak) { peak = values[index]; peakIndex = index; }
  }
  const yMax = Math.max(3.5, Math.ceil((peak + 0.4) * 2) / 2);
  const spanCount = Math.max(1, values.length - 1);
  const duration = spanCount / rate;
  const x = (index) => left + (index / spanCount) * pw;
  const y = (value) => top + (yMax - Math.max(0, value)) / yMax * ph;
  const parts = [open, `<g font-family="${escape(FONT)}" font-size="11" fill="#83918d">`];
  for (const tick of [0, 1, Number((yMax / 2).toFixed(1)), yMax]) {
    const py = y(tick);
    const baseline = tick === 1;
    parts.push(`<line x1="${left}" y1="${py.toFixed(1)}" x2="${w - right}" y2="${py.toFixed(1)}" stroke="${baseline ? '#cad9d2' : '#eef3f1'}" stroke-dasharray="${baseline ? '4 3' : '2 4'}"/>`);
    if (!baseline || Math.abs(yMax / 2 - 1) > 0.35) {
      parts.push(`<text x="${left - 8}" y="${(py + 3.5).toFixed(1)}" text-anchor="end">${tick}</text>`);
    }
  }
  const xTicks = 4;
  for (let index = 0; index <= xTicks; index += 1) {
    const sec = duration * index / xTicks;
    parts.push(`<text x="${(left + pw * index / xTicks).toFixed(1)}" y="${h - 7}" text-anchor="${index === 0 ? 'start' : index === xTicks ? 'end' : 'middle'}">${sec.toFixed(1)} s</text>`);
  }
  parts.push(`<text x="6" y="13" fill="#8b9894">g</text></g>`);
  let path = '';
  let started = false;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === null || value < 0) { started = false; continue; }
    path += `${started ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)} `;
    started = true;
  }
  if (path) {
    const firstValid = values.findIndex((value) => value !== null && value >= 0);
    let lastValid = values.length - 1;
    while (lastValid > firstValid && (values[lastValid] === null || values[lastValid] < 0)) lastValid -= 1;
    parts.push(`<path d="${path}L${x(lastValid).toFixed(1)},${(top + ph).toFixed(1)} L${x(firstValid).toFixed(1)},${(top + ph).toFixed(1)} Z" fill="#ba5a54" fill-opacity=".08"/>`);
    parts.push(`<path d="${path}" fill="none" stroke="#ba5a54" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`);
    const px = x(peakIndex), py = y(peak);
    const labelAnchor = px > w - 90 ? 'end' : px < left + 70 ? 'start' : 'middle';
    const labelX = labelAnchor === 'end' ? px - 7 : labelAnchor === 'start' ? px + 7 : px;
    parts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="3.5" fill="#ba5a54"/><text x="${labelX.toFixed(1)}" y="${Math.max(13, py - 7).toFixed(1)}" text-anchor="${labelAnchor}" font-family="${escape(FONT)}" font-size="11" font-weight="550" fill="#a4544d">峰值 ${peak.toFixed(2)} g</text>`);
  }
  parts.push('</svg>');
  return parts.join('');
}
