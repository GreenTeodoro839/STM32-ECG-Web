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
  - `/#/alerts`：个人通知订阅（11 类事件 / 冷却 / 恢复通知）与 4 大推送通道配置（Server酱 / 企微 / 钉钉 / 飞书）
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

# 通知 Webhook 安全开关（开发/内网联调可设为 true；生产建议 false）
ECG_WEBHOOK_ALLOW_PRIVATE=true
ECG_WEBHOOK_TIMEOUT=8.0

# 内置设备离线守卫：最后一次设备帧之后多少秒判定离线（默认 60）
ECG_OFFLINE_GUARD_S=60

# 配对配置下发等待设备 PAIR_ACK 的超时（秒）
ECG_PAIR_TIMEOUT_S=10.0

# 微信小程序（可选；留空即关闭绑定 / 快捷登录 / 订阅消息推送）
# AppID + AppSecret 同时配置后启用账号绑定与快捷登录；再配置模板 ID 后启用订阅消息推送
ECG_WECHAT_APPID=
ECG_WECHAT_SECRET=
ECG_WECHAT_SUBSCRIBE_TEMPLATE_ID=
# 真实事件消息点击后跳转的小程序页面（#DEVICE_ID# 会被替换，event_id 自动附加）
ECG_WECHAT_SUBSCRIBE_PAGE=pages/index/index?device_id=#DEVICE_ID#
# developer / trial / formal
ECG_WECHAT_MINIPROGRAM_STATE=formal
# 可选：模板字段 -> 语义槽位名（bed_name/event_title/event_phrase/summary/time/severity/state）
# 或旧版 #TAG# 模板字符串的 JSON 映射
# 默认 {"thing1":"bed_name","thing2":"event_title","thing3":"summary","time4":"time"}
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

| 角色 `role` | 实时/历史/回放/CSV | 确认报警 & SOS 安抚 | 改床位备注 / 配置下发 / 远程控制 | 配置自己的通知订阅 & 推送通道 | 管理家人共享成员 & 生成/吊销临时链接 | 删除设备 / 重置设备密钥 |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| `viewer`（只读查看） | ✅ | ❌ | ❌ | ✅（仅自己的订阅/通道） | ❌ | ❌ |
| `manager`（完全管理） | ✅ | ✅ | ✅ | ✅（仅自己的订阅/通道） | 仅查看成员 + 生成/吊销临时链接 | ❌ |
| `owner`（设备拥有者） | ✅ | ✅ | ✅ | ✅（仅自己的订阅/通道） | ✅（增删改成员角色） | ✅ |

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
  "scope": "urgent",
  "quota_exhausted": false,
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
- `scope`：微信订阅消息范围。`urgent`（默认）只推 5 类紧急事件（`sos` / `fall` / `tachy` / `brady` / `arrhythmia`）；`all` 推全部 11 类。
- `quota_exhausted`：微信返回 `43101`（用户未授权 / 一次性订阅次数耗尽）后置 `true`，重新授权或推送成功后清除；为 `true` 时后端不再尝试发送。
- `last_push_*`：最近一次订阅消息推送结果（`last_push_ok` / `last_push_errcode` / `last_push_error` 未推送过为 `null`）。

