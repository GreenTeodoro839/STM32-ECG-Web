<script setup>
/* 修改账号密码弹窗（POST /api/auth/change-password） */
import { reactive, ref, watch } from 'vue'
import Modal from '../ui/Modal.vue'
import Icon from '../ui/Icon.vue'
import { ui, closeChangePassword } from '../../stores/ui'
import { api } from '../../api/index'
import { toast } from '../../stores/toast'

const form = reactive({ old_password: '', new_password: '', confirm_password: '' })
const busy = ref(false)
const err = ref('')

watch(
  () => ui.changePassword,
  (open) => {
    if (open) {
      form.old_password = ''
      form.new_password = ''
      form.confirm_password = ''
      err.value = ''
    }
  },
)

async function submit() {
  if (busy.value) return
  err.value = ''
  if (!form.old_password) {
    err.value = '请输入当前密码'
    return
  }
  if (form.new_password.length < 6) {
    err.value = '新密码长度不能少于 6 位'
    return
  }
  if (form.new_password !== form.confirm_password) {
    err.value = '两次输入的新密码不一致'
    return
  }
  busy.value = true
  try {
    await api.changePassword({ old_password: form.old_password, new_password: form.new_password })
    toast('账号密码已更新', { type: 'success', title: '修改密码成功' })
    closeChangePassword()
  } catch (e) {
    err.value = e?.message || '修改密码失败'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :show="ui.changePassword" title="修改密码" subtitle="定期更新密码有助于保障设备远程控制与患者隐私安全" width="440px" @close="closeChangePassword">
    <template #icon>
      <span class="pw-ico"><Icon name="key" :size="18" /></span>
    </template>

    <form class="col gap-12" @submit.prevent="submit">
      <div class="field">
        <label for="pw-old">当前密码</label>
        <input id="pw-old" v-model="form.old_password" type="password" class="input" autocomplete="current-password" placeholder="请输入当前密码" />
      </div>
      <div class="field">
        <label for="pw-new">新密码（至少 6 位）</label>
        <input id="pw-new" v-model="form.new_password" type="password" class="input" autocomplete="new-password" placeholder="请输入新密码" />
      </div>
      <div class="field">
        <label for="pw-cfm">确认新密码</label>
        <input id="pw-cfm" v-model="form.confirm_password" type="password" class="input" autocomplete="new-password" placeholder="请再次输入新密码" />
      </div>

      <p v-if="err" class="err-box"><Icon name="alert" :size="15" /> {{ err }}</p>

      <div class="row" style="justify-content: flex-end; margin-top: 4px">
        <button type="button" class="btn" @click="closeChangePassword">取消</button>
        <button type="submit" class="btn btn--primary" :disabled="busy">
          <Icon v-if="busy" name="refresh" :size="15" class="spin" />
          <Icon v-else name="check" :size="15" />
          确认修改
        </button>
      </div>
    </form>
  </Modal>
</template>

<style scoped>
.pw-ico {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  color: var(--blue);
  background: var(--blue-a10);
  border: 1px solid var(--blue-a18);
}

.err-box {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--r-sm);
  background: var(--red-a08);
  border: 1px solid var(--red-a32);
  color: var(--red);
  font-size: 12.5px;
}
</style>
