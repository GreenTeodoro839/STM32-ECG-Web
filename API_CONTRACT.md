# ECG-IoT 前后端接口与系统契约（API_CONTRACT v2）

> 本文档约定后端（`Web/server`）、Web 界面（`Web/dashboard`）和微信小程序（`miniprogram`）使用的接口。
> L610 4G 接入和设备端二进制协议见 [PROTOCOL.md](./PROTOCOL.md)。

---

## 1. 服务拓扑、路由与部署约定

- **仓库结构**：
  - `Web/server/`：Python 3.11+，FastAPI + uvicorn + asyncio TCP 网关 + SQLite（本地/单测）/ MariaDB（生产）
  - `Web/dashboard/`：Vue 3 + Vite + Vue Router（Hash 模式）+ Canvas 2D + ECharts
- **端口与反代**：
  - 设备 TCP 网关：`0.0.0.0:9000`（`ECG_TCP_PORT`）
  - HTTP / WebSocket 服务：`127.0.0.1:8010`（`ECG_HTTP_PORT`）
  - 生产经 Nginx 将 `/` 指向 `/srv/apps/ecg/public`，将 `/api/` 和 `/ws/` 反代到 `127.0.0.1:8010`。
- **前端 Hash 路由**：
  - `/#/login`：账号登录 / 注册页（未登录默认落此页，提供一键进入演示模式 `?mode=demo`）
  - `/#/monitor/:id`：单床实时监护大屏
  - `/#/ward`：多床位中央监护站（仅显示当前账号有权限的设备）
  - `/#/history/:id`：历史三轨曲线与临床打印报告
  - `/#/devices`：设备添加（6 位配对码下发配置）、家人权限共享与临时分享链接管理
  - `/#/alerts`：通知推送规则（设备事件转发 + 离线守卫）与通用 HTTP 通知通道配置
  - `/#/m/:id`：手机端值班视图（手机访问或扫码自动进入；**桌面端导航栏不放“手机端预览”入口**）
  - `/#/share/:shareToken`：临时只读分享访问页（**免登**，PC/手机自适应，仅可只读查看对应单床实时与历史/事件）

### 环境变量（`server/.env.example`）
```ini
ECG_TCP_HOST=0.0.0.0
ECG_TCP_PORT=9000
ECG_HTTP_PORT=8010
ECG_DB_URL=sqlite:///data/ecg.db
# 生产示例：ECG_DB_URL=mysql://ecg:CHANGE_ME@127.0.0.1:3306/ecg

# 鉴权与注册配置
ECG_JWT_SECRET=CHANGE_ME_RANDOM_SECRET
ECG_ALLOW_REGISTER=true
# 可选：若同时配置了初始管理员用户名与密码，首次启动时若不存在则创建该管理员账号（不自动绑定任何设备）
ECG_ADMIN_USER=admin
ECG_ADMIN_PASS=admin123

# 可选：允许未认领的静态设备白名单（留空即可；所有设备均统一通过 Web 添加或绑定）
ECG_DEVICES=

# 通知 Webhook 安全开关（开发/内网联调可设为 true）
ECG_WEBHOOK_ALLOW_PRIVATE=true
ECG_WEBHOOK_TIMEOUT=8.0

# 配对配置下发等待设备 PAIR_ACK 的超时（秒）
ECG_PAIR_TIMEOUT_S=10.0

# 微信小程序（可选；留空即关闭绑定 / 快捷登录 / 订阅消息推送）
# AppID + AppSecret 同时配置后启用账号绑定与快捷登录；再配置模板 ID 后启用订阅消息推送
ECG_WECHAT_APPID=
ECG_WECHAT_SECRET=
ECG_WECHAT_SUBSCRIBE_TEMPLATE_ID=
# 点击订阅消息后跳转的小程序页面，可包含 #DEVICE_ID# 等占位符
ECG_WECHAT_SUBSCRIBE_PAGE=pages/index/index?device_id=#DEVICE_ID#
# developer / trial / formal
ECG_WECHAT_MINIPROGRAM_STATE=formal
# 可选：模板字段 -> #TAG# 模板字符串的 JSON 映射
# 默认 {"thing1":"#BED_NAME# #KIND#","time2":"#TIME#","thing3":"#MESSAGE#"}
# ECG_WECHAT_SUBSCRIBE_DATA_JSON=
# ECG_WECHAT_API_BASE=https://api.weixin.qq.com
# ECG_WECHAT_TIMEOUT=8.0
```

---

## 2. 账号鉴权、设备归属与权限分级（RBAC）