| 方法 | 路径 | 鉴权 | 请求 / 响应 |
|---|---|---|---|
| `GET` | `/api/auth/wechat/status` | 需登录 | 当前账号的 `WeChatStatus`（未绑定时 `bound=false`，`scope="urgent"`、`quota_exhausted=false`） |
| `POST` | `/api/auth/wechat/bind` | 需登录 | Req: `{"code": "wx.login code", "push_enabled": false, "force": false}` → `200`: `WeChatStatus`。**仅绑定不再默认开启推送**（`push_enabled` 默认 `false`，显式传 `true` 可同时开启）。`code` 无效返回 `400`；该 `openid` 已绑定其他账号返回 `409`（`force=true` 时把绑定转移到当前账号）；微信上游失败返回 `502`；服务端未配置返回 `503` |
| `PATCH` | `/api/auth/wechat/bind` | 需登录 | Req: `{"push_enabled": false}` 可免 `code` 暂停推送；传 `{"push_enabled": true}` 必须同时提供 `code`（否则 `422`，微信身份不符返回 `409`）→ `200`: `WeChatStatus`；未绑定返回 `404` |
| `PUT` | `/api/auth/wechat/push` | 需登录 | 小程序在用户授权后发送 `{"push_enabled": true, "code": "wx.login code"}`，只接受与绑定微信一致的身份（不符返回 `409`；开启时缺少 `code` 返回 `422`）。暂停只需 `{"push_enabled": false}`。返回 `WeChatStatus`，不代表剩余订阅次数。 |
| `PATCH` | `/api/auth/wechat/preferences` | 需登录 | Req: `{"scope"?: "urgent"\|"all", "push_enabled"?: bool, "code"?: "wx.login code"}`。可直接修改 `scope` 或暂停推送（`push_enabled=false`）；**开启推送**同样需要 `code`（否则 `422`）。至少提供一个字段，未绑定返回 `404` |
| `DELETE` | `/api/auth/wechat/bind` | 需登录 | 解绑微信（幂等）→ `{"ok": true, "bound": false}` |
| `POST` | `/api/auth/wechat/login` | **公开** | Req: `{"code": "wx.login code"}` → `200`: `{"token", "user", "expires_at_ms", "wechat": WeChatStatus}`；`openid` 未绑定账号返回 `404`；`code` 无效返回 `400`；上游失败 `502`；未配置 `503` |
| `POST` | `/api/auth/wechat/test` | 需登录 | Req: `{"device_id": "ecg-01"}`（可选）→ `200`: `{"ok", "errcode", "errmsg", "status_code", "latency_ms", "message_preview", "error"}`。要求服务端已配置订阅消息（否则 `503`）、当前账号已绑定（否则 `404`）、对 `device_id` 至少为 `viewer`（否则 `403`）。**测试消息固定跳转 `pages/index/index`；传入真实设备时附加 `device_id`，绝不使用 `test-device`。** |

**与个人通知订阅的联动**：
- 设备事件（以及内置 60 秒离线守卫）触发时，按该设备**每位成员自己的 `notify_subscriptions`** 决定收件人：`enabled=true` 且 `kind ∈ event_kinds`。
- 微信绑定还必须满足 `push_enabled=true`、`quota_exhausted=false`，并按绑定自身的 `scope` 过滤（`urgent` 仅 5 类紧急事件）。
- 微信**永远不发送恢复通知**；恢复通知只走该用户已启用的 Server酱/企微/钉钉/飞书通道，且仅发给“曾收到触发通知且 `notify_on_recover=true`”的成员。
- 每次真实推送写入 `notify_logs`：微信记录 `channel_id=0`、`channel_name="微信订阅消息"`、`provider="wechat"`、`event_kind`、`state`、`message_preview`，可用 `GET /api/notify-logs?channel_id=0` 查询；同时更新 `wechat_bindings.last_push_*` 与 `quota_exhausted`。
- 订阅消息是**一次性订阅**：用户每授权一次只能接收一条。微信返回 `errcode=43101` 时自动标记 `quota_exhausted=true` 并停止后续尝试，需要用户在小程序内重新点击订阅授权（`PUT /api/auth/wechat/push` 成功后清除标记）。

**小程序接入说明**：
- 账号角色：绑定到 `manager` 角色即可调用 `PUT /api/devices/{id}/config`、`POST /api/events/{id}/ack`、`POST /api/devices/{id}/cmd`；`viewer` 仅可只读查看（实时 / 历史 / 回放 / CSV），但**每个成员（含 viewer）都可以读写自己的通知订阅**（`GET/PUT /api/devices/{id}/notify-settings`）与自己的推送通道。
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
| `DELETE` | `/api/devices/{device_id}` | `owner` | 删除/解绑设备（断开其 TCP 连接并清理成员、通知订阅与分享链接）→ `{"ok": true}` |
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

## 4. 个人通知订阅（11 类事件 + 内置 60 秒离线守卫）

