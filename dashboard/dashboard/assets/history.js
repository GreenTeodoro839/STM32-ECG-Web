import { trendChart } from './charts.js';
import { icon } from './icons.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RAW_PAGE_SIZE = 60;
const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
const number = (value) => (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') && Number.isFinite(Number(value)) ? Number(value) : null;
const positive = (value) => { const result = number(value); return result !== null && result > 0 ? result : null; };
const sqi = (value) => { const result = number(value); return result !== null && result >= 0 && result <= 100 ? result : null; };
const display = (value, digits = 0) => value === null || value === undefined ? '—' : Number(value.toFixed(digits)).toLocaleString('zh-CN');
const clock = (time, seconds = false) => new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hour12: false });
const date = (time) => new Date(time).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
const sameDate = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const spanLabel = (from, to, seconds = false) => `${date(from)} ${clock(from, seconds)} – ${sameDate(from, to) ? '' : `${date(to)} `}${clock(to, seconds)}`;
const durationLabel = (milliseconds) => milliseconds >= HOUR && milliseconds % HOUR === 0 ? `${milliseconds / HOUR} 小时` : `${Number((milliseconds / MINUTE).toFixed(1))} 分钟`;
const postureNames = { supine: '仰卧', prone: '俯卧', left: '左侧卧', right: '右侧卧', upright: '直立', sitting: '坐姿', standing: '站立', walking: '行走', fallen: '跌倒', unknown: '未知' };

function resolvedRange(range, rows = [], hours = 1) {
  const from = number(range?.from), to = number(range?.to);
  if (from !== null && to !== null && to > from) return { from, to };
  let first = Infinity, last = -Infinity;
  for (const row of rows) {
    const time = number(row?.t_ms);
    if (time !== null) { first = Math.min(first, time); last = Math.max(last, time); }
  }
  const end = Number.isFinite(last) ? last + 1000 : Date.now();
  return { from: Number.isFinite(first) ? Math.min(first, end - 1000) : end - hours * HOUR, to: end };
}

function statistics(rows) {
  let hrSum = 0, validHrCount = 0, minHr = Infinity, maxHr = -Infinity, sqiSum = 0, validSqiCount = 0;
  const sources = { live: 0, backfill: 0, unknown: 0 };
  for (const row of rows) {
    const heartRate = positive(row.hr), quality = sqi(row.sqi);
    if (heartRate !== null) {
      hrSum += heartRate; validHrCount += 1;
      minHr = Math.min(minHr, heartRate); maxHr = Math.max(maxHr, heartRate);
    }
    if (quality !== null) { sqiSum += quality; validSqiCount += 1; }
    sources[row.source === 'live' || row.source === 'backfill' ? row.source : 'unknown'] += 1;
  }
  return { count: rows.length, validHrCount, meanHr: validHrCount ? hrSum / validHrCount : null, minHr: validHrCount ? minHr : null, maxHr: validHrCount ? maxHr : null, validSqiCount, meanSqi: validSqiCount ? sqiSum / validSqiCount : null, sources };
}

/** Keep original records intact; buckets are half-open except the final query endpoint. */
export function summarizeHistory(rows = [], range, { hours = 1 } = {}) {
  const input = Array.isArray(rows) ? rows : [];
  const selectedRange = resolvedRange(range, input, hours);
  const duration = selectedRange.to - selectedRange.from;
  const sizes = [MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR];
  const bucketMs = sizes.find((size) => size * 12 >= duration - 1000) || Math.ceil(duration / 12 / HOUR) * HOUR;
  const records = input.filter((row) => {
    const time = number(row?.t_ms);
    return time !== null && time >= selectedRange.from && time <= selectedRange.to;
  }).slice().sort((a, b) => Number(a.t_ms) - Number(b.t_ms));
  // A sub-second clock difference must not create an almost empty thirteenth segment.
  const count = Math.max(1, Math.ceil((duration - 1000) / bucketMs));
  const buckets = Array.from({ length: count }, (_, index) => ({
    index, from: selectedRange.from + index * bucketMs, to: index === count - 1 ? selectedRange.to : selectedRange.from + (index + 1) * bucketMs, includeEnd: index === count - 1, rows: []
  }));
  for (const row of records) {
    const index = Math.min(count - 1, Math.floor((Number(row.t_ms) - selectedRange.from) / bucketMs));
    buckets[index].rows.push(row);
  }
  for (const bucket of buckets) Object.assign(bucket, statistics(bucket.rows));
  return { range: selectedRange, rows: records, bucketMs, buckets, ...statistics(records) };
}