### 2.1 认证规则
- 除 `GET /api/health`、`POST /api/auth/register`、`POST /api/auth/login`、`POST /api/auth/wechat/login`、`GET /api/auth/config` 以及临时分享接口 `/api/share/{share_token}...`、`/ws/share/{share_token}` 外，**其余所有业务 REST 与 WebSocket 端点均要求登录**。
- HTTP 请求头：`Authorization: Bearer <token>`；WebSocket 查询参数：`?token=<token>`（未授权/过期：HTTP 返回 `401`，WS 以关闭码 `4401` 拒绝；无设备权限：HTTP 返回 `403`，WS 以关闭码 `4403` 拒绝）。
- 密码存储：标准库 `hashlib.pbkdf2_hmac('sha256', ...)` 随机盐哈希存储。
- Token：HMAC-SHA256 无状态签名，包含 `uid`, `username`, `is_admin`, `exp`，默认有效期 **7 天**。

### 2.2 账号接口
| 方法 | 路径 | 鉴权 | 请求 / 响应 |
|---|---|---|---|
| `GET` | `/api/auth/config` | 公开 | `{"allow_register": true, "wechat_configured": false}`，分别控制注册和微信快捷登录入口 |
| `POST` | `/api/auth/register` | 公开 | Req: `{"username": "alice", "password": "...", "display_name": "张女士"}` → `200`: `{"token", "user": UserInfo, "expires_at_ms"}`（用户名 3~32 位字母数字下划线，密码 ≥ 6 位；重名返回 `409`） |
| `POST` | `/api/auth/login` | 公开 | Req: `{"username": "alice", "password": "..."}` → `200`: `{"token", "user": UserInfo, "expires_at_ms"}`（错误返回 `401`） |
| `GET` | `/api/auth/me` | 需登录 | `{"authenticated": true, "user": UserInfo}` |
| `POST` | `/api/auth/change-password` | 需登录 | Req: `{"old_password": "...", "new_password": "..."}` → `{"ok": true}` |

`UserInfo`:
```json
{
  "id": 1,
  "username": "alice",
  "display_name": "张女士",
  "is_admin": false,
  "created_at_ms": 1796372400000
}
```

### 2.3 三级设备权限（Per-Device RBAC）
**系统不默认预置/自动绑定任何设备，所有设备统一通过 6 位配对码添加流程创建。**

| 角色 `role` | 实时/历史/回放/CSV | 确认报警 & SOS 安抚 | 改床位备注 / 配置下发 / 远程控制 | 管理通知推送规则 & 绑定通知通道 | 管理家人共享成员 & 生成/吊销临时链接 | 删除设备 / 重置设备密钥 |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| `viewer`（只读查看） | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| `manager`（完全管理） | ✅ | ✅ | ✅ | ✅ | 仅查看成员 + 生成/吊销临时链接 | ❌ |
| `owner`（设备拥有者） | ✅ | ✅ | ✅ | ✅ | ✅（增删改成员角色） | ✅ |

### 2.4 微信小程序账号绑定、快捷登录与订阅消息推送

小程序通过 `wx.login()` 获取一次性 `code`，后端用 `ECG_WECHAT_APPID` / `ECG_WECHAT_SECRET` 调用微信 `jscode2session` 换取 `openid`。**AppSecret 与原始 `openid` 永不出现在任何 API 响应或日志中**（只返回脱敏后的 `openid_masked`）。

`WeChatStatus`：
```json
{
  "configured": true,
  "push_configured": true,
  "bound": true,
  "openid_masked": "oABC***WXYZ",
  "push_enabled": true,
  "template_id": "TEMPLATE_ID",
  "miniprogram_state": "formal",
  "last_push_at_ms": 1796372400000,
  "last_push_ok": true,
  "last_push_errcode": 0,
  "last_push_error": null,
  "created_at_ms": 1796372400000,
  "updated_at_ms": 1796372400000
}
```
- `configured`：AppID + AppSecret 已配置（可绑定 / 快捷登录）。
- `push_configured`：在上者基础上再配置了 `ECG_WECHAT_SUBSCRIBE_TEMPLATE_ID`（可推送订阅消息）。
- `openid_masked`：`oABC***WXYZ` 形式；未绑定或未配置为 `null`。
- `last_push_*`：最近一次订阅消息推送结果（`last_push_ok` / `last_push_errcode` / `last_push_error` 未推送过为 `null`）。