> **临床与环境告警全部由 STM32 端侧本地判定。** 云端不复核心率、心律、导联或温湿度指标；即使设备持续上报 `hr=155`、`hr=40` 或 `rhythm=5/sqi=5` 的 `ECG_LIVE` 帧，只要设备没有上报对应 `EVENT`，云端就**不会**生成 `tachy` / `brady` / `lead_off` 事件。阈值请通过 `PUT /api/devices/{id}/config` 下发到设备端生效。旧的“每设备告警规则（`alarm_rules`）”、`/api/alarm-presets`、`/api/devices/{id}/rules*` 与 `/api/notify-presets` 已**彻底删除**（访问返回 `404`）。

### 4.1 事件类型与中文标签

| `kind` | 中文标签 | 微信 `phrase` | 分类 |
|---|---|---|---|
| `sos` | SOS 紧急呼叫 | 紧急呼叫 | 紧急（免冷却） |
| `fall` | 跌倒告警 | 跌倒告警 | 紧急（免冷却） |
| `tachy` | 心动过速 | 心动过速 | 紧急 |
| `brady` | 心动过缓 | 心动过缓 | 紧急 |
| `arrhythmia` | 心律不齐 | 心律不齐 | 紧急 |
| `lead_off` | 导联脱落 | 导联脱落 | 日常 |
| `offline` | 设备离线 | 设备离线 | 日常 |
| `symptom` | 患者症状打标 | 症状记录 | 日常 |
| `env_temp` | 环境温度异常 | 温度异常 | 日常 |
| `env_humi` | 环境湿度异常 | 湿度异常 | 日常 |
| `env_pressure` | 气压骤变预警 | 气压异常 | 日常 |

`URGENT_EVENT_KINDS = ("sos","fall","tachy","brady","arrhythmia")`；`NO_COOLDOWN_KINDS = {"sos","fall"}`。

> **端侧 AI 室性早搏（PVC）**：设备端 AI 单拍分类检出频发室性早搏时仍上报 `kind="arrhythmia"`，`title="端侧 AI：频发室性早搏（PVC）"`，`meta.source="ai"`，并带 `ai_model` / `ai_class` / `confidence` / `infer_ms` / `rr_prev_ms` / `rr_next_ms` / `ectopic_beats` / `window_beats`（R-R 初筛事件 `title="端侧初筛心律不齐"`、`meta` 无 `source`）。服务端据此把该事件的 `EventItem.label` 派生为 `室性早搏（AI）`，微信 `phrase` 派生为 `室性早搏`，推送标题/正文也按室性早搏描述；订阅分类与 `kind` 仍为 `arrhythmia`（Web 通知设置显示为「心律不齐 / 室早」）。`GET /api/events/{id}/replay` 的 `label` 按同样规则派生，并附带 `title`。

### 4.2 订阅数据结构（`NotifySubscription`）
```json
{
  "device_id": "ecg-01",
  "enabled": true,
  "event_kinds": ["sos", "fall", "tachy", "brady", "arrhythmia", "lead_off", "offline", "symptom", "env_temp", "env_humi", "env_pressure"],
  "cooldown_s": 300,
  "notify_on_recover": false,
  "offline_threshold_s": 60,
  "updated_at_ms": 1796372400000
}
```
- **每位成员独立配置**：`owner`、`manager`、`viewer` 各自一行（`UNIQUE(user_id, device_id)`），互不覆盖，也不会因为角色不同而 422。
- 默认值：11 类全部开启、`enabled=true`、`cooldown_s=300`、`notify_on_recover=false`、`offline_threshold_s=60`（来自 `ECG_OFFLINE_GUARD_S`，只读展示）。
- `event_kinds` 只能包含上表 11 项；`cooldown_s` 只能是 `60` / `300` / `900`（否则 `422`）。允许空数组（配合 `enabled=false` 表示整体暂停）。
- 冷却按 `(user, kind)` 独立计时；`sos` / `fall` **永不冷却**。
- **测试/演示旁路**：服务端 `.env` 设置 `ECG_NOTIFY_BYPASS_COOLDOWN=true`（默认 `false`）后，后端分发时跳过所有订阅的冷却检查，重复上报同类事件会立即再次推送，无需改动前端；该开关只绕过服务端 `cooldown_s`，不绕过微信一次性订阅配额（微信仍可能返回 `43101`）。生产环境请保持 `false`。
- 成员被移除或设备被删除时，对应的订阅记录同步清理。