/** Clock-aligned minute windows allow direct jumps and preserve duplicate samples. */
export function historyMinutes(bucket) {
  if (!bucket || !(bucket.to > bucket.from)) return [];
  const start = Math.floor(bucket.from / MINUTE) * MINUTE;
  const count = Math.max(1, Math.ceil((bucket.to - start) / MINUTE));
  const windows = Array.from({ length: count }, (_, index) => ({
    index, from: Math.max(bucket.from, start + index * MINUTE), to: Math.min(bucket.to, start + (index + 1) * MINUTE), rows: []
  }));
  for (const row of bucket.rows || []) {
    const time = number(row?.t_ms);
    if (time === null || time < bucket.from || time > bucket.to || time === bucket.to && !bucket.includeEnd) continue;
    const index = Math.min(count - 1, Math.floor((time - start) / MINUTE));
    windows[index].rows.push(row);
  }
  return windows;
}

/** Missing measurements and upload gaps remain blank instead of becoming a continuous line. */
export function historyTrendRows(rows, range) {
  const prepared = [{ t_ms: range.from, hr: null }];
  let previous = null;
  for (const row of rows) {
    const time = number(row?.t_ms);
    if (time === null || time < range.from || time > range.to) continue;
    if (previous !== null && time - previous > 1500) prepared.push({ t_ms: previous + (time - previous) / 2, hr: null });
    prepared.push({ t_ms: time, hr: positive(row.hr) });
    previous = time;
  }
  prepared.push({ t_ms: range.to, hr: null });
  return prepared;
}

function sourceSummary(sources) {
  return [['live', '实时采集'], ['backfill', '离线补传'], ['unknown', '其他 / 未标注']].filter(([key]) => sources[key]).map(([key, label]) => `${label} ${sources[key].toLocaleString('zh-CN')} 条`).join(' · ');
}

function empty(title, detail) {
  return `<div class="hist-empty">${icon('history', 25)}<strong>${escapeHTML(title)}</strong><p>${escapeHTML(detail)}</p></div>`;
}

function summaryRows(summary) {
  return [...summary.buckets].reverse().map((bucket) => `<tr>
    <td class="hist-time-cell"><span class="hist-time" title="${escapeHTML(spanLabel(bucket.from, bucket.to, true))}">${clock(bucket.from)}<span class="hist-time-dash"> – </span>${clock(bucket.to)}</span><small>${sameDate(bucket.from, bucket.to) ? date(bucket.from) : `${date(bucket.from)} – ${date(bucket.to)}`}</small></td>
    <td class="hist-number">${display(bucket.meanHr)}<span class="hist-mobile-unit"> bpm</span></td>
    <td class="hist-optional">${bucket.validHrCount ? `${display(bucket.minHr)}–${display(bucket.maxHr)}` : '—'}</td>
    <td class="hist-optional">${display(bucket.meanSqi)}${bucket.meanSqi === null ? '' : '<span class="hist-unit"> / 100</span>'}</td>
    <td><span>${bucket.count.toLocaleString('zh-CN')}</span><span class="hist-mobile-unit"> 条</span></td>
    <td class="hist-open-cell"><button type="button" class="hist-open" data-action="hist-detail" data-index="${bucket.index}" aria-label="查看 ${escapeHTML(spanLabel(bucket.from, bucket.to))} 的记录" ${bucket.count ? '' : 'disabled'}><span>查看片段</span>${icon('chevronRight', 16)}</button></td>
  </tr>`).join('');
}

