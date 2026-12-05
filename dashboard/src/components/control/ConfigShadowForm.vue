<script setup>
/* 更多设置（清爽表单版）
   将原来的 4 列 Desired/Reported 影子对比表简化为直观表单行，仅在未同步时轻提示 */
import { computed } from 'vue'
import Icon from '../ui/Icon.vue'
import { CONFIG_FIELDS } from '../../composables/useControl'
import { fmtClock } from '../../core/format'
import { state } from '../../stores/registry'

const props = defineProps({ ctl: { type: Object, required: true } })
const c = props.ctl

const OP_LABEL = {
  set_cfg: '更新设备参数',
  beep: '蜂鸣寻呼',
  mute: '远程静音',
  set_dac: '切换自测波形',
  set_net: '切换网络策略',
}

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

const recent = computed(() => (state.cmds[c.snap.value?.device_id] ?? []).slice(0, 5))
</script>

<template>
  <div class="cfg">
    <!-- 参数列表 -->
    <section class="group">
      <div class="g-hd">
        <h4 class="g-title">采集与报警参数</h4>
        <span v-if="c.pendingKeys.value.length" class="tag tag--warn">{{ c.pendingKeys.value.length }} 项同步中</span>
      </div>

      <div class="rows">
        <div v-for="f in CONFIG_FIELDS" :key="f.key" class="f-row">
          <div class="f-lbl">
            <span>{{ f.label }}</span>
            <i v-if="c.pendingKeys.value.includes(f.key)" class="pend">待同步</i>
          </div>

          <div class="f-ctl">
            <div v-if="f.type === 'number'" class="num-wrap">
              <input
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
              <span v-if="f.unit" class="u">{{ f.unit }}</span>
            </div>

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
                {{ o.l }}{{ f.unit && f.key === 'fs' ? ' Hz' : '' }}
              </button>
            </div>
          </div>
        </div>
      </div>

      <p v-for="(msg, k) in c.validation.value" :key="k" class="err">
        <Icon name="alert" :size="14" /> {{ msg }}
      </p>

      <div v-if="c.changed.value.length" class="save-bar">
        <span class="dim tnum">已修改 {{ c.changed.value.length }} 项</span>
        <span class="grow" />
        <button type="button" class="btn btn--sm" @click="c.reset()">取消</button>
        <button type="button" class="btn btn--sm btn--primary" :disabled="c.invalid.value || !!c.busy.value" @click="c.submit()">
          保存参数
        </button>
      </div>
    </section>

    <!-- 床位信息 -->
    <section class="group">
      <h4 class="g-title">床位与患者备注</h4>
      <div class="col gap-8">
        <input v-model="c.bed.bed_name" class="input" type="text" maxlength="24" placeholder="床位名称" :disabled="!c.authed.value" @input="c.bed.touched = true" />
        <input v-model="c.bed.patient_note" class="input" type="text" maxlength="60" placeholder="患者备注（如：术后观察）" :disabled="!c.authed.value" @input="c.bed.touched = true" />
        <div v-if="c.bed.touched" class="row">
          <span class="grow" />
          <button type="button" class="btn btn--sm btn--primary" :disabled="!c.authed.value || !!c.busy.value" @click="c.saveBed()">保存备注</button>
        </div>
      </div>
    </section>

    <!-- 最近操作记录（仅在有记录时展示，简洁可读） -->
    <section v-if="recent.length" class="group">
      <h4 class="g-title">最近指令</h4>
      <div class="cmd-list">
        <div v-for="m in recent" :key="m.cmd_id" class="cmd-row">
          <span class="time tnum">{{ fmtClock(m.acked_at_ms ?? m.sent_at_ms) }}</span>
          <span class="grow ellipsis">{{ OP_LABEL[m.op] ?? m.op }}</span>
          <span class="tag" :class="m.status === 'acked' ? 'tag--good' : m.status === 'sent' || m.status === 'queued' ? 'tag--warn' : 'tag--high'">
            {{ m.status === 'acked' ? '已生效' : m.status === 'sent' || m.status === 'queued' ? '发送中' : '失败' }}
          </span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.cfg {
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.group {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.g-hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.g-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-2);
}

.rows {
  display: flex;
  flex-direction: column;
  border-radius: var(--r-md);
  background: var(--bg-2);
  padding: 2px 12px;
}

.f-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
}

.f-row + .f-row {
  border-top: 1px solid var(--line-1);
}

.f-lbl {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--ink-1);
  min-width: 0;
}

.pend {
  font-style: normal;
  font-size: 11px;
  color: var(--amber);
}

.f-ctl {
  flex: 0 0 auto;
}

.num-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.input.sm {
  height: 30px;
  width: 78px;
  padding: 0 8px;
  text-align: right;
  background: var(--bg-1);
}

.u {
  font-size: 12px;
  color: var(--ink-3);
  min-width: 28px;
}

.seg-sm {
  background: var(--bg-1);
}

.seg-sm > button {
  height: 26px;
  padding: 0 9px;
}

.err {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--red);
}

.save-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
}

.dim {
  font-size: 12px;
  color: var(--ink-2);
}

.gap-8 {
  gap: 8px;
}

.cmd-list {
  display: flex;
  flex-direction: column;
  border-radius: var(--r-md);
  background: var(--bg-2);
  padding: 2px 12px;
}

.cmd-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 36px;
  font-size: 12.5px;
}

.cmd-row + .cmd-row {
  border-top: 1px solid var(--line-1);
}

.time {
  color: var(--ink-3);
  font-size: 12px;
}
</style>