| 方法 | 路径 | 鉴权 | 请求 / 响应 |
|---|---|---|---|
| `GET` | `/api/auth/wechat/status` | 需登录 | 当前账号的 `WeChatStatus`（未绑定时 `bound=false`） |
| `POST` | `/api/auth/wechat/bind` | 需登录 | Req: `{"code": "wx.login code", "push_enabled": true, "force": false}` → `200`: `WeChatStatus`。`code` 无效返回 `400`；该 `openid` 已绑定其他账号返回 `409`（`force=true` 时把绑定转移到当前账号）；微信上游失败返回 `502`；服务端未配置返回 `503` |
| `PATCH` | `/api/auth/wechat/bind` | 需登录 | Req: `{"push_enabled": false}` → `200`: `WeChatStatus`；未绑定返回 `404` |
| `PUT` | `/api/auth/wechat/push` | 需登录 | 小程序在用户授权后发送 `{"push_enabled": true, "code": "wx.login code"}`，只接受与绑定微信一致的身份（不符返回 `409`）。暂停只需 `{"push_enabled": false}`。返回 `WeChatStatus`，不代表剩余订阅次数。 |
| `DELETE` | `/api/auth/wechat/bind` | 需登录 | 解绑微信（幂等）→ `{"ok": true, "bound": false}` |
| `POST` | `/api/auth/wechat/login` | **公开** | Req: `{"code": "wx.login code"}` → `200`: `{"token", "user", "expires_at_ms", "wechat": WeChatStatus}`；`openid` 未绑定账号返回 `404`；`code` 无效返回 `400`；上游失败 `502`；未配置 `503` |
| `POST` | `/api/auth/wechat/test` | 需登录 | Req: `{"device_id": "ecg-01"}`（可选，省略则用模拟数据）→ `200`: `{"ok", "errcode", "errmsg", "status_code", "latency_ms", "error"}`。要求已启用推送（否则 `503`）、当前账号已绑定（否则 `404`）、对 `device_id` 至少为 `viewer`（否则 `403`） |

**与告警规则（`alarm_rules`）的联动**：
- 规则触发 / 恢复时，除了按 `channel_ids` 推送通用 HTTP 通道外，还会独立向**设备拥有者及全部共享成员中已绑定微信且 `push_enabled=true`** 的账号发送订阅消息；**即使 `channel_ids=[]` 也会推送**。
- 同样受规则的 `cooldown_s` 冷却与 `notify_on_recover` 恢复通知约束；设备 RBAC（`owner_user_id` + `device_members`）决定收件人，无权限账号不会收到。
- 每次真实推送写入 `notify_logs`：`channel_id=0`、`channel_name="微信订阅消息"`，可通过 `GET /api/notify-logs` 查询；同时更新 `wechat_bindings.last_push_*`（见 `WeChatStatus`）。
- 订阅消息是**一次性订阅**：用户每授权一次只能接收一条。若用户未订阅或次数已用完，微信返回 `errcode=43101`，推送记录为失败（`ok=false`，`error` 中保留 `43101`），需要用户在小程序内重新点击订阅授权。

**小程序接入说明**：
- 账号角色：绑定到 `manager` 角色即可调用 `PUT /api/devices/{id}/config`、`POST /api/events/{id}/ack`、`POST /api/devices/{id}/cmd` 以及规则管理（`POST/PUT/DELETE /api/devices/{id}/rules`）；`viewer` 仅可只读查看（实时 / 历史 / 回放 / CSV）。
- WebSocket：`wss://<domain>/ws/devices/{device_id}?token=<jwt>`，需解析 `snapshot`、`ecg`、`telemetry`、`event` 消息（另可能收到 `backfill_progress`、`cmd_update`、`config_shadow`）。

---

## 3. 设备管理、家人共享与临时只读链接

### 3.1 动态设备创建与 6 位配对码下发（TCP 网关实时动态校验 DB）
TCP `:9000` 收到 `HELLO(id, token)` 时实时校验数据库 `devices` 表（或可选的 `.env` 白名单）中的 `device_id + device_token`，新增设备无需重启后端即可立即连入。