export function renderHistory({ rows = [], range, hours = 1, customRange = false, loading = false, error = '', demo = false, allowExport = true } = {}) {
  const summary = summarizeHistory(rows, range, { hours });
  return `<div class="hist-view" aria-busy="${loading}">
    <div class="hist-toolbar">
      <div class="hist-range-controls"><div class="segmented" aria-label="历史时间范围">${[1, 6, 24].map((value) => `<button type="button" data-action="hist-range" data-hours="${value}" class="${!customRange && hours === value ? 'selected' : ''}" aria-pressed="${!customRange && hours === value}">近 ${value} 小时</button>`).join('')}</div><button type="button" class="btn ${customRange ? 'hist-custom-selected' : ''}" data-action="hist-custom-range">${icon('calendar', 16)}自定义时间</button></div>
      <div class="hist-toolbar-actions"><button type="button" class="icon-button" data-action="hist-refresh" aria-label="刷新历史数据" ${loading ? 'disabled' : ''}>${icon('refresh', 17)}</button>${allowExport ? `<button type="button" class="btn" data-action="hist-export" ${loading || !summary.count ? 'disabled' : ''}>${icon('download', 16)}导出原始 CSV</button>` : ''}</div>
    </div>
    ${error ? `<div class="hist-error" role="alert">${icon('info', 18)}<span>${escapeHTML(error)}</span></div>` : ''}
    <section class="panel hist-trend-panel">
      ${loading ? '<div class="loading-bar"></div>' : ''}
      <div class="hist-panel-heading"><div><h2>心率趋势</h2><p>${escapeHTML(spanLabel(summary.range.from, summary.range.to))}${demo ? ' · 模拟记录' : ''}</p></div><span class="hist-legend"><i></i>心率 · bpm</span></div>
      <div class="hist-stats"><div><span>平均心率</span><strong>${display(summary.meanHr)}<small>bpm</small></strong></div><div><span>心率范围</span><strong class="hist-range-value">${summary.validHrCount ? `${display(summary.minHr)}–${display(summary.maxHr)}` : '—'}<small>bpm</small></strong></div><div><span>采样记录</span><strong>${summary.count.toLocaleString('zh-CN')}<small>条</small></strong></div></div>
      ${summary.count ? '<div class="hist-chart" data-hist-main-chart></div>' : empty(loading ? '正在查询记录' : '这段时间没有记录', loading ? '正在读取所选时间范围。' : '切换时间范围，或等待设备上传采样记录。')}
      ${summary.count ? `<div class="hist-chart-note"><span>${sourceSummary(summary.sources)}</span><span>缺失时段留空 · 无有效心率时不参与统计</span></div>` : ''}
    </section>
    <section class="panel hist-summary-panel">
      <div class="hist-panel-heading"><div><h2>时段摘要</h2><p>每 ${durationLabel(summary.bucketMs)}一段 · 点开片段可直接定位到任意分钟</p></div><span class="hist-segment-count">${summary.buckets.length} 个时段</span></div>
      ${summary.count ? `<div class="hist-summary-scroll"><table class="hist-summary-table"><thead><tr><th>时间段</th><th>平均心率</th><th class="hist-optional">心率范围</th><th class="hist-optional">平均 SQI</th><th>记录数</th><th><span class="hist-sr-only">操作</span></th></tr></thead><tbody>${summaryRows(summary)}</tbody></table></div><div class="hist-summary-foot">已将 ${summary.count.toLocaleString('zh-CN')} 条原始记录整理为 ${summary.buckets.length} 个时段，按时间倒序。${allowExport ? '导出保留全部原始记录。' : ''}</div>` : empty('暂无时段摘要', '有记录后，按时间段汇总平均值与范围。')}
    </section>
    ${rows.length >= 100000 ? '<p class="hist-limit-note">已达到单次查询 100,000 条的上限。请缩小时间范围，以获得该时段的完整记录。</p>' : ''}
  </div>`;
}