### 4.3 订阅接口
| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `GET` | `/api/devices/{device_id}/notify-settings` | `viewer+` | 返回**当前账号**在该设备的订阅；没有保存过时返回默认对象（`updated_at_ms=0`） |
| `PUT` | `/api/devices/{device_id}/notify-settings` | `viewer+` | 整体更新当前账号的订阅：`{"enabled", "event_kinds", "cooldown_s", "notify_on_recover"}` → `200`: `NotifySubscription` |

### 4.4 触发、恢复与内置离线守卫
- **端侧事件**：设备上报 `EVENT(state="on")` 后，事件落库为唯一事实来源；后端遍历该设备的 owner + 全部成员，按各自订阅过滤 `enabled` / `event_kinds`，再校验 `(user, kind)` 冷却（`sos`/`fall` 跳过），最后路由到该用户已启用的第三方通道与微信绑定。
- **恢复通知**：收到同一 `event_uid` 的 `EVENT(state="off")` 时，只向“曾收到该事件触发通知”且订阅 `notify_on_recover=true` 的成员发送，并且**只走非微信通道**（Server酱 / 企微 / 钉钉 / 飞书）。
- **内置离线守卫**（不再需要配置规则）：
  - 1 Hz 心跳评估：设备**曾经上线过**（`last_frame_ms > 0`）且当前离线、离线时长 ≥ `ECG_OFFLINE_GUARD_S`（默认 60 秒）时，写入一条 `kind="offline"`、`source="offline"`、`severity="warn"` 的连接性事件，广播 WS 并按个人订阅分发通知。
  - **从未上线的新设备绝不触发离线告警。**
  - 重连时立即关闭该事件，并按 `notify_on_recover` 分发恢复通知（携带真实离线时长；微信不参与）。
  - 服务重启后自动接管未关闭的 `source="offline"` 事件，不会重复写入。

### 4.5 消息文案规范
- 时间始终使用**事件发生时刻**（触发用 `t_start_ms`，恢复用 `t_end_ms`），格式 `YYYY-MM-DD HH:mm:ss`；离线类正文使用 `HH:mm:ss`。
- 心率优先取事件的 `hr_trigger`（`>0`），其次取快照中有效 `hr`（`>0`）；无有效心率时直接省略，绝不输出 `0 bpm` 或空洞占位。
- 患者备注为空时省略；温湿度/气压/SQI 为 `None`（或 SQI=0）时省略；环境评级输出中文（舒适 / 预警 / 异常），严重级别、光照状态也只输出中文标签。
- 按事件类型定制干净文案（触发与恢复完全独立），包括：
  - SOS：`患者触发紧急求助，请立即确认安全`；
  - 跌倒：含 `冲击强度 x g` 与 `请立即确认患者安全`；
  - 心动过速/过缓/心律不齐：触发心率 + 上限/下限 + 姿态 + 信号质量；
  - 导联脱落：`电极接触中断，当前无有效心电信号，请检查贴片`；
  - 症状：`患者记录：...`；
  - 环境：仅列有值的环境读数与中文评级；
  - 离线：`设备已离线超过 X，请检查供电与 4G 信号`；恢复：`已重新上线（本次离线约 X）`（绝不再提示检查供电）。
- 微信 `summary` 动态裁剪到 **≤20 字**，四类第三方格式（`text` / `markdown` / `wecom_markdown` / `feishu_card`）由同一份消息生成：
  - 飞书卡片：红色 = 紧急、橙色 = 日常、绿色 = 恢复/测试；
  - 企微 Markdown：`<font color="warning|info|comment">` 高亮紧急/日常/恢复。

---

## 5. 第三方通知通道（4 大内置平台）

通知通道归属于**当前账号**，可在自己所有有权限的设备上复用。平台固定为 `serverchan` / `wecom` / `dingtalk` / `feishu`。