新设备首次接入、换板、修改华为云凭据或轮换接入密钥时，设备在开机时按住 `KEY1 + KEY2` 进入配对模式，发送 `PAIR_REQ` 并显示云端返回的 6 位配对码（详见 [PROTOCOL.md](./PROTOCOL.md) 4.7）。Web 端凭配对码下发 `PAIR_CFG`，设备写入 `'P4'` EEPROM 并回复 `PAIR_ACK` 后才在云端落库，因此设备超时 / EEPROM 失败不会产生僵尸设备。

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `GET` | `/api/devices` | 登录 | 返回**当前用户有权限的**设备列表 `{"devices": [DeviceSnapshot, ...]}`（每个快照含 `my_role`: `"owner"|"manager"|"viewer"`、`owner_username`、`iotda_configured`） |
| `POST` | `/api/devices` | 登录 | **添加新设备**并自动绑定当前用户为 `owner`。Req: `{"bed_name": "客厅监护", "device_id": "ecg-01"(可选，留空自动生成), "patient_note": "父亲"(可选), "pair_code": "482915"(可选), "iotda_host": "", "iotda_port": 1883, "iotda_device_id": "", "iotda_secret": ""}` → `201`: `{"device": DeviceSnapshot, "device_token": "随机32位密钥"}`。<br>**提供 `pair_code` 时**：先校验参数与设备 ID 唯一性，生成 `device_token`，通过 `PAIR_CFG` 下发配置并等待设备 `PAIR_ACK(ok=true)`，成功后才写库并注册会话；设备拒绝返回 `422`、超时返回 `504`、断连返回 `409`，均不会创建设备记录。<br>**不提供 `pair_code` 时**：仅创建云端设备记录（兼容 `mock_device.py` 与离线预配置），华为云字段同样保存。 |
| `POST` | `/api/devices/{device_id}/pair` | `owner` | 对**已有设备**重新配对 / 更新下发配置（换板、改华为云凭据、可选轮换 token）。Req: `{"pair_code": "482915", "iotda_host"?: "...", "iotda_port"?: 1883, "iotda_device_id"?: "...", "iotda_secret"?: "...", "rotate_token"?: false}` → `200`: `{"device": DeviceSnapshot, "pairing": {"ok": true, "code": "482915", "message": "saved"}}`。未传的华为云字段沿用数据库当前值；传空字符串显式关闭华为云。`rotate_token=true` 时生成新 `device_token` 并随 `PAIR_CFG` 下发，旧 token 立即失效。 |
| `GET` | `/api/devices/{device_id}` | `viewer+` | 单床完整 `DeviceSnapshot`（含 `active_events`、`my_role`、`iotda_configured`；**不含** `device_token` / `iotda_secret`） |
| `PATCH` | `/api/devices/{device_id}` | `manager+`（华为云字段仅 `owner`） | 修改 `bed_name`、`patient_note` → 返回 `DeviceSnapshot`。`owner` 还可保存 `iotda_host`、`iotda_port`、`iotda_device_id`、`iotda_secret`；PATCH 只更新云端存储，**需设备进入配对模式重新下发才会在板端生效**。 |
| `DELETE` | `/api/devices/{device_id}` | `owner` | 删除/解绑设备（断开其 TCP 连接并清理成员与分享链接）→ `{"ok": true}` |
| `GET` | `/api/devices/{device_id}/credentials` | `owner` | 查看设备接入凭证 `{"device_id", "device_token", "tcp_port": 9000, "iotda_host", "iotda_port", "iotda_device_id", "iotda_secret", "iotda_configured"}`。`device_token` 与 `iotda_secret` **绝不出现在 DeviceSnapshot、WebSocket 快照或分享链接中**。 |
| `POST` | `/api/devices/{device_id}/rotate-token` | `owner` | 重置设备 TCP 密钥 → `{"device_id", "device_token"}`（仅改云端记录；板端 `'P4'` 记录需通过 `/pair` 重新下发） |

### 3.2 家人权限共享（Members）
| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `GET` | `/api/devices/{device_id}/members` | `manager+` | 返回成员列表 `{"members": [{"user_id", "username", "display_name", "role", "created_at_ms"}]}` |
| `POST` | `/api/devices/{device_id}/members` | `owner` | 共享给另一个已注册账号。Req: `{"username": "bob", "role": "viewer"|"manager"}` → `201` 成员对象（账号不存在返 `404`，已是成员返 `409`） |
| `PATCH` | `/api/devices/{device_id}/members/{user_id}` | `owner` | 修改成员角色：Req `{"role": "viewer"|"manager"}` → `200` 成员对象 |
| `DELETE` | `/api/devices/{device_id}/members/{user_id}` | `owner` 或本人退出 | 移除共享成员（不可移除 `owner`）→ `{"ok": true}` |