function bindTrend(element, records, range, selectedMinute = () => null) {
  if (!element) return { draw() {}, destroy() {} };
  const prepared = historyTrendRows(records, range);
  let frame = 0, disposed = false;
  const draw = () => {
    if (disposed || !element.isConnected) return;
    const width = Math.max(280, Math.round(element.clientWidth));
    const height = Math.max(150, Math.round(element.clientHeight));
    let svg = trendChart(prepared, { width, height });
    const selected = selectedMinute();
    if (selected) {
      const plotWidth = width - 59;
      const left = 43 + (selected.from - range.from) / (range.to - range.from) * plotWidth;
      const selectedWidth = Math.max(1, (selected.to - selected.from) / (range.to - range.from) * plotWidth);
      svg = svg.replace('</svg>', `<rect x="${left.toFixed(2)}" y="23" width="${selectedWidth.toFixed(2)}" height="${height - 56}" fill="#23796d" fill-opacity=".07" stroke="#23796d" stroke-opacity=".2" stroke-width="1" pointer-events="none"/></svg>`);
    }
    element.innerHTML = svg;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(); }); };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
  observer?.observe(element);
  if (!observer) window.addEventListener('resize', schedule);
  draw();
  return { draw, destroy() { disposed = true; observer?.disconnect(); window.removeEventListener('resize', schedule); if (frame) cancelAnimationFrame(frame); } };
}

function rawValue(value, predicate = positive) {
  const valid = predicate(value);
  return valid === null ? `<span class="hist-missing" title="原始值：${escapeHTML(value === null || value === undefined ? '缺失' : value)}">—</span>` : display(valid, 1);
}

function rawRows(rows) {
  return rows.map((row) => `<tr><td>${clock(Number(row.t_ms), true)}</td><td class="hist-number">${rawValue(row.hr)}</td><td>${rawValue(row.rr_ms)}</td><td>${rawValue(row.sqi, sqi)}</td><td><span class="hist-source ${row.source === 'backfill' ? 'hist-source-backfill' : ''}">${escapeHTML(row.source === 'live' ? '实时采集' : row.source === 'backfill' ? '离线补传' : row.source || '未标注')}</span></td><td>${escapeHTML(postureNames[row.posture] || row.posture || '未知')}</td></tr>`).join('');
}

function minuteContents(minute, page = 0) {
  const count = minute.rows.length;
  const maxPage = Math.max(0, Math.ceil(count / RAW_PAGE_SIZE) - 1);
  const current = Math.min(maxPage, Math.max(0, page));
  const start = current * RAW_PAGE_SIZE;
  return `<div class="hist-minute-caption"><span>${escapeHTML(spanLabel(minute.from, minute.to, true))}</span><strong>${count.toLocaleString('zh-CN')} 条原始记录</strong></div>
    ${count ? `<div class="hist-raw-scroll" tabindex="0" role="region" aria-label="本分钟原始记录，可滚动查看"><table class="hist-raw-table"><thead><tr><th>采集时间</th><th>心率 <small>bpm</small></th><th>R-R <small>ms</small></th><th>SQI</th><th>数据来源</th><th>体位</th></tr></thead><tbody>${rawRows(minute.rows.slice(start, start + RAW_PAGE_SIZE))}</tbody></table></div>` : empty('这一分钟没有记录', '可切换到有采样记录的分钟。')}
    ${count > RAW_PAGE_SIZE ? `<div class="hist-local-pages"><span>本分钟第 ${start + 1}–${Math.min(count, start + RAW_PAGE_SIZE)} 条，共 ${count.toLocaleString('zh-CN')} 条</span><div><button type="button" class="icon-button" data-action="hist-raw-page" data-page="${current - 1}" aria-label="本分钟上一组记录" ${current === 0 ? 'disabled' : ''}>${icon('chevronLeft', 17)}</button><button type="button" class="icon-button" data-action="hist-raw-page" data-page="${current + 1}" aria-label="本分钟下一组记录" ${current === maxPage ? 'disabled' : ''}>${icon('chevronRight', 17)}</button></div></div>` : ''}
    <p class="hist-raw-note">心率为 0 或缺失时显示为 —，不计入统计；原始 CSV 保留后端值。</p>`;
}

