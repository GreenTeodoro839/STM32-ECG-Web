import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeHistory, historyMinutes, historyTrendRows, renderHistory } from '../dashboard/assets/history.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BASE = Date.UTC(2026, 11, 7, 3, 0, 0);
const record = (offset, values = {}) => ({ t_ms: BASE + offset, hr: 72, rr_ms: 833, sqi: 96, source: 'live', ...values });

test('the 1, 6 and 24 hour views contain twelve readable summaries', () => {
  for (const [hours, minutes] of [[1, 5], [6, 30], [24, 120]]) {
    const result = summarizeHistory([], { from: BASE, to: BASE + hours * HOUR });
    assert.equal(result.buckets.length, 12);
    assert.equal(result.bucketMs, minutes * MINUTE);
  }
});

test('each raw record belongs to exactly one summary, including boundary timestamps', () => {
  const rows = [record(0), record(5 * MINUTE - 1), record(5 * MINUTE), record(HOUR), record(-1), record(HOUR + 1), { t_ms: null, hr: 90 }];
  const result = summarizeHistory(rows, { from: BASE, to: BASE + HOUR });
  assert.equal(result.count, 4);
  assert.equal(result.buckets[0].count, 2);
  assert.equal(result.buckets[1].count, 1);
  assert.equal(result.buckets.at(-1).count, 1);
  assert.equal(result.buckets.reduce((sum, bucket) => sum + bucket.count, 0), result.count);
  assert.equal(result.rows.at(-1), rows[3]);
});

test('millisecond range drift does not add a tiny thirteenth summary or lose its last sample', () => {
  const range = { from: BASE, to: BASE + HOUR + 1 };
  const row = record(HOUR + 1);
  const result = summarizeHistory([row], range);
  assert.equal(result.bucketMs, 5 * MINUTE);
  assert.equal(result.buckets.length, 12);
  assert.equal(result.buckets.at(-1).to, range.to);
  assert.equal(historyMinutes(result.buckets.at(-1)).flatMap((minute) => minute.rows).at(-1), row);
});

test('zero, missing and invalid heart rates do not lower the mean or create a minimum', () => {
  const rows = [record(0, { hr: 0, sqi: 0 }), record(1000, { hr: null, sqi: null }), record(2000, { hr: '', sqi: '' }), record(3000, { hr: 'bad' }), record(4000, { hr: -1 }), record(5000, { hr: false }), record(6000, { hr: '80', sqi: '100' }), record(7000, { hr: 100, sqi: 140 })];
  const result = summarizeHistory(rows, { from: BASE, to: BASE + HOUR });
  assert.equal(result.count, 8);
  assert.equal(result.validHrCount, 2);
  assert.equal(result.meanHr, 90);
  assert.equal(result.minHr, 80);
  assert.equal(result.maxHr, 100);
  assert.equal(result.validSqiCount, 5);
  assert.equal(result.meanSqi, (0 + 96 * 3 + 100) / 5);
});

test('empty windows stay empty and mixed sources are counted independently', () => {
  const rows = [record(0), record(1000, { source: 'backfill' }), record(2000, { source: null }), record(3000, { source: 'gateway' }), record(30 * MINUTE, { hr: 0, source: 'backfill' })];
  const result = summarizeHistory(rows, { from: BASE, to: BASE + HOUR });
  assert.deepEqual(result.sources, { live: 1, backfill: 2, unknown: 2 });
  assert.equal(result.buckets[1].meanHr, null);
  assert.equal(result.buckets[1].count, 0);
  assert.equal(result.buckets[6].count, 1);
  assert.equal(result.buckets[6].validHrCount, 0);
  assert.equal(result.buckets[6].minHr, null);
});

test('sorting and aggregation leave original records and their order untouched', () => {
  const rows = [record(2000), record(0, { hr: 91 }), record(1000)];
  for (const row of rows) Object.freeze(row);
  Object.freeze(rows);
  const result = summarizeHistory(rows, { from: BASE, to: BASE + HOUR });
  assert.equal(rows[0].t_ms, BASE + 2000);
  assert.equal(result.rows[0], rows[1]);
  assert.deepEqual(result.rows.map((row) => row.t_ms), [BASE, BASE + 1000, BASE + 2000]);
});