### 3.3 临时看数据链接（Share Links，单床严格只读）
| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `GET` | `/api/devices/{device_id}/shares` | `manager+` | 列表 `{"shares": [ShareLinkItem, ...]}` |
| `POST` | `/api/devices/{device_id}/shares` | `manager+` | 生成临时链接。Req: `{"label": "王医生复诊", "ttl_hours": 24}`（`ttl_hours`: `1`/`24`/`168`/`720` 或 `null` 表示永久）→ `201`: `ShareLinkItem` |
| `DELETE` | `/api/devices/{device_id}/shares/{share_id}` | `manager+` | 立即吊销分享链接 → `{"ok": true}` |
| `GET` | `/api/share/{share_token}` | **公开（凭 share_token）** | 校验链接有效/未过期/未吊销（否则 `404`/`410`），递增访问计数，返回 `{"share": {"label", "expires_at_ms", "device_id"}, "device": DeviceSnapshot, "active_events": [...]}`（脱敏：不含 `config_shadow` / `device_token` / `iotda_secret`，仅保留 `iotda_configured` 布尔摘要） |
| `GET` | `/api/share/{share_token}/vitals` | 公开（凭 token） | 只读查询该单床历史 vitals（同 `/api/devices/{id}/vitals`） |
| `GET` | `/api/share/{share_token}/events` | 公开（凭 token） | 只读查询该单床事件列表 |
| `GET` | `/api/share/{share_token}/events/{event_id}/replay` | 公开（凭 token） | 只读查询该单床指定事件回放（越权访问其他设备事件返 `404`） |
| `WS` | `/ws/share/{share_token}` | 公开（凭 token） | 单床只读实时流，消息格式与 `/ws/devices/{id}` 相同（仅推送 `snapshot`/`ecg`/`telemetry`/`event`/`backfill_progress`，不推送 `cmd_update`/`config_shadow`；无效或已吊销以 `4404`/`4410` 关闭） |

`ShareLinkItem`:
```json
{
  "id": 3,
  "device_id": "ecg-01",
  "token": "shr_9a8f7c6b5d4e3f2a1b0c",
  "label": "王医生复诊",
  "created_by": "alice",
  "created_at_ms": 1796372400000,
  "expires_at_ms": 1796458800000,
  "revoked": false,
  "view_count": 4,
  "last_viewed_at_ms": 1796379000000
}
```

---

## 4. 通知推送规则（设备事件直接转发 + 离线守卫）

> **临床与环境告警全部由 STM32 端侧本地判定。** 云端不复核心率、心律、导联或温湿度指标；即使设备持续上报 `hr=155`、`hr=40` 或 `rhythm=5/sqi=5` 的 `ECG_LIVE` 帧，只要设备没有上报对应 `EVENT`，云端就**不会**生成 `tachy` / `brady` / `lead_off` 事件。心率 / 温湿度 / 跌倒阈值请在「设备管理 → 采集配置」中修改并下发，由设备端生效；本规则只配置“收到设备事件或设备离线时如何对外推送”。

### 4.1 规则数据结构（`AlarmRule`）
```json
{
  "id": 10,
  "device_id": "ecg-01",
  "name": "心率与心律异常推送",
  "preset_key": "hr_rhythm",
  "enabled": true,
  "severity": "high",
  "trigger_type": "event",
  "event_kinds": ["tachy", "brady", "arrhythmia"],
  "offline_s": null,
  "cooldown_s": 120,
  "notify_on_recover": true,
  "title_template": "【#BED_NAME#】#RULE_NAME#",
  "message_template": "#TIME# 设备上报 #KIND#（#STATE#），心率 #HR# bpm，姿态 #POSTURE#。",
  "channel_ids": [1, 2],
  "created_at_ms": 1796372400000,
  "updated_at_ms": 1796372400000
}
```

- `trigger_type`：
  - `"event"`：监听设备上报事件。`event_kinds` 为非空数组，每项属于 `sos`, `fall`, `tachy`, `brady`, `arrhythmia`, `lead_off`, `symptom`, `env_temp`, `env_humi`, `env_pressure`。`offline_s` 为 `null`。
  - `"offline"`：设备离线守卫。`offline_s` 为正整数秒（默认 `60`），`event_kinds` 为空数组。
- **触发机制**：
  - **设备上报事件**：仅在收到 `EVENT`（`state="on"`，瞬时事件如 `symptom` 同样）时，匹配 `enabled=true` 且 `kind ∈ event_kinds` 的规则；距上次触发超过 `cooldown_s` 时渲染模板并推送到 `channel_ids`。**规则绝不写入第二条 `source="rule"` 事件** —— 设备上报的 `source="edge"` 事件是唯一事实来源。
  - **事件恢复**：收到同 `event_uid` 的 `EVENT(state="off")` 时，若规则 `notify_on_recover=true` 且此前已为该事件推送过触发通知，则推送 `#STATE#=恢复`。
  - **离线守卫**：仅在 1 Hz 心跳上评估。设备离线且 `offline_s_actual >= offline_s` 时触发一次：写入一条 `kind="offline"`、`source="offline"` 的连接性事件并推送通知（受 `cooldown_s` 约束）；设备重新上线（`HELLO` 或心跳发现恢复）时自动关闭该事件，`notify_on_recover=true` 时推送恢复通知。服务重启后由 `restore_active_events()` 接管仍处于激活中的离线事件。