function detailMarkup(bucket, minutes, selected) {
  return `<div class="hist-detail" data-hist-detail>
    <p class="hist-detail-range">${escapeHTML(spanLabel(bucket.from, bucket.to, true))}</p>
    <div class="hist-detail-stats"><span>平均心率 <b>${display(bucket.meanHr)}</b> bpm</span><span>心率范围 <b>${bucket.validHrCount ? `${display(bucket.minHr)}–${display(bucket.maxHr)}` : '—'}</b> bpm</span><span>有效心率 <b>${bucket.validHrCount.toLocaleString('zh-CN')}</b> / ${bucket.count.toLocaleString('zh-CN')} 条</span></div>
    <div class="hist-chart hist-detail-chart" data-hist-detail-chart></div>
    <p class="hist-selection-note">浅色区域对应下方明细的分钟。</p>
    <section class="hist-minute-section" aria-labelledby="hist-minute-heading">
      <div class="hist-minute-heading"><h3 id="hist-minute-heading">分钟明细</h3><span>直接选时间，无需逐页翻找</span></div>
      <div class="hist-minute-controls"><button type="button" class="btn" data-action="hist-minute-prev" aria-label="上一分钟" ${selected === 0 ? 'disabled' : ''}>${icon('chevronLeft', 16)}<span>上一分钟</span></button><label class="hist-minute-picker"><span class="hist-sr-only">选择明细分钟</span><select data-action="hist-minute-select" aria-label="选择明细分钟">${minutes.map((minute, index) => `<option value="${index}" ${selected === index ? 'selected' : ''}>${clock(minute.from)}${sameDate(bucket.from, bucket.to) ? '' : `（${date(minute.from)}）`} · ${minute.rows.length} 条${minute.rows.length ? '' : ' · 无记录'}</option>`).join('')}</select></label><button type="button" class="btn" data-action="hist-minute-next" aria-label="下一分钟" ${selected === minutes.length - 1 ? 'disabled' : ''}><span>下一分钟</span>${icon('chevronRight', 16)}</button></div>
      <div data-hist-minute-content aria-live="polite">${minuteContents(minutes[selected])}</div>
    </section>
    <p class="hist-detail-sources">${escapeHTML(sourceSummary(bucket.sources))} · 共 ${minutes.length} 个可选分钟</p>
  </div>`;
}

function localInput(time) {
  const value = new Date(time);
  return new Date(time - value.getTimezoneOffset() * MINUTE).toISOString().slice(0, 16);
}

