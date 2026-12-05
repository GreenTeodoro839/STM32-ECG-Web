# ECG-IoT 前后端接口与系统契约（API_CONTRACT）

> 本文档是 **后端（`Web/server`）** 与 **前端（`Web/dashboard`）** 的唯一对齐契约。  
> 设备端二进制协议见同目录 [PROTOCOL.md](./PROTOCOL.md)。

---

## 1. 服务拓扑与部署约定

- **仓库结构**：
  - `Web/server/`：Python 3.11+，FastAPI + uvicorn + asyncio TCP 网关 + SQLite（本地/单测）/ MariaDB（生产）
  - `Web/dashboard/`：Vue 3 + Vite + Pinia（或轻量状态 store）+ Canvas 2D + ECharts
- **端口与反代**：
  - 设备 TCP 网关：`0.0.0.0:9000`（环境变量 `ECG_TCP_PORT`）
  - HTTP / WebSocket 服务：`127.0.0.1:8010`（环境变量 `ECG_HTTP_PORT`）
  - 生产环境经 Nginx 将 `/` 指向 `/srv/apps/ecg/public`（前端 `dist`），将 `/api/` 和 `/ws/` 反代到 `127.0.0.1:8010`。
  - **路由模式**：前端使用 **Hash 路由**（`createWebHashHistory`），确保 `/#/monitor/ecg-01`、`/ #/ward`、`/#/history/ecg-01`、`/#/m/ecg-01` 在任意 Nginx 静态配置下刷新与手机扫码均零 404。
- **Vite 开发代理**：`dashboard/vite.config.js` 将 `/api` 代理到 `http://127.0.0.1:8010`，将 `/ws`（`ws: true`）代理到 `ws://127.0.0.1:8010`。

### 环境变量（`server/.env.example`）
```ini
ECG_TCP_HOST=0.0.0.0
ECG_TCP_PORT=9000
ECG_HTTP_PORT=8010
ECG_DEVICES=ecg-01:ecg-dev-token-1,ecg-02:ecg-dev-token-2,ecg-03:ecg-dev-token-3,ecg-04:ecg-dev-token-4
ECG_DB_URL=sqlite:///data/ecg.db
# 生产示例：ECG_DB_URL=mysql://ecg:CHANGE_ME@127.0.0.1:3306/ecg
ECG_ADMIN_PIN=123456
ECG_JWT_SECRET=CHANGE_ME_RANDOM_SECRET
```

---

## 2. 鉴权规则（公开看护 + 受控运维）

- **公开免登（只读）**：所有 `GET /api/...`（除 `/api/auth/me`）以及所有 `WS /ws/...` 均公开访问，方便监护大屏投影、多床位展示与手机端快速查看。
- **受控写操作（Bearer Token）**：所有 `POST / PUT / PATCH` 控制与修改接口均要求请求头 `Authorization: Bearer <token>`；未授权返回 `401 Unauthorized`（`{"detail": "需要医护口令解锁"}`）。
- Token 采用 HMAC-SHA256 签名（标准库实现，不强依赖外部 JWT 包），有效期 12 小时。

### 鉴权接口
- **`POST /api/auth/login`**
  - Request: `{"pin": "123456", "operator": "值班护士"}`
  - Response `200`: `{"token": "...", "operator": "值班护士", "expires_at_ms": 1796415600000}`
  - 失败 `401`: `{"detail": "口令错误"}`
- **`GET /api/auth/me`**
  - Header: `Authorization: Bearer <token>`（可选）
  - Response `200`: `{"authenticated": true, "operator": "值班护士", "expires_at_ms": ...}` 或 `{"authenticated": false, "operator": null}`

---

## 3. 核心数据结构（统一 JSON Schema）

### 3.1 设备配置对象（`DeviceConfig`）
```json
{
  "cfg_ver": 1,
  "thr_low": 50,
  "thr_high": 120,
  "notch_50hz": true,
  "fs": 250,
  "fall_sens": "medium",
  "temp_high": 32.0,
  "temp_low": 14.0,
  "humi_high": 80.0,
  "net_policy": "auto"
}
```