test('clock-aligned minute selection keeps partial minutes and every duplicate row', () => {
  const from = BASE + 33_000, to = from + 5 * MINUTE;
  const rows = [record(33_000), record(59_000), record(60_000), record(60_000, { source: 'backfill' }), record(5 * MINUTE + 32_000), record(5 * MINUTE + 33_000)];
  const result = summarizeHistory(rows, { from, to });
  const bucket = { from, to, rows: result.rows, includeEnd: true };
  const minutes = historyMinutes(bucket);
  assert.equal(minutes.length, 6);
  assert.equal(minutes[0].from, from);
  assert.equal(minutes[0].to, BASE + MINUTE);
  assert.equal(minutes[1].rows.length, 2);
  assert.equal(minutes.at(-1).to, to);
  assert.equal(minutes.at(-1).rows.length, 2);
  assert.equal(minutes.flatMap((minute) => minute.rows).length, rows.length);
});

test('minute drilldown follows the same final-endpoint rule as summary buckets', () => {
  const rows = [record(0), record(MINUTE), record(2 * MINUTE)];
  const inclusive = historyMinutes({ from: BASE, to: BASE + 2 * MINUTE, includeEnd: true, rows });
  const exclusive = historyMinutes({ from: BASE, to: BASE + 2 * MINUTE, includeEnd: false, rows });
  assert.deepEqual(inclusive.map((minute) => minute.rows.length), [1, 2]);
  assert.deepEqual(exclusive.map((minute) => minute.rows.length), [1, 1]);
});

test('trend preserves time range and blanks both missing measurements and upload gaps', () => {
  const rows = [record(1000), record(2000, { hr: 0 }), record(3000, { hr: null }), record(20_000, { hr: 88 })];
  const range = { from: BASE, to: BASE + MINUTE };
  const trend = historyTrendRows(rows, range);
  assert.equal(trend[0].t_ms, range.from);
  assert.equal(trend.at(-1).t_ms, range.to);
  assert.equal(trend.find((row) => row.t_ms === BASE + 2000).hr, null);
  assert.equal(trend.find((row) => row.t_ms === BASE + 3000).hr, null);
  assert.equal(trend.find((row) => row.t_ms === BASE + 11_500).hr, null);
  assert.equal(trend.filter((row) => row.hr !== null).length, 2);
});

test('one missing second is represented by a break in the trend', () => {
  const trend = historyTrendRows([record(0), record(2000)], { from: BASE, to: BASE + MINUTE });
  assert.deepEqual(trend.find((row) => row.t_ms === BASE + 1000), { t_ms: BASE + 1000, hr: null });
});

test('a full day has only twelve summary actions and raw data is retained for export', () => {
  const rows = Array.from({ length: 86_400 }, (_, index) => record(index * 1000));
  const result = summarizeHistory(rows, { from: BASE, to: BASE + 24 * HOUR });
  assert.equal(result.count, 86_400);
  assert.equal(result.buckets.length, 12);
  assert.equal(result.buckets[0].count, 7200);
  const html = renderHistory({ rows, range: result.range, hours: 24 });
  assert.equal((html.match(/data-action="hist-detail"/g) || []).length, 12);
  assert.doesNotMatch(html, /data-action="page"|10800|第 1–8/);
  assert.match(html, /导出原始 CSV/);
});

test('rendered errors are escaped and no-data output avoids misleading zero heart rates', () => {
  const html = renderHistory({ rows: [record(0, { hr: 0 })], range: { from: BASE, to: BASE + HOUR }, error: '<img src=x onerror=alert(1)>' });
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /平均心率<\/span><strong>—/);
  const empty = renderHistory({ rows: [], range: { from: BASE, to: BASE + HOUR } });
  assert.match(empty, /这段时间没有记录/);
  assert.doesNotMatch(empty, /data-action="hist-detail"/);
});