/** Bind only module-owned controls. The caller should run cleanup before replacing its page. */
export function mountHistory(container, { rows = [], range, hours = 1, onRangeChange, onExport, onRefresh, showModal, onModalCleanup } = {}) {
  const root = container.querySelector('.hist-view');
  if (!root) return () => {};
  const summary = summarizeHistory(rows, range, { hours });
  const mainChart = bindTrend(root.querySelector('[data-hist-main-chart]'), summary.rows, summary.range);
  let cleanupModal = null;
  const ownModalCleanup = (cleanup) => {
    cleanupModal?.();
    let done = false;
    cleanupModal = () => { if (!done) { done = true; cleanup(); } };
    onModalCleanup?.(cleanupModal);
  };

  const openDetail = (index) => {
    const bucket = summary.buckets[index];
    if (!bucket?.rows.length || !showModal) return;
    const minutes = historyMinutes(bucket);
    let selected = Math.max(0, minutes.findIndex((minute) => minute.rows.length));
    let page = 0;
    showModal('时段记录', detailMarkup(bucket, minutes, selected), 'wide', () => {
      const modal = container.ownerDocument.querySelector('#modal-root [data-hist-detail]');
      if (!modal) return;
      const chart = bindTrend(modal.querySelector('[data-hist-detail-chart]'), bucket.rows, bucket, () => minutes[selected]);
      const update = (redraw = true) => {
        modal.querySelector('[data-hist-minute-content]').innerHTML = minuteContents(minutes[selected], page);
        modal.querySelector('[data-action="hist-minute-select"]').value = String(selected);
        modal.querySelector('[data-action="hist-minute-prev"]').disabled = selected === 0;
        modal.querySelector('[data-action="hist-minute-next"]').disabled = selected === minutes.length - 1;
        if (redraw) chart.draw();
      };
      const click = (event) => {
        const button = event.target.closest('button[data-action]');
        if (!button || !modal.contains(button) || button.disabled) return;
        if (button.dataset.action === 'hist-minute-prev' || button.dataset.action === 'hist-minute-next') {
          selected = Math.min(minutes.length - 1, Math.max(0, selected + (button.dataset.action === 'hist-minute-prev' ? -1 : 1)));
          page = 0; update();
        } else if (button.dataset.action === 'hist-raw-page') {
          page = Math.max(0, Number(button.dataset.page) || 0); update(false);
        }
      };
      const change = (event) => {
        if (event.target.dataset.action !== 'hist-minute-select') return;
        selected = Math.min(minutes.length - 1, Math.max(0, Number(event.target.value) || 0));
        page = 0; update();
      };
      modal.addEventListener('click', click);
      modal.addEventListener('change', change);
      ownModalCleanup(() => { chart.destroy(); modal.removeEventListener('click', click); modal.removeEventListener('change', change); });
    });
  };

  const openCustomRange = () => {
    if (!showModal) return;
    showModal('选择历史时间', `<form class="form hist-range-form" data-hist-range-form><p class="hist-form-intro">选择要回看的时段，最长 24 小时。</p><div class="form-grid"><label class="field">开始时间<input name="from" type="datetime-local" value="${localInput(summary.range.from)}" required></label><label class="field">结束时间<input name="to" type="datetime-local" value="${localInput(summary.range.to)}" required></label></div><div class="form-error" role="alert" data-hist-range-error></div><div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary">查看记录</button></div></form>`, '', () => {
      const form = container.ownerDocument.querySelector('[data-hist-range-form]');
      if (!form) return;
      const submit = (event) => {
        event.preventDefault();
        const data = new FormData(form);
        const from = new Date(data.get('from')).getTime(), to = new Date(data.get('to')).getTime();
        const error = form.querySelector('[data-hist-range-error]');
        if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) { error.textContent = '结束时间应晚于开始时间。'; return; }
        if (to - from > 24 * HOUR) { error.textContent = '单次最多查询 24 小时，请缩小时间范围。'; return; }
        error.textContent = '';
        form.querySelector('[data-action="close-modal"]')?.click();
        onRangeChange?.({ from, to }, (to - from) / HOUR);
      };
      form.addEventListener('submit', submit);
      ownModalCleanup(() => form.removeEventListener('submit', submit));
    });
  };

  const click = (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button || !root.contains(button) || button.disabled) return;
    switch (button.dataset.action) {
      case 'hist-range': onRangeChange?.(null, Number(button.dataset.hours)); break;
      case 'hist-custom-range': openCustomRange(); break;
      case 'hist-refresh': onRefresh?.(); break;
      case 'hist-export': onExport?.(button); break;
      case 'hist-detail': openDetail(Number(button.dataset.index)); break;
      default: break;
    }
  };
  root.addEventListener('click', click);
  return () => { root.removeEventListener('click', click); mainChart.destroy(); cleanupModal?.(); cleanupModal = null; };
}