### 5.1 通道数据结构（`NotifyChannel`）
```json
{
  "id": 1,
  "owner_user_id": 1,
  "provider": "dingtalk",
  "name": "家人钉钉紧急推送",
  "target": "https://oapi.dingtalk.com/robot/send?access_token=YOUR_TOKEN",
  "secret": "SEC...",
  "has_secret": true,
  "scope": "urgent",
  "enabled": true,
  "created_at_ms": 1796372400000,
  "updated_at_ms": 1796372400000
}
```
- `provider`：`"serverchan" | "wecom" | "dingtalk" | "feishu"`。
- `scope`：`"urgent"` 只接收 5 类紧急事件；`"all"`（默认）接收全部 11 类。
- `target`：
  - `serverchan`：可直接填 SendKey（`SCT...` → `https://sctapi.ftqq.com/{key}.send`；`sctp{uid}t...` → `https://{uid}.push.ft07.com/send/{key}.send`），也可填完整 `http(s)://` URL（自建/测试）。
  - `wecom` / `dingtalk` / `feishu`：必须是 `http(s)://` 群机器人 Webhook URL。
- `secret`：钉钉/飞书加签密钥，可空；**永不写入通知日志**。
- 发送使用进程内长生命周期 `httpx.AsyncClient`；网络异常或 HTTP 5xx 自动重试 1 次（0.3 s 退避）；每次发送都做 URL/SSRF 校验（受 `ECG_WEBHOOK_ALLOW_PRIVATE` 约束）。

### 5.2 各平台请求格式
| `provider` | 请求 | 成功判定 |
|---|---|---|
| `serverchan` | `POST JSON {"title", "desp"}`（`desp` 为 Markdown） | HTTP 2xx 且响应 `code`/`errno` 为 0 或不存在 |
| `wecom` | `POST JSON {"msgtype":"markdown","markdown":{"content"}}` | HTTP 2xx 且 `errcode == 0` |
| `dingtalk` | `POST JSON {"msgtype":"markdown","markdown":{"title":"心迹监护 · ...","text"}}`；`secret` 非空时按官方算法附加 `timestamp`（毫秒）+ `sign`（HMAC-SHA256/base64） | HTTP 2xx 且 `errcode == 0` |
| `feishu` | `POST JSON {"msg_type":"interactive","card":...}`；`secret` 非空时附加 `timestamp`（秒字符串）+ `sign`（`HMAC-SHA256(f"{timestamp}\n{secret}", b"")` 后 base64） | HTTP 2xx 且 `code`/`StatusCode` 为 0 或不存在 |

> **HTTP 200 也可能是业务失败**：上述业务码非 0 时 `ok=false`，`error` 中保留平台返回码与消息。

### 5.3 通知通道接口
| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `GET` | `/api/notify-channels` | 登录 | `{"wechat": WeChatStatus, "channels": [NotifyChannel, ...]}`（只返回当前账号自己的通道） |
| `POST` | `/api/notify-channels` | 登录 | Req: `{"provider", "name", "target", "secret", "scope", "enabled"}` → `201`: `NotifyChannel`；`target` 按平台校验（失败 `422`） |
| `PUT` | `/api/notify-channels/{channel_id}` | 通道拥有者 | 同上 → `200`: `NotifyChannel`；非拥有者 `403` |
| `DELETE` | `/api/notify-channels/{channel_id}` | 通道拥有者 | 删除通道 → `{"ok": true}` |
| `POST` | `/api/notify-channels/{channel_id}/test` | 通道拥有者 | Req 可选 `{"device_id": "..."}`（取真实床位名，需 `viewer+`）→ `200`: `{"ok", "status_code", "latency_ms", "response_preview", "message_preview", "error"}`，并写入 `notify_logs` |
| `GET` | `/api/notify-logs` | 登录 | 查询当前账号的最近推送记录（`?channel_id=&device_id=&limit=50`；`channel_id=0` 只看微信）：`{"logs": [{"id", "channel_id", "channel_name", "provider", "device_id", "event_kind", "state", "title", "message_preview", "ok", "status_code", "latency_ms", "response_preview", "error", "created_at_ms"}]}` |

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
