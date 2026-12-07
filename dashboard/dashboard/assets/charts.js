/**
 * Dependency-free charts for the ECG dashboard.
 * Samples are raw ADC counts. No medical voltage calibration is implied.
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

/**
 * The clock in ECG packets is device-relative seconds, not a Unix timestamp.
 * A 200 ms display buffer keeps normal 50-sample/250-Hz packets moving smoothly.
 */
export class ECGChart {
  constructor(canvas, { seconds = 5, live = true, onFrame = () => {} } = {}) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new TypeError('ECGChart requires a canvas element.');
    }
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this.seconds = seconds === 10 ? 10 : 5;
    this.live = Boolean(live);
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
    this._lastDraw = 0;
    this._lastNotice = 0;
    this._tick = this._tick.bind(this);
    this._resize = this._resize.bind(this);
    this._observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(this._resize) : null;
    this._observer?.observe(canvas);
    if (!this._observer && typeof window !== 'undefined') {
      window.addEventListener('resize', this._resize);
    }
    this._resize();
    this._schedule();
  }

  /** Append one decoded packet; unknown/invalid samples create visible gaps. */
  push({ t0, fs, samples } = {}) {
    if (this._destroyed || this._replay) return;
    const start = number(t0);
    const rate = number(fs);
    if (start === null || rate === null || rate <= 0 || rate > 100000) return;
    if (!Array.isArray(samples) && !ArrayBuffer.isView(samples)) return;
    if (!samples.length) return;

    // Keep at most twelve seconds, even when a backlog arrives in one block.
    const offset = Math.max(0, samples.length - Math.ceil(rate * 12));
    const values = Array.from(samples.slice(offset), (value) => {
      const sample = number(value);
      return sample !== null && sample >= 0 && sample <= 65535 ? sample : null;
    });
    const packetStart = start + offset / rate;
    const end = packetStart + (values.length - 1) / rate;

    // A device reboot may restart its relative clock. Never join two boots.
    if (this._latest !== null && end < this._latest - 12) this.reset();
    const last = this._segments.at(-1);
    if (last && end <= last.end && packetStart >= last.start) return;

    let skip = 0;
    if (last && packetStart <= last.end) {
      skip = Math.floor((last.end - packetStart) * rate + 1.00001);
    }
    if (skip >= values.length) return;
    const segment = {
      start: packetStart + skip / rate,
      end,
      fs: rate,
      samples: skip ? values.slice(skip) : values,
    };
    this._segments.push(segment);
    this._latest = end;
    this._receivedAt = performance.now();
    const cutoff = end - 12;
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
    this._dirty = true;
    this._schedule();
  }

  reset() {
    this._segments = [];
    this._latest = null;
    this._receivedAt = 0;
    this._frozen = this.paused ? { segments: [], end: this.seconds } : null;
    this._replay = false;
    this._dirty = true;
    this._schedule();
  }

  setSeconds(seconds) {
    this.seconds = seconds === 10 ? 10 : 5;
    this._dirty = true;
    this._schedule();
  }

  setPaused(paused) {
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
    }
    this.paused = next;
    this._dirty = true;
    this._schedule();
  }

  setAmplitude(amplitude = 1) {
    this.amplitude = clamp(number(amplitude) ?? 1, 0.25, 4);
    this._dirty = true;
    this._schedule();
  }

  /** Show a static event capture. duration is an optional visible span in seconds. */
  setReplay({ samples = [], fs = 250 } = {}, { duration } = {}) {
    this.reset();
    this._replay = true;
    this.paused = false;
    const rate = number(fs);
    if ((!Array.isArray(samples) && !ArrayBuffer.isView(samples)) || !rate || rate < 0) {
      return;
    }
    const values = Array.from(samples.slice(0, Math.ceil(rate * 12)), (value) => {
      const sample = number(value);
      return sample !== null && sample >= 0 && sample <= 65535 ? sample : null;
    });
    const span = values.length / rate;
    this.seconds = clamp(number(duration) ?? (span || 10), 0.1, 12);
    if (values.length) {
      this._segments = [{ start: 0, end: (values.length - 1) / rate, fs: rate, samples: values }];
      this._latest = this.seconds;
    }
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
    this._segments = [];
    this._frozen = null;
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
    this._dirty = true;
    this._schedule();
  }

  _schedule() {
    if (!this._destroyed && this._frame === null && typeof requestAnimationFrame === 'function') {
      this._frame = requestAnimationFrame(this._tick);
    }
  }

  _displayEnd(now) {
    if (this._latest === null) return this.seconds;
    if (this._replay || !this.live) return this._latest;
    const elapsed = clamp((now - this._receivedAt) / 1000, 0, 0.2);
    return this._latest - 0.2 + elapsed;
  }

  _tick(now) {
    this._frame = null;
    if (this._destroyed) return;
    const moving = this.live && !this.paused && !this._replay && this._latest !== null
      && now - this._receivedAt < 240;
    // 30 fps is ample for this monitor while avoiding needless high-DPI redraws.
    if ((this._dirty || moving) && now - this._lastDraw >= 30) {
      this._draw(now);
      this._lastDraw = now;
      this._dirty = false;
    }
    if (this._dirty || moving) this._schedule();
  }

  _draw(now) {
    const ctx = this.context;
    const width = this._width;
    const height = this._height;
    if (!ctx || width < 30 || height < 30) return;
    ctx.setTransform(this._ratio, 0, 0, this._ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const left = width < 420 ? 42 : 48;
    const right = 14;
    const top = 25;
    const bottom = 27;
    const plotWidth = Math.max(1, width - left - right);
    const plotHeight = Math.max(1, height - top - bottom);
    const halfRange = 1536 / this.amplitude;
    const minY = 2048 - halfRange;
    const maxY = 2048 + halfRange;
    const y = (value) => top + (maxY - value) / (maxY - minY) * plotHeight;
    const end = this.paused && this._frozen ? this._frozen.end : this._displayEnd(now);
    const start = end - this.seconds;
    const x = (time) => left + (time - start) / this.seconds * plotWidth;
    const segments = this.paused && this._frozen ? this._frozen.segments : this._segments;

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
    const fineStep = 256 / this.amplitude;
    const firstY = Math.ceil(minY / fineStep) * fineStep;
    for (let value = firstY; value <= maxY + 0.001; value += fineStep) {
      const py = y(value);
      const major = Math.abs(value / (fineStep * 4) - Math.round(value / (fineStep * 4))) < 0.01;
      ctx.strokeStyle = major ? '#e9dddc' : '#f3eaea';
      ctx.beginPath();
      ctx.moveTo(left, py);
      ctx.lineTo(left + plotWidth, py);
      ctx.stroke();
    }
    ctx.font = `11px ${FONT}`;
    ctx.fillStyle = '#879392';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const labelStep = 1024 / this.amplitude;
    for (const value of [2048 - labelStep, 2048, 2048 + labelStep]) {
      ctx.fillText(String(Math.round(value)), left - 9, y(value));
    }
    ctx.textAlign = 'left';
    ctx.font = `10px ${FONT}`;
    ctx.fillText('ADC', 3, 12);
    ctx.font = `11px ${FONT}`;
    ctx.textBaseline = 'top';
    const tickCount = width < 420 ? 3 : 5;
    for (let index = 0; index <= tickCount; index += 1) {
      const value = index * this.seconds / tickCount;
      const label = this._replay ? value : value - this.seconds;
      const rounded = Math.abs(label) < 0.001 ? 0 : Math.round(label * 10) / 10;
      ctx.textAlign = index === 0 ? 'left' : index === tickCount ? 'right' : 'center';
      ctx.fillText(`${rounded} s`, left + value / this.seconds * plotWidth, top + plotHeight + 10);
    }

    let hasVisible = false;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, plotWidth, plotHeight);
    ctx.clip();
    ctx.strokeStyle = TRACE;
    ctx.lineWidth = 1.65;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    let previousTime = null;
    let previousRate = null;
    let drawing = false;
    for (const segment of segments) {
      if (segment.end < start || segment.start > end) continue;
      const first = Math.max(0, Math.floor((start - segment.start) * segment.fs));
      const last = Math.min(segment.samples.length - 1, Math.ceil((end - segment.start) * segment.fs));
      for (let i = first; i <= last; i += 1) {
        const time = segment.start + i / segment.fs;
        const value = segment.samples[i];
        if (value === null) {
          drawing = false;
          previousTime = null;
          continue;
        }
        const gap = previousTime !== null
          && time - previousTime > 1.8 / Math.min(previousRate || segment.fs, segment.fs);
        if (!drawing || gap) ctx.moveTo(x(time), y(value));
        else ctx.lineTo(x(time), y(value));
        drawing = true;
        previousTime = time;
        previousRate = segment.fs;
        hasVisible = true;
      }
    }
    ctx.stroke();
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
