<script setup>
/* 配置影子表单：Desired（可编辑）vs Reported（只读）对比 + 同步状态 + 床位信息编辑 */
import Icon from '../ui/Icon.vue'
import { CONFIG_FIELDS } from '../../composables/useControl'
import { NET_POLICY, FALL_SENS, SYNC_LABEL, SYNC_TONE, fmtNum } from '../../core/format'

const props = defineProps({ ctl: { type: Object, required: true } })
const c = props.ctl

const syncIcon = { synced: 'shield-check', pending: 'refresh', offline: 'cloud-off' }

function set(key, v) {
  if (!c.authed.value) return
  c.form[key] = v
  c.touched[key] = true
}

function num(v) {
  if (v === '' || v == null) return undefined
  const x = Number(v)
  return Number.isFinite(x) ? x : undefined
}

function fmtVal(v, f) {
  if (v == null) return '--'
  if (f.key === 'net_policy') return NET_POLICY[v]?.label ?? v
  if (f.key === 'fall_sens') return FALL_SENS[v] ?? v
  if (f.type === 'bool') return v ? '开启' : '关闭'
  if (f.type === 'number') return `${fmtNum(v, Number.isInteger(Number(v)) ? 0 : 1)} ${f.unit ?? ''}`
  return `${v} ${f.unit ?? ''}`
}
</script>

<template>
  <div class="cfg">
    <!-- 同步状态 -->
    <div v-if="c.shadow.value" class="sync" :class="c.shadow.value.sync_state">
      <span class="sync-ico"><Icon :name="syncIcon[c.shadow.value.sync_state] ?? 'info'" :size="18" :class="{ spin: c.shadow.value.sync_state === 'pending' }" /></span>
      <div class="grow">
        <b>{{ SYNC_LABEL[c.shadow.value.sync_state] ?? c.shadow.value.sync_state }}</b>
        <div class="sub tnum">
          期望 cfg_ver <b>v{{ c.shadow.value.desired?.cfg_ver ?? '--' }}</b>
          <Icon name="chevron-right" :size="13" />
          设备上报 cfg_ver <b>v{{ c.shadow.value.reported?.cfg_ver ?? '--' }}</b>
        </div>
      </div>
      <span class="tag" :class="`tag--${SYNC_TONE[c.shadow.value.sync_state] ?? 'muted'}`">
        {{ c.pendingKeys.value.length ? `${c.pendingKeys.value.length} 项待同步` : '已落盘一致' }}
      </span>
    </div>
    <div v-else class="sync"><span class="muted">配置影子加载中…</span></div>

    <!-- 参数对比表（固定列宽：参数 / 期望值 / 设备上报 / 状态） -->
    <div class="tbl-wrap">
      <table class="cfg-tbl">
        <colgroup>
          <col class="c-lbl" />
          <col class="c-edit" />
          <col class="c-rep" />
          <col class="c-st" />
        </colgroup>
        <thead>
          <tr>
            <th>参数</th>
            <th>期望值 Desired</th>
            <th>设备上报 Reported</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr v-for="f in CONFIG_FIELDS" :key="f.key" :class="{ pend: c.pendingKeys.value.includes(f.key) }">
            <td>
              <div class="lbl">{{ f.label }}</div>
              <div v-if="f.hint" class="hint">{{ f.hint }}</div>
            </td>
            <td class="edit">
              <input
                v-if="f.type === 'number'"
                type="number"
                class="input sm tnum"
                :value="c.form[f.key]"
                :min="f.min"
                :max="f.max"
                :step="f.step"
                :disabled="!c.authed.value || !!c.busy.value"
                :aria-label="f.label"
                @input="set(f.key, num($event.target.value))"
              />
              <button
                v-else-if="f.type === 'bool'"
                type="button"
                class="switch"
                :class="{ 'is-on': !!c.form[f.key] }"
                role="switch"
                :aria-checked="!!c.form[f.key]"
                :aria-label="f.label"
                :disabled="!c.authed.value || !!c.busy.value"
                @click="set(f.key, !c.form[f.key])"
              />
              <div v-else class="seg seg-sm" role="group" :aria-label="f.label">
                <button
                  v-for="o in f.options"
                  :key="o.v"
                  type="button"
                  :class="{ 'is-on': c.form[f.key] === o.v }"
                  :disabled="!c.authed.value || !!c.busy.value"
                  @click="set(f.key, o.v)"
                >
                  {{ o.l }}<i v-if="f.unit && f.key === 'fs'">{{ f.unit }}</i>
                </button>
              </div>
            </td>
            <td class="rep tnum">{{ fmtVal(c.shadow.value?.reported?.[f.key], f) }}</td>
            <td class="st"><span v-if="c.pendingKeys.value.includes(f.key)" class="tag tag--warn">待同步</span></td>
          </tr>
        </tbody>
      </table>
    </div>

    <p v-for="(msg, k) in c.validation.value" :key="k" class="err">
      <Icon name="alert" :size="14" /> {{ msg }}
    </p>

    <div class="actions">
      <span class="dim tnum">{{ c.changed.value.length ? `${c.changed.value.length} 项修改未下发` : '与期望配置一致' }}</span>
      <span class="grow" />
      <button type="button" class="btn" :disabled="!c.changed.value.length" @click="c.reset()">放弃修改</button>
      <button type="button" class="btn btn--primary" :disabled="!c.changed.value.length || c.invalid.value || !!c.busy.value" @click="c.submit()">
        <Icon v-if="c.busy.value === 'config'" name="refresh" :size="15" class="spin" />
        <Icon v-else name="zap" :size="15" />
        {{ c.shadow.value?.sync_state === 'offline' ? '保存期望配置' : '下发配置' }}
      </button>
    </div>

    <!-- 床位信息 -->
    <h4 class="sec">床位信息</h4>
    <div class="col gap-12">
      <div class="field">
        <label>床位名称</label>
        <input v-model="c.bed.bed_name" class="input" type="text" maxlength="24" :disabled="!c.authed.value" @input="c.bed.touched = true" />
      </div>
      <div class="field">
        <label>患者备注</label>
        <input v-model="c.bed.patient_note" class="input" type="text" maxlength="60" :disabled="!c.authed.value" placeholder="如：术后观察 / 无药物过敏" @input="c.bed.touched = true" />
      </div>
      <div class="row">
        <span class="dim">PATCH /api/devices/{{ c.snap.value?.device_id ?? '' }}</span>
        <span class="grow" />
        <button type="button" class="btn" :disabled="!c.authed.value || !c.bed.touched || !!c.busy.value" @click="c.saveBed()">保存床位信息</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cfg {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.sync {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  background: var(--bg-2);
  border: 1px solid var(--line-1);
}

.sync.synced {
  border-color: var(--ecg-a28);
  background: var(--ecg-a08);
}

.sync.pending {
  border-color: var(--amber-a30);
  background: var(--amber-a08);
}

.sync.offline {
  border-color: var(--line-2);
}

.sync-ico {
  color: var(--ink-3);
  display: inline-flex;
}

.sync.synced .sync-ico {
  color: var(--ecg);
}

.sync.pending .sync-ico {
  color: var(--amber);
}

.sync b {
  display: block;
  font-size: 13.5px;
}

.sub {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--ink-3);
}