### 3.2 设备全量快照（`DeviceSnapshot`）
```json
{
  "device_id": "ecg-01",
  "bed_name": "01床 · 心内监护",
  "patient_note": "术后观察 / 无药物过敏",
  "online": true,
  "boot_id": "boot-a3f19c02",
  "fw": "2.0.0",
  "fs": 250,
  "n": 50,
  "capabilities": ["ecg", "imu", "env", "sos", "sdram", "wifi", "4g", "cmd", "eeprom"],
  "link": {
    "net": "wifi",
    "wifi_rssi": -56,
    "csq": 24,
    "delay_ms": 84,
    "loss_pct": 0.0,
    "gaps": 0,
    "last_frame_ms": 1796372400123,
    "switch_count": 1
  },
  "vitals": {
    "hr": 74,
    "rr_ms": 810,
    "beat_count": 1218,
    "sqi": 96,
    "rhythm_code": 1,
    "rhythm_label": "窦性心律正常",
    "ecg_flags": 4
  },
  "imu": {
    "posture": "sitting",
    "posture_label": "静坐",
    "tilt_deg": 12,
    "motion_score": 8,
    "steps": 1420,
    "motion_artifact": false
  },
  "env": {
    "temp_c": 24.6,
    "humi_pct": 52.3,
    "press_hpa": 1013.2,
    "press_trend": "stable",
    "lux": 320,
    "light_state": "day",
    "env_level": "comfort",
    "heat_index_c": 24.8
  },
  "sdram": {
    "used_kb": 128,
    "total_kb": 32768,
    "pending_blocks": 0,
    "syncing": false,
    "sync_pct": 100.0
  },
  "sos_active": false,
  "active_alarm_count": 0,
  "highest_severity": "none",
  "config_shadow": {
    "desired": { "...DeviceConfig..." },
    "reported": { "...DeviceConfig..." },
    "sync_state": "synced"
  },
  "uptime_s": 3600
}
```
- `highest_severity`: `"none" | "info" | "warn" | "high" | "critical"`
- `sync_state`: `"synced" | "pending" | "offline"`

### 3.3 事件对象（`EventItem`）
```json
{
  "id": 17,
  "event_uid": "boot-a3f19c02-0017",
  "device_id": "ecg-01",
  "kind": "fall",
  "severity": "critical",
  "label": "跌倒告警",
  "title": "端侧检测到跌倒冲击并静止",
  "state": "on",
  "source": "edge",
  "t_start_ms": 1796372100000,
  "t_end_ms": null,
  "duration_s": 12.4,
  "hr_trigger": 134,
  "hr_min": 122,
  "hr_max": 138,
  "meta": {
    "impact_g": 3.42,
    "tilt_before_deg": 8,
    "tilt_after_deg": 81,
    "still_sec": 2.4,
    "confidence": 0.94
  },
  "has_wave": true,
  "has_acc": true,
  "ack_by": null,
  "ack_at_ms": null,
  "ack_note": null,
  "ack_latency_s": null
}
```
- `source`: `"edge"`（设备端主动识别上报）、`"cloud"`（云端复核补充）、`"backfill"`（断网补传恢复）

---

## 4. REST API 完整清单

