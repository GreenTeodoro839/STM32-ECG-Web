import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const appSource = await readFile(new URL('../dashboard/assets/app.js', import.meta.url), 'utf8');
const apiSource = await readFile(new URL('../dashboard/assets/api.js', import.meta.url), 'utf8');
const demoSource = await readFile(new URL('../dashboard/assets/demo.js', import.meta.url), 'utf8');

test('legacy device binding UI and API are removed', () => {
  for (const source of [appSource, apiSource, demoSource]) {
    assert.doesNotMatch(source, /bindDevice|bind-device|devices\/bind/);
  }
  assert.doesNotMatch(appSource, /绑定已有设备/);
  assert.doesNotMatch(appSource, /手动写入单片机配置/);
  assert.doesNotMatch(appSource, /openAddDevice\(true\)/);
});

test('add-device dialog is built around the six-digit pairing code', () => {
  assert.match(appSource, /设备配对码/);
  assert.match(appSource, /pattern="\[0-9\]\{6\}"/);
  assert.match(appSource, /配对并添加设备/);
  assert.match(appSource, /正在下发配置到设备…/);
  assert.match(appSource, /设备配对成功，正在自动重启上线/);
  assert.match(appSource, /华为云 IoTDA 配置（选填）/);
  assert.match(appSource, /iotda_host/);
  assert.match(appSource, /iotda_device_id/);
  assert.match(appSource, /iotda_secret/);
});

test('device manager exposes an owner-only pairing and cloud tab', () => {
  assert.match(appSource, /配对与云端/);
  assert.match(appSource, /tab==='pairing'/);
  assert.match(appSource, /if\(tab==='pairing'&&!isOwner\)tab='basic'/);
  assert.match(appSource, /向设备下发配置（重新配对）/);
  assert.match(appSource, /KEY1 \+ KEY2/);
  assert.match(appSource, /rotate_token/);
  assert.match(appSource, /下发配置到设备/);
  assert.match(appSource, /查看原始接入凭证（调试用）/);
  assert.match(apiSource, /pairDevice\(id, body\)/);
  assert.doesNotMatch(appSource, /data-action="credentials"/);
});

test('pairing tab hosts the emergency phone form with live sync badge', () => {
  assert.match(appSource, /紧急联系人手机号（SOS 自动拨号）/);
  assert.match(
    appSource,
    /Promise\.all\(\[state\.client\.getCredentials\(id\),state\.client\.getConfig\(id\)\]\)/,
  );
  assert.match(appSource, /id="emergency-phone-sync"/);
  assert.match(appSource, /id="emergency-phone-1"/);
  assert.match(appSource, /id="emergency-phone-2"/);
  assert.match(appSource, /name="emergency_phone_1"/);
  assert.match(appSource, /name="emergency_phone_2"/);
  assert.match(appSource, /inputmode="numeric"/);
  assert.match(appSource, /maxlength="12"/);
  assert.match(appSource, /主号码未接通时自动转拨/);
  assert.match(appSource, /支持 3~12 位纯数字，留空可清除/);
  assert.match(appSource, /保存紧急联系人/);
  assert.match(
    appSource,
    /updateConfig\(id,\{emergency_phone_1:phone1,emergency_phone_2:phone2\}\)/,
  );
  assert.match(appSource, /\\d\{3,12\}/);
  // The WebSocket config_shadow path refreshes both badges.
  assert.match(appSource, /#config-sync/);
  assert.match(appSource, /#emergency-phone-sync/);
  assert.match(apiSource, /'emergency_phone_1', 'emergency_phone_2'/);
});

test('demonstration mode mirrors the emergency phone contract', () => {
  assert.match(demoSource, /emergency_phone_1: ''/);
  assert.match(demoSource, /emergency_phone_2: ''/);
  assert.match(demoSource, /EMERGENCY_PHONE_KEYS/);
  assert.match(demoSource, /紧急联系人手机号须为空或 3~12 位纯数字/);
  assert.match(demoSource, /\\d\{3,12\}/);
  assert.match(demoSource, /const normalized = \{ \.\.\.patch \}/);
});