.sub b {
  display: inline;
  font-size: 12px;
  color: var(--ink-1);
}

.tbl-wrap {
  border: 1px solid var(--line-1);
  border-radius: var(--r-md);
  overflow: hidden;
}

.cfg-tbl {
  width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
  font-size: 12.5px;
}

/* 列宽：参数 34% / 期望值 36% / 设备上报 20% / 状态 10% */
.c-edit {
  width: 36%;
}

.c-rep {
  width: 20%;
}

.c-st {
  width: 10%;
}

.cfg-tbl th {
  text-align: left;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-3);
  padding: 8px 10px;
  background: var(--bg-2);
  border-bottom: 1px solid var(--line-1);
  white-space: nowrap;
}

.cfg-tbl td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--line-1);
  vertical-align: middle;
}

.cfg-tbl tr:last-child td {
  border-bottom: 0;
}

.cfg-tbl tr.pend td {
  background: var(--amber-a08);
}

.lbl {
  color: var(--ink-1);
  font-weight: 600;
  white-space: nowrap;
}

.hint {
  font-size: 11px;
  line-height: 1.4;
  color: var(--ink-4);
  margin-top: 2px;
  white-space: normal;
  overflow-wrap: anywhere;
}

.edit {
  padding-right: 6px;
}

.input.sm {
  height: 30px;
  width: 100px;
  padding: 0 8px;
}

.input.sm:disabled {
  opacity: 0.7;
}

.seg-sm {
  max-width: 100%;
}

.seg-sm > button {
  height: 24px;
  padding: 0 7px;
}

.seg-sm i {
  font-style: normal;
  font-size: 10px;
  margin-left: 1px;
  opacity: 0.7;
}

.rep {
  color: var(--ink-2);
  white-space: nowrap;
  padding-right: 6px;
}

.st {
  text-align: right;
}

.err {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--red);
}

.dim {
  font-size: 12px;
  color: var(--ink-3);
}

.actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sec {
  font-size: 12.5px;
  color: var(--ink-2);
  letter-spacing: 0.02em;
  padding-top: 4px;
  border-top: 1px solid var(--line-1);
}
</style>