时间范围参数 `from` / `to` 均同时兼容 Unix 秒与 Unix 毫秒；省略时 `vitals` 默认查最近 1 小时，`events` 默认查最近 24 小时。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| `GET` | `/api/health` | 公开 | 健康检查：`{"ok": true, "ts_ms": ..., "devices_online": n, "devices_total": m}` |
| `GET` | `/api/status` | 公开 | 兼容健康检查与全床位概览：`{"devices": [DeviceSnapshot, ...]}`（传 `?device=ecg-01` 时返回单个 `DeviceSnapshot`） |
| `POST` | `/api/auth/login` | 公开 | PIN 口令登录换取 Bearer Token |
| `GET` | `/api/auth/me` | 可选 | 查询当前操作员登录状态 |
| `GET` | `/api/devices` | 公开 | 获取所有已注册床位列表 `{"devices": [DeviceSnapshot, ...]}` |
| `GET` | `/api/devices/{device_id}` | 公开 | 获取单床完整 `DeviceSnapshot`（含当前活跃事件列表 `active_events`） |
| `PATCH` | `/api/devices/{device_id}` | **需鉴权** | 修改床位名称与备注：`{"bed_name": "...", "patient_note": "..."}` |
| `GET` | `/api/devices/{device_id}/vitals` | 公开 | 查询 1 Hz 时序历史（`?from=&to=&limit=3600`），返回数组元素含 `t_ms, hr, rr_ms, sqi, rhythm_code, posture, motion_score, temp_c, humi_pct, press_hpa, lux, env_level, net, source`（`live` / `backfill`） |
| `GET` | `/api/devices/{device_id}/events` | 公开 | 查询单床事件列表（支持 `?from=&to=&kind=&severity=&state=&limit=100`） |
| `GET` | `/api/events` | 公开 | 跨床位事件列表（支持 `?device=&from=&to=&kind=&severity=&limit=100`） |
| `GET` | `/api/events/{event_id}/replay` | 公开 | 获取事件双轨回放数据：`{"id", "device_id", "kind", "label", "t_start_ms", "fs", "samples": [...], "acc_fs": 25, "acc_mag_g": [...], "meta": {...}}` |
| `POST` | `/api/events/{event_id}/ack` | **需鉴权** | 确认报警：`{"ack_by": "...", "note": "..."}`。**若事件为活跃 `sos`，后端自动向设备下发 `CMD(sos_ack)` 实现双向安抚闭环！** |
| `GET` | `/api/devices/{device_id}/config` | 公开 | 获取设备配置影子：`{"desired": ..., "reported": ..., "sync_state": ...}` |
| `PUT` | `/api/devices/{device_id}/config` | **需鉴权** | 更新期望配置（部分或全量字段），自增 `cfg_ver`，若设备在线立即下发 `CMD(set_cfg)`，返回 `{"config_shadow": ..., "cmd": CmdLog | null}` |
| `POST` | `/api/devices/{device_id}/cmd` | **需鉴权** | 下发即时远程指令：`{"op": "beep"|"mute"|"sos_ack"|"set_dac"|"set_net", "params": {...}}`，返回 `CmdLog` |
| `GET` | `/api/devices/{device_id}/cmds` | 公开 | 查询最近下行指令审计日志（`?limit=50`）：`[{"cmd_id", "device_id", "op", "params", "operator", "status", "rtt_ms", "sent_at_ms", "acked_at_ms", "message"}]` |
| `GET` | `/api/devices/{device_id}/links` | 公开 | 查询 WiFi/4G 链路切换与 SDRAM 补传批次记录（`?limit=50`） |
| `GET` | `/api/devices/{device_id}/export.csv` | 公开 | 导出带 UTF-8 BOM 的多模态监测 CSV（含 `timestamp_ms, iso_time, device, hr_bpm, rr_ms, sqi, posture, motion_score, temp_c, humi_pct, press_hpa, lux, env_level, net, source`） |

---

## 5. WebSocket 实时推送协议

### 5.1 单床实时流：`WS /ws/devices/{device_id}`
未知 `device_id` 时以关闭码 `4404` 拒绝连接。服务端单向下发 JSON 消息：

1. **`snapshot`**（建连瞬间下发一次）：
   ```json
   {
     "type": "snapshot",
     "device": { "...DeviceSnapshot..." },
     "active_events": [ "...EventItem..." ],
     "backlog": [
       {"t0": 100.0, "fs": 250, "samples": [1840, 1852, ...]}
     ]
   }
   ```
2. **`ecg`**（实时心电帧，每 200 ms 一条）：
   ```json
   {
     "type": "ecg",
     "device_id": "ecg-01",
     "block_seq": 1024,
     "t0": 204.8,
     "fs": 250,
     "hr": 74,
     "rr_ms": 810,
     "beat_count": 1218,
     "sqi": 96,
     "rhythm_code": 1,
     "ecg_flags": 4,
     "net": "wifi",
     "samples": [1840, 1852, ...]
   }
   ```