- **模板变量**（规则 `title_template` / `message_template` 与通道模板通用）：`#BED_NAME#` `#DEVICE_ID#` `#PATIENT_NOTE#` `#RULE_NAME#` `#SEVERITY#` `#KIND#` `#STATE#` `#TIME#` `#TIMESTAMP#` `#HR#` `#RR#` `#SQI#` `#POSTURE#` `#MOTION#` `#TEMP#` `#HUMI#` `#PRESSURE#` `#LUX#` `#ENV_LEVEL#` `#LIGHT_STATE#` `#RHYTHM_CODE#` `#OFFLINE_S#` `#TITLE#` `#MESSAGE#`。这些值直接读取当前设备快照，触发时渲染。

### 4.2 规则预设与 CRUD 接口
| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `GET` | `/api/alarm-presets` | 登录 | 返回内置 4 套推送预设模板：`sos_fall`（SOS / 跌倒急救推送）、`hr_rhythm`（心率与心律异常推送）、`lead_env`（导联脱落与环境预警推送）、`link_offline`（设备离线守卫），前端可一键导入 |
| `GET` | `/api/devices/{device_id}/rules` | `viewer+` | 获取该设备的全部推送规则 `{"rules": [AlarmRule, ...]}` |
| `POST` | `/api/devices/{device_id}/rules` | `manager+` | 新建推送规则（可直接传入预设修改后的完整对象）→ `201`: `AlarmRule` |
| `PUT` | `/api/devices/{device_id}/rules/{rule_id}` | `manager+` | 更新推送规则（含启停开关、事件订阅 / 离线秒数、文案、绑定通道）→ `200`: `AlarmRule` |
| `DELETE` | `/api/devices/{device_id}/rules/{rule_id}` | `manager+` | 删除规则 → `{"ok": true}` |

> 旧的 `logic` / `conditions` / `duration_s` / `ignore_motion_artifact` 字段已彻底移除；请求体携带这些字段会返回 `422`。

---

## 5. 通用 HTTP 通知通道（参考哪吒探针推送模式）

通知通道归属于**当前账号**（用户配置一次自己的 Bark / 飞书 / 钉钉 / 企业微信 / Telegram / Webhook，即可被自己有 `manager+` 权限的多台设备规则复用）。

### 5.1 通道数据结构（`NotifyChannel`）
```json
{
  "id": 1,
  "owner_user_id": 1,
  "name": "家人 Bark 紧急推送",
  "preset_key": "bark",
  "enabled": true,
  "url": "https://api.day.app/YOUR_KEY/#TITLE#/#MESSAGE#?group=ECG监护",
  "request_method": "GET",
  "request_type": "json",
  "request_headers": {},
  "request_body": "",
  "verify_tls": true,
  "created_at_ms": 1796372400000,
  "updated_at_ms": 1796372400000
}
```
- `request_method`: `"GET" | "POST" | "PUT"`
- `request_type`: `"json" | "form" | "text"`（`POST`/`PUT` 时决定 `Content-Type`）

### 5.2 保留字占位符规范（`#TAG#`）
后端渲染时自动按位置做安全转义：**URL 中自动 `urllib.parse.quote`；JSON Body 中自动 JSON 字符串转义（不含外层引号）；Form/Text 直接替换**。

| 保留字 | 说明 | 保留字 | 说明 |
|---|---|---|---|
| `#TITLE#` | 规则渲染后的标题 | `#HR#` | 当前心率 bpm |
| `#MESSAGE#` | 规则渲染后的正文 | `#RR#` | R-R 间期 ms |
| `#BED_NAME#` | 床位名称 | `#SQI#` | 信号质量 0~100 |
| `#DEVICE_ID#` | 设备 ID | `#POSTURE#` | 当前体位中文标签 |
| `#PATIENT_NOTE#` | 患者备注 | `#MOTION#` | 体动强度 0~100 |
| `#RULE_NAME#` | 规则名称 | `#TEMP#` | 环境温度 °C |
| `#SEVERITY#` | 严重级别 | `#HUMI#` | 环境湿度 % |
| `#KIND#` | 事件类型（中文标签） | `#PRESSURE#` | 气压 hPa |
| `#STATE#` | `触发` 或 `恢复` | `#LUX#` | 光照强度 lx |
| `#TIME#` | 本地时间 `YYYY-MM-DD HH:mm:ss` | `#ENV_LEVEL#` | 端侧环境评级 |
| `#TIMESTAMP#` | Unix 毫秒时间戳 | `#LIGHT_STATE#` | 端侧光照状态 |
| `#RHYTHM_CODE#` | 心律代码 0~5 | `#OFFLINE_S#` | 设备离线秒数 |

