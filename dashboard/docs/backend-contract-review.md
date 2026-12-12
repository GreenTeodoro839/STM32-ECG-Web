# 后端接入核对

本说明按用户提供的 `API_CONTRACT.md` 和 `server/app/api.py`、`session.py`、`models.py`、`store.py` 实际实现整理，未修改后端。以下示例中的数值仅用于说明字段。

## 连接与认证

- 前端统一同源部署：静态前端放在 Nginx 的 `/`，将 `/api/`、`/ws/` 反向代理至 `127.0.0.1:8010`；设备连接 TCP 9000。
- 页面不提供后端地址配置，REST 请求当前站点 `/api`，WS 请求当前站点 `/ws`。本地 `npm start` 代理到 8010；正式部署使用 Nginx。REST 使用 `Authorization: Bearer <token>`；WebSocket 使用 `/ws/devices/{device_id}?token=<token>`。HTTPS 页面自动使用同源 WSS。
- CORS 默认 `*`，`allow_credentials=false`，允许 Authorization 头；使用 Bearer 鉴权，无须设置 `credentials: include`。
- 登录与注册响应为 `{token,user,expires_at_ms}`。Token 实际是两段自定义 HMAC 签名字符串，应作为不透明值使用，不要依赖标准 JWT 解码库。
- `401`、WS `4401` 表示认证失效；`403`、WS `4403` 表示无设备权限。权限为 `viewer`、`manager`、`owner`，应根据 `my_role` 控制写操作入口。

## 设备快照

`GET /api/devices` 返回 `{devices:[DeviceSnapshot]}`。`GET /api/devices/{id}` 返回快照本身，另含 `active_events` 数组。

```json
{
  "device_id": "ecg-01",
  "bed_name": "01床",
  "patient_note": "演示设备",
  "my_role": "owner",
  "owner_username": "alice",
  "online": true,
  "boot_id": "boot-example",
  "fw": "1.0.0",
  "fs": 250,
  "n": 50,
  "capabilities": [],
  "link": {
    "net": "4g", "csq": 23, "delay_ms": 42,
    "loss_pct": 0, "gaps": 0, "last_frame_ms": 1796372400000
  },
  "vitals": {
    "hr": 74, "rr_ms": 811, "beat_count": 135, "sqi": 96,
    "rhythm_code": 1, "ecg_flags": 4, "rhythm_label": "窦性心律正常"
  },
  "imu": {
    "posture": "supine", "tilt_deg": 3, "motion_score": 4,
    "motion_artifact": false, "posture_label": "平躺"
  },
  "env": {
    "temp_c": 25.6, "humi_pct": 50, "press_hpa": 1012,
    "press_trend": "stable", "lux": 200, "light_state": "dim",
    "env_level": "comfort", "heat_index_c": 25.9
  },
  "sdram": {
    "used_kb": 100, "total_kb": 32768, "pending_blocks": 0,
    "syncing": false, "sync_pct": 100
  },
  "sos_active": false,
  "active_alarm_count": 0,
  "highest_severity": "none",
  "config_shadow": {
    "desired": {
      "cfg_ver": 1, "thr_low": 50, "thr_high": 120,
      "notch_50hz": true, "fs": 250, "fall_sens": "medium",
      "temp_high": 32, "temp_low": 14, "humi_high": 80
    },
    "reported": null,
    "sync_state": "pending"
  },
  "uptime_s": 60
}
```

环境数据、倾角、信号强度可能为 `null`。离线快照可能保留最后收到的生理数据，前端必须同时显示离线状态，不能将旧值呈现为正在实时测量。新设备初始心率、RR、SQI 为 0，宜显示“暂无数据”，避免“0 bpm 正常”之类误导。

## 单设备 WebSocket