3. **`telemetry`**（每秒 1 条完整设备快照更新）：
   ```json
   {
     "type": "telemetry",
     "device": { "...DeviceSnapshot..." }
   }
   ```
4. **`event`**（告警触发、解除、或被确认时推送）：
   ```json
   {
     "type": "event",
     "action": "on" | "off" | "acked",
     "event": { "...EventItem..." }
   }
   ```
5. **`backfill_progress`**（SDRAM 历史补传进度与已缝合区间，前端据此实时更新顶部进度条并刷新趋势图填平缺口）：
   ```json
   {
     "type": "backfill_progress",
     "device_id": "ecg-01",
     "syncing": true,
     "synced_blocks": 64,
     "pending_blocks": 36,
     "total_blocks": 100,
     "sync_pct": 64.0,
     "filled_from_ms": 1796372200000,
     "filled_to_ms": 1796372264000,
     "done": false
   }
   ```
6. **`cmd_update`**（下行指令发出或收到设备 `CMD_ACK` 时推送）：
   ```json
   {
     "type": "cmd_update",
     "cmd": {
       "cmd_id": 42,
       "device_id": "ecg-01",
       "op": "set_cfg",
       "status": "acked",
       "rtt_ms": 76,
       "cfg_ver": 4,
       "saved_eeprom": true,
       "message": "applied",
       "acked_at_ms": 1796372401200
     }
   }
   ```
7. **`config_shadow`**（配置影子状态变化时推送）：
   ```json
   {
     "type": "config_shadow",
     "device_id": "ecg-01",
     "config_shadow": {
       "desired": { "...DeviceConfig..." },
       "reported": { "...DeviceConfig..." },
       "sync_state": "synced"
     }
   }
   ```

### 5.2 多床位中央站流：`WS /ws/ward`
面向多床位总览页 `/#/ward`，避免浏览器开 4 条独立连接：
1. **`ward_snapshot`**（建连瞬间）：`{"type": "ward_snapshot", "devices": [DeviceSnapshot, ...], "active_events": [EventItem, ...]}`
2. **`ward_ecg`**（每床 200 ms 一次，可下采样为 125 Hz 降低多床带宽）：`{"type": "ward_ecg", "device_id": "ecg-01", "t0": 204.8, "fs": 125, "hr": 74, "ecg_flags": 4, "samples": [...]}`
3. **`ward_telemetry`**（每 1 s 汇总推送）：`{"type": "ward_telemetry", "devices": [DeviceSnapshot, ...]}`
4. **`ward_event`**（任意床位事件变化）：`{"type": "ward_event", "action": "on"|"off"|"acked", "event": EventItem}`

---

## 6. 公共枚举文案约定（前后端保持一致）

- **心律码 `rhythm_code`**：
  - `0`: `未知`
  - `1`: `窦性心律正常`
  - `2`: `心动过速`
  - `3`: `心动过缓`
  - `4`: `心律不齐 / 疑似早搏`
  - `5`: `导联脱落 / 无信号`
- **姿态 `posture`**：
  - `unknown`: `未知` / `supine`: `平躺` / `sitting`: `静坐` / `standing`: `站立` / `walking`: `活动行走` / `fallen`: `疑似跌倒`
- **环境等级 `env_level`**：
  - `comfort`: `舒适` / `warn`: `预警` / `danger`: `异常`
- **事件类型 `kind`**：
  - `sos`: `SOS 紧急呼叫`
  - `fall`: `跌倒告警`
  - `tachy`: `心动过速`
  - `brady`: `心动过缓`
  - `arrhythmia`: `心律不齐`
  - `lead_off`: `导联脱落`
  - `symptom`: `患者症状打标`
  - `env_temp`: `环境温度异常`
  - `env_humi`: `环境湿度异常`
  - `env_pressure`: `气压骤变预警`
  - `net_switch`: `双网链路切换`
  - `local_mute`: `本地静音操作`