### 5.3 通知通道接口
| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `GET` | `/api/notify-presets` | 登录 | 返回常用渠道快捷模板（`bark`, `wecom`, `feishu`, `dingtalk`, `telegram`, `pushplus`, `webhook`）以及完整保留字说明列表 |
| `GET` | `/api/notify-channels` | 登录 | 获取当前用户自己的通知通道列表 `{"channels": [NotifyChannel, ...]}` |
| `POST` | `/api/notify-channels` | 登录 | 创建通道 → `201`: `NotifyChannel` |
| `PUT` | `/api/notify-channels/{channel_id}` | 通道拥有者 | 更新通道 → `200`: `NotifyChannel` |
| `DELETE` | `/api/notify-channels/{channel_id}` | 通道拥有者 | 删除通道（同步从规则 `channel_ids` 中移除）→ `{"ok": true}` |
| `POST` | `/api/notify-channels/{channel_id}/test` | 通道拥有者 | 使用模拟测试数据（可传可选 `{"device_id": "..."}` 取真实设备名）立即发送一条测试 HTTP 请求，返回并记入日志：`{"ok": true, "status_code": 200, "latency_ms": 142, "response_preview": "...", "error": null}` |
| `GET` | `/api/notify-logs` | 登录 | 查询当前用户通道的最近推送记录（`?channel_id=&device_id=&limit=50`）：`{"logs": [{"id", "channel_id", "channel_name", "device_id", "rule_name", "title", "ok", "status_code", "latency_ms", "response_preview", "error", "created_at_ms"}]}` |

---

## 6. 监护核心接口

- `GET /api/health`（公开）：`{"ok": true, "ts_ms": ..., "devices_online": n, "devices_total": m}`
- `GET /api/devices/{id}/vitals`（`viewer+`）
- `GET /api/devices/{id}/events`（`viewer+`）
- `GET /api/events`（登录，自动限定为当前用户有权限的设备集合）
- `GET /api/events/{event_id}/replay`（对应设备 `viewer+`）
- `POST /api/events/{event_id}/ack`（对应设备 `manager+`；活跃 `sos` 自动下行 `CMD(sos_ack)`）
- `GET /api/devices/{id}/config`（`viewer+`）
- `PUT /api/devices/{id}/config`（`manager+`）
- `POST /api/devices/{id}/cmd`（`manager+`）
- `GET /api/devices/{id}/cmds`（`viewer+`）
- `GET /api/devices/{id}/links`（`viewer+`）
- `GET /api/devices/{id}/export.csv`（`viewer+`）
- `WS /ws/devices/{id}?token=<jwt>`（`viewer+`；消息体延续 `snapshot/ecg/telemetry/event/backfill_progress/cmd_update/config_shadow`）
- `WS /ws/ward?token=<jwt>`（登录，仅推送当前用户有权限的床位；消息体延续 `ward_snapshot/ward_ecg/ward_telemetry/ward_event`）

### 小程序的设备选择、记录与回放

- `GET /api/devices?compact=true` 仅返回当前用户有权限的设备，格式为 `{"devices":[{"device_id":"ecg-01","bed_name":"客厅监护","online":true,"my_role":"owner"}]}`。省略参数保留完整快照。
- `GET /api/devices/{id}/history?hours=1` 要求至少有查看权限。以服务端当前时间为终点，支持 1 到 24 整小时。返回 `from_ms`、`to_ms`（两端均含）、`step_ms`、`points`、`mean`、`min`、`max`、`events`、`more_events`。按时间升序分成 120 段，`points` 每段取正心率读数的平均值，缺少读数时为 `null`。整体统计按全部有效读数计算，包含离线补传。无有效读数时三个统计量均为 `null`。事件取与时段相交的最近 50 条。
- 小程序的心率趋势请求携带 `include_events=false`，服务端跳过事件查询并省略 `events` 和 `more_events`。省略参数时沿用原行为。事件卡片与 Web 一致，独立请求 `GET /api/devices/{id}/events?limit=1000`，使用服务端默认的最近 24 小时时间窗，切换心率时段不重新筛选事件。
- 登录态 `GET /api/events/{event_id}/replay` 还返回 `event`（最新 EventItem）、`bed_name` 和 `my_role`。公开分享回放保持原格式。确认事件仍由服务端校验管理权限。