| type | 主要结构与处理 |
| --- | --- |
| `snapshot` | `{device,active_events,backlog:[{t0,fs,samples}]}`；初始化快照与最近约 10 秒波形 |
| `ecg` | `{device_id,block_seq,t0,fs,hr,rr_ms,beat_count,sqi,rhythm_code,ecg_flags,net,samples}`；追加实时波形并更新 vitals |
| `telemetry` | `{device:DeviceSnapshot}`；替换设备快照，包括在线状态 |
| `event` | `{action:"on"|"off"|"acked",event:EventItem}`；按事件 id 合并 |
| `cmd_update` | `{cmd:CommandItem}`；更新命令响应状态 |
| `config_shadow` | `{device_id,config_shadow:{desired,reported,sync_state}}` |
| `backfill_progress` | `{device_id,syncing,synced_blocks,pending_blocks,total_blocks,sync_pct,filled_from_ms,filled_to_ms,done}` |

实时 `t0` 是相对块序号推导的秒数，不是 Unix 时间。切换设备或 `boot_id` 变化时应清空旧波形；`block_seq` 或 `t0` 跳跃时不要把缺失时段画成连续采样。所有 `samples` 为原始无符号整数 ADC 计数；课设采用 12 位采样与 3.3 V 参考，前端按用户指定使用 `V = sample × 3.3 / 4095`，实时、展开和回放统一显示采集端电压。0→0 V，4095→3.3 V。后端未提供电极输入端放大增益，不另行换算为电极端 mV。无效或超出 0–4095 的数据画为缺口。

`ecg_flags` 位：`0x01` 无有效心率，`0x02` 本地告警，`0x04` 50 Hz 陷波，`0x08` DAC，`0x10` 运动干扰，`0x20` SOS，`0x40` SDRAM 待补传。

## 历史、事件与分段

- `GET /api/devices/{id}/vitals?from=<Unix毫秒>&to=<Unix毫秒>&limit=3600`：直接返回数组；默认最近 1 小时；limit 1–100000。数据库选取时间范围内最近 limit 条，再按时间升序返回。
- 历史行：`{t_ms,hr,rr_ms,sqi,rhythm_code,posture,motion_score,temp_c,humi_pct,press_hpa,lux,env_level,net,source}`。`source` 为 `live` / `backfill`；无原始 ECG 波形。
- `GET /api/devices/{id}/events` 和 `GET /api/events`：直接返回事件数组，按 `t_start_ms` 倒序。参数 `from,to,kind,severity,state,limit`，全设备端点另支持 `device`；默认最近 24 小时，limit 1–1000。
- 这些接口没有 `page`、`offset`、`cursor` 或 `total`。历史按约 12 个时段摘要展示，详情直接选择分钟。统计只覆盖已载入数据；CSV 与视图使用同一固定时间范围。事件仍为前端分页，达到接口上限时提示缩小范围。
- 事件时间过滤为与区间重叠：`t_end_ms >= from` 或仍未结束，并且 `t_start_ms <= to`，不是仅比较开始时间。

事件行：

```json
{
  "id": 12, "event_uid": "boot-001", "device_id": "ecg-01",
  "kind": "tachy", "severity": "high", "label": "心动过速",
  "title": "心率超过阈值", "state": "on", "source": "edge",
  "t_start_ms": 1796372400000, "t_end_ms": null, "duration_s": 8,
  "hr_trigger": 125, "hr_min": 121, "hr_max": 128,
  "meta": {}, "has_wave": false, "has_acc": false,
  "ack_by": null, "ack_at_ms": null, "ack_note": null, "ack_latency_s": null
}
```

`POST /api/events/{event_id}/ack` 接受 `{ack_by?,note?}`，返回 `{event,cmd}`。确认只填 `ack_at_ms` 等字段，**不会将 state 改成 acked，也不等于生理异常恢复**。待确认使用 `!ack_at_ms`；是否仍活动使用 `state === "on" && t_end_ms == null`。活动 SOS 确认会自动下发 `sos_ack`。

## 波形回放与 CSV

`GET /api/events/{event_id}/replay`：

```json
{
  "id": 12, "device_id": "ecg-01", "kind": "tachy", "label": "心动过速",
  "t_start_ms": 1796372400000, "fs": 250, "samples": [2048, 2051, 2056],
  "acc_fs": null, "acc_mag_g": [], "meta": {}
}
```

