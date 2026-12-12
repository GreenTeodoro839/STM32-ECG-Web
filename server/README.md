# ECG-IoT Backend (`server/`)

FastAPI + uvicorn + asyncio TCP 网关 + SQLite/MariaDB 后端，严格实现
[`PROTOCOL.md`](../PROTOCOL.md) 与 [`API_CONTRACT.md`](../API_CONTRACT.md)。

## 目录

```text
server/
├── app/
│   ├── config.py     # .env + 环境变量配置
│   ├── protocol.py   # 15B 封装头 / CRC-16-CCITT-FALSE / FrameParser / LIVE+BACKFILL 编解码
│   ├── auth.py       # 账号密码 PBKDF2 + HMAC-SHA256 Token（7 天）+ 三级设备 RBAC
│   ├── store.py      # SQLite / MySQL 同步持久化（账号/设备/成员/分享/订阅/通知）
│   ├── session.py    # boot_id 会话、动态设备、60 s 环形缓冲、事件截波、WS 广播
│   ├── rules.py      # 个人通知订阅分发器 + 内置 60 秒离线守卫（云端不做指标复核）
│   ├── notifier.py   # 通知文案组装 + 4 大推送平台（Server酱/企微/钉钉/飞书）
│   ├── gateway.py    # asyncio TCP :9000（实时 DB 鉴权、PING/PONG、CMD/ACK、热接管）
│   ├── api.py        # REST + WebSocket + CORS + CSV + 1 Hz 心跳/离线判定
│   └── main.py       # `uvicorn app.main:app`
├── tools/mock_device.py  # 4G 模拟设备（单床交互 / 多床 / 自动演示）
├── tools/remove_wifi.py  # 已有数据库升级到 4G 接口时的清理迁移
├── tests/                # pytest 单元 + 网关 + REST + WebSocket 集成测试
├── deploy/ecg.service    # systemd（/srv/apps/ecg/backend, www-data, 127.0.0.1:8010）
├── requirements.txt
├── .env.example
└── pytest.ini
```

## 快速开始

```bash
cd server
python -m venv .venv
# Windows: .venv\Scripts\activate    Linux: source .venv/bin/activate
pip install -r requirements.txt

cp .env.example .env        # 至少修改 ECG_JWT_SECRET（可选配置初始管理员）

uvicorn app.main:app --host 127.0.0.1 --port 8010
```

应用启动后会同时监听：

- 设备二进制 TCP 网关：`ECG_TCP_HOST:ECG_TCP_PORT`（默认 `0.0.0.0:9000`）
- HTTP / WebSocket：`127.0.0.1:8010`（生产由 Nginx 反代 `/api/`、`/ws/`）

**不预置/自动绑定任何设备**：`ECG_DEVICES` 默认留空（仅作为可选未认领白名单）。
用户注册/登录后通过 `POST /api/devices` 添加设备：设备开机时按住 `KEY1 + KEY2`
进入配对模式并显示 6 位配对码，Web 端输入配对码后云端把 `device_id`、接入密钥
与可选华为云 IoTDA 配置写入板子 EEPROM，设备确认后自动重启上线。新设备可立即
连接 TCP `:9000`，无需重启后端。若同时配置 `ECG_ADMIN_USER` / `ECG_ADMIN_PASS`，
首次启动仅创建该管理员账号，不会绑定设备。

SQLite 数据目录会自动创建；MariaDB 仅需先建库与账号，表结构在启动时自动创建：

```ini
ECG_DB_URL=mysql://ecg:CHANGE_ME@127.0.0.1:3306/ecg
```

## 已有数据库升级

升级已有数据库时，先用 `python -m tools.remove_wifi` 查看迁移影响范围。备份数据库并停止后端服务后，用 `python -m tools.remove_wifi --apply` 执行迁移，再运行一次不带 `--apply` 的命令核对结果。迁移读取当前 `ECG_DB_URL`，可重复运行。

迁移清理停用的链路配置和审计记录，清除过时的历史链路标签，保留监护数值及 SDRAM 补传记录。

## 测试

```bash
cd server
pytest -v
```

覆盖：CRC/粘包/断包/重同步、SQLite DAO、注册/登录/改密、三级设备 RBAC、
动态设备创建与 TCP 即时接入、家人共享、临时只读分享链接（含公开 WS）、
11 类事件个人订阅（owner/manager/viewer 各自独立）、按事件冷却与 SOS/跌倒免冷却、
内置 60 秒离线守卫（从未上线不误报/重连恢复/重启接管）、通知文案（事件时刻、
hr_trigger、无空洞占位）、4 大推送平台真实 loopback 实测（含钉钉/飞书加签、
HTTP 200 业务码失败识别、网络重试、SSRF 拦截）、微信 scope/43101 配额/跳转页、
全部 REST、CSV、TCP 网关 HELLO/PING/CMD/ACK、同 `boot_id` 4G 重连接续、
新 `boot_id` 复位、SDRAM 补发与事件截波、SOS 自动下行 `sos_ack`、
`/ws/devices/{id}` 与 `/ws/ward`（仅推送当前账号有权限的床位）。

## 模拟设备

```bash
# 单床 + 交互命令
python tools/mock_device.py -i

# 4 张不同特征的床位（正常 / 心动过速 / 心动过缓 / 心律不齐）
python tools/mock_device.py --multi 4

# 自动演示：症状 → 跌倒 → SOS → 4G 断网 3 s → 重连补传
python tools/mock_device.py --demo --duration 20
```

交互命令：

```text
normal  tachy  brady  arrhythmia  leadoff  motion  fall  sos  symptom
env_hot  offline_sdram <sec>  status  q
```

可用 `--id ecg-02 --token <device_token>` 指定设备（`device_token` 来自
`POST /api/devices` 返回值，或 `GET /api/devices/{id}/credentials`）。
`offline_sdram <sec>` 会断开 TCP、把 N 秒心电压入模拟 SDRAM，重连后实时流优先、
后台逐块发送 `ECG_BACKFILL` 并等待 `BACKFILL_ACK`。

## 部署

```bash
sudo mkdir -p /srv/apps/ecg/backend
sudo cp -r server/. /srv/apps/ecg/backend/
sudo -u www-data python3.11 -m venv /srv/apps/ecg/backend/.venv
sudo -u www-data /srv/apps/ecg/backend/.venv/bin/pip install -r /srv/apps/ecg/backend/requirements.txt
sudo cp /srv/apps/ecg/backend/.env.example /srv/apps/ecg/backend/.env   # 修改密钥
sudo cp /srv/apps/ecg/backend/deploy/ecg.service /etc/systemd/system/ecg.service
sudo systemctl daemon-reload && sudo systemctl enable --now ecg
```

> HTTP 只监听 `127.0.0.1:8010`；设备 TCP `9000` 需要在防火墙/安全组中放行。