### 6.1 4G 快照与历史时序

`DeviceSnapshot` 包含 `my_role`（`owner`、`manager`、`viewer` 或 `share`）和 `owner_username`。
设备离线时，已连接的浏览器仍可通过 WebSocket 收到 `online: false` 的设备快照。单床和分享流使用 `telemetry.device`，中央站使用 `ward_telemetry.devices`。

`iotda_configured`（布尔）表示该设备是否已保存完整的华为云 IoTDA 三元组（host / device_id / secret）。该字段是快照中唯一与华为云相关的信息；`iotda_secret` 与 `device_token` 只通过 `owner` 专属的 `GET /api/devices/{id}/credentials` 返回。

静音状态字段：`mute_active`（布尔）、`mute_since_ms`（本次静音开始时间，未静音为 `null`）、`mute_source`（设备上报来源，未静音为 `null`）。这些字段只由设备上报的 `mute` 事件更新；云端 `mute` 指令不会预先修改它们，也不会进入事件历史。

| `DeviceSnapshot.link` 字段 | 类型 | 说明 |
|---|---|---|
| `net` | 字符串 | 固定为 `"4g"` |
| `csq` | 整数或 `null` | 4G 信号质量，范围 0–31。未知时为 `null` |
| `delay_ms` | 整数 | 链路延迟估计，单位毫秒 |
| `loss_pct` | 数值 | 传输帧丢失百分比 |
| `gaps` | 整数 | 传输序号出现间断的次数 |
| `last_frame_ms` | 整数 | 网关最后一次收到设备帧的 Unix 毫秒时间，初始值为 0 |

历史时序中，已记录链路的 `net` 为 `"4g"`，链路信息已清除或缺失时为 `null`，CSV 对应单元格为空。`source` 为 `live` 或 `backfill`。

### 6.2 设备配置与指令

- `GET /api/devices/{id}/config` 返回配置影子 `{desired, reported, sync_state}`。`reported` 可为 `null`，`sync_state` 为 `synced`、`pending` 或 `offline`。
- `PUT /api/devices/{id}/config` 按字段更新期望配置，返回 `{config_shadow, cmd}`。可提交字段为 `thr_low`、`thr_high`、`notch_50hz`、`fs`、`fall_sens`、`temp_high`、`temp_low` 和 `humi_high`。服务端分配 `cfg_ver`，未知字段返回 `422`。在线时 `cmd` 为下发的 `set_cfg` 指令，离线时为 `null`，期望配置会在重连后同步。
- `POST /api/devices/{id}/cmd` 接收 `{op, params}`，支持 `beep`、`mute`、`unmute`、`sos_ack` 和 `set_dac`。操作参数见 [设备协议](./PROTOCOL.md)第 4.6 节。
- `mute` 的 `duration_s > 0` 表示静音指定秒数；`duration_s = 0` 表示持续静音，直到下发 `unmute` 或设备本地恢复。
- `mute` / `unmute` 为直通指令：只下发，不写 `cmd_logs`，不等待 `CMD_ACK`，也不会出现在 `GET /api/devices/{id}/cmds` 中。响应中的 `status` 为 `sent`（已转发）、`offline`（设备离线）或 `failed`（发送失败）。设备静音状态以设备上报的 `mute` 事件为准，对应 `DeviceSnapshot.mute_active`。

### 6.3 SDRAM 补传记录

`GET /api/devices/{id}/links?limit=50` 返回补传记录数组，最新记录在前。取值字段为 `id`、`device_id`、`ts_ms`、`event`、`batch_id`、`blocks`、`pending_blocks` 和 `detail`。查询参数 `limit` 范围为 1–500。

| `event` | `blocks` | `pending_blocks` | `detail` |
|---|---|---|---|
| `backfill_start` | `null` | 开始时待补传块数 | `boot_id`、`first_wall_ms` |
| `backfill_complete` | 已补传块数 | `0` | `boot_id`、`filled_from_ms`、`filled_to_ms`、`sync_pct` |

WebSocket 的 `backfill_progress` 提供实时补传进度。前端使用 `syncing` 表示正在补传，`done` 表示本次补传结束。