回放默认采集事件触发前后各 5 秒，`t_start_ms` 仍是事件触发时间，而非 samples 第一项的时间。缺失样本会填为 2048，接口没有缺失掩码。可用 `samples.length / fs` 计算片段长度，以相对片段时间展示最稳妥。事件刚触发时 `has_wave` 可能为 false，约 5 秒后才完成持久化；没有完整波形时显示等待或空态。

`GET /api/devices/{id}/export.csv?from=...&to=...` 返回 UTF-8 BOM CSV，需使用带 Authorization 的 fetch 获取 Blob，再触发下载；直接 `<a href>` 无法自动附 Bearer 头。

## 配置与指令

`GET /api/devices/{id}/config` 返回 `{desired,reported,sync_state}`；`PUT` 返回 `{config_shadow,cmd}`。PUT 仅传需要更新的字段，不传 `cfg_ver` 或 snapshot 其他字段，未知字段会 422。

| 字段 | 允许值 |
| --- | --- |
| `thr_low` | 20–220，且小于 thr_high |
| `thr_high` | 30–250 |
| `notch_50hz` | boolean |
| `fs` | 整数 100–1000 |
| `fall_sens` | `low` / `medium` / `high` |
| `temp_low`, `temp_high` | -20–60，low < high |
| `humi_high` | 0–100 |

配置版本由服务端分配。`sync_state` 为 `synced` / `pending` / `offline`；离线时可保存期望配置，重连后同步。

`POST /api/devices/{id}/cmd` 请求 `{op,params}`，后端只接受四种 op：

```json
{"op":"beep","params":{"pattern":"short"}}
{"op":"mute","params":{"duration_s":60}}
{"op":"set_dac","params":{"enabled":true}}
{"op":"sos_ack","params":{"ack_by":"操作者","note":"已响应"}}
```

`params` 后端为开放字典，上述键由配套模拟设备支持；实际硬件仍以其固件为准。`set_cfg` 不能通过此接口直接发送，应走 PUT config。

命令响应结构为 `{cmd_id,device_id,op,params,operator,status,rtt_ms,sent_at_ms,acked_at_ms,message,cfg_ver?,saved_eeprom?}`。status 可能 `pending` / `acked` / `failed` / `timeout` / `offline`。HTTP 200 不等于硬件已执行，须显示真实命令状态；默认 8 秒超时。离线普通指令只记录 `offline`，不会等重连执行。`GET /api/devices/{id}/cmds?limit=50` 返回倒序数组。

## 个人通知订阅、微信订阅消息与推送渠道

> 旧的每设备告警规则（`alarm_rules`）、`/api/alarm-presets`、`/api/devices/{id}/rules*` 与 `/api/notify-presets` 已删除，访问返回 `404`；前端不再保留对应代码。临床与环境告警仍以设备端 `EVENT` 为唯一事实来源。

### 个人订阅（每成员、每设备）

- `GET /api/devices/{id}/notify-settings` 返回当前账号在该设备的 `NotifySubscription`；没有保存过时返回默认对象（`updated_at_ms=0`）。
- `PUT /api/devices/{id}/notify-settings` 只接受四个字段：`enabled`、`event_kinds`、`cooldown_s`、`notify_on_recover`。前端不会发送 `device_id`、`offline_threshold_s` 或界面内部字段。
- `event_kinds` 只能包含 4.1 表中的 11 项，允许空数组（配合 `enabled=false`）；`cooldown_s` 只能是 `60` / `300` / `900`（否则 `422`）。冷却按 `(user, kind)` 独立计时，`sos` / `fall` 永不冷却。
- `offline_threshold_s` 来自 `ECG_OFFLINE_GUARD_S`，只读展示；离线事件卡与说明应动态读取该值。
- 每个成员（`owner` / `manager` / `viewer`）都有自己独立的一行订阅。`viewer` 也能读写自己的设置，前端不应按管理权限禁用。
- 默认值：11 类全部开启、`enabled=true`、`cooldown_s=300`、`notify_on_recover=false`。

### 微信小程序订阅消息

- 微信状态由 `GET /api/notify-channels` 的 `wechat` 字段或 `GET /api/auth/wechat/status` 返回，字段包括 `configured`、`push_configured`、`bound`、`openid_masked`、`push_enabled`、`scope`、`quota_exhausted`、`last_push_*`。
- `quota_exhausted=true` 表示微信返回 `43101`（未授权或一次性订阅次数耗尽），后端不再尝试发送；需要用户在小程序重新授权。
- `PATCH /api/auth/wechat/preferences` 接受 `{scope: "urgent"|"all"}` 或 `{push_enabled: false}`；开启推送还需要新的 `code`（否则 `422`），未绑定返回 `404`。Web 界面只做级别切换与暂停。
- `POST /api/auth/wechat/test` 可选 `{device_id}`，要求服务端已配置订阅消息（否则 `503`）、账号已绑定（否则 `404`）且有设备查看权限（否则 `403`）。返回 `{ok, errcode, errmsg, status_code, latency_ms, message_preview, error}`；前端以弹窗展示消息内容。
- 微信永远不发送恢复通知；恢复只走用户启用的第三方通道。

### 推送渠道

- `GET /api/notify-channels` 返回**完整对象** `{wechat, channels}`，不再只返回数组。`channels` 仅包含当前账号自己的通道，调用方必须按 `{wechat, channels}` 消费。
- `POST` / `PUT /api/notify-channels[/{id}]` 只接受 `provider`、`name`、`target`、`secret`、`scope`、`enabled`。`provider` 固定为 `serverchan` / `wecom` / `dingtalk` / `feishu`；`scope` 为 `urgent` 或 `all`。
- `target`：`serverchan` 可用 SendKey（`SCT...` / `sctp...`）或完整 `http(s)` 地址；其余平台必须是 `http(s)` Webhook URL。`secret` 可空，只用于钉钉 / 飞书加签，**永不写入通知日志**。响应包含 `secret` 与 `has_secret`。
- `POST /api/notify-channels/{id}/test` 可选 `{device_id}`，会真实发送并写入 `notify_logs`；前端只在显式点击时调用，自动化测试不会调用真实发送。
- `GET /api/notify-logs?channel_id=&device_id=&limit=50` 中 **`channel_id=0` 是微信订阅消息的合法筛选值**，前端查询串必须保留零，不能按空值过滤。日志字段：`channel_id`、`channel_name`、`provider`、`device_id`、`event_kind`、`state`、`title`、`message_preview`、`ok`、`status_code`、`latency_ms`、`response_preview`、`error`、`created_at_ms`。
- **HTTP 200 也可能是业务失败**：平台业务码非 0 时 `ok=false`，`error` 保留平台返回码与消息。前端状态只能显示「已送达 / 模拟成功 / 发送失败」，不能写「HTTP 成功」。

### 前端行为

- 设备设置任何开关或下拉变动后即时 `PUT`，带写入序号防止迟到的 GET 覆盖新值；失败回滚并 toast。
- 切换设备或进入「通知提醒」Tab 时，重新读取该设备的订阅、账号级 `{wechat, channels}` 和最近日志；没有设备时也照常展示接收方式与推送记录。
- 渠道列表按账号级加载；刷新时迟到的旧快照不得覆盖已完成的启停写入。

## 已发现的实现注意点

1. ~~`/ws/share/{token}` 的 `_share_filter` 在处理 event 时先检查外层 `device_id`，而事件广播只在 `event.device_id` 内有 ID，因此分享流的后续 event 消息可能被过滤。~~ 已修复：`_share_filter` 现在单独从 `event.device_id` 校验事件归属，分享流可正常收到 `event` 消息（见 `server/tests/test_shares.py`）。
2. `/ws/ward` 波形下采样后固定宣称 `fs:125`，当原设备采样率并非 125 的合适整数倍时可能不精确。主监测页面优先使用单床 WS 的真实 fs。
3. 创建账号/服务启动均不自动绑定设备；真实连接后的空设备列表是正常状态，应提供“添加设备”入口，不能偷偷填入模拟设备。
4. 网络断开后不要保留“实时连接”标签或继续用模拟波形填补真实设备；演示模式应有清楚标识，与真实连接模式独立。
