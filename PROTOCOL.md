# ECG-IoT 设备端与云端通信协议规范（PROTOCOL v1）

> 适用对象：STM32F429IGT6 固件开发、云端 TCP 网关、模拟设备联调。  
> 核心架构：**端侧边缘智能 + L610 4G 蜂窝链路 + 32 MB SDRAM 断网续传 + 24C02 配置影子**。

---

## 1. 硬件与传输前提

| 模块 | 接口 / 引脚 | 作用 |
|---|---|---|
| 主控 | STM32F429IGT6（180 MHz, FPU, DSP） | 本地滤波、R 波/心律初筛、姿态/跌倒解算、环境评估、4G 连接管理 |
| 4G 链路 | 广和通 **L610**（`USART1`: `PA9` TX / `PA10` RX） | `AT+MIPOPEN` + `AT+MIPSEND` 原始二进制发送，`AT+GTSET="IPRFMT",0` 接收下行 |
| 断网缓存 | 板载 **W9825G6KH-6 32 MB SDRAM**（FMC） | 环形块缓存，250 Hz × 2 B = 500 B/s 可存约 18 小时波形 |
| 参数落盘 | 板载 **24C02 EEPROM**（`I2C2`） | 掉电持久化服务端下发的配置及 `cfg_ver`（带 CRC 校验） |
| 传感器（端侧处理） | `MPU6050`（6轴IMU）、`AHT10`（温湿度）、`BMP280`（气压）、`AP3216C`（光照/接近） | **严禁上传原始寄存器 Raw Data**，全部在 STM32 本地解算后上报物理量与语义结论 |
| 人机交互 | `KEY1/KEY2`（`PG6/PG7`）、蜂鸣器（`PB15`）、LED1-4、ST7789 LCD | 长按 SOS 急呼、短按症状打标、本地声光报警与云端安抚回执 |

### 传输规则
- 云端 TCP 网关监听 `0.0.0.0:9000`（公网地址见部署配置）。
- L610 使用 TCP 传输本协议的二进制帧。
- 所有多字节数值字段一律使用 **小端序（Little-Endian）**。
- UTF-8 编码用于所有 JSON 负载。

---

## 2. 统一二进制帧封装（Envelope）

每一帧由 **15 字节帧头 + 变长负载 + 2 字节 CRC16** 组成：

```text
 0      2     3      4       5        7         11        15             15+len   17+len
+------+-----+------+-------+--------+---------+---------+--------------+--------+
|magic | ver | type | flags |  len   |   seq   | tick_ms |   payload    | crc16  |
| 2B   | 1B  |  1B  |  1B   | 2B u16 | 4B u32  | 4B u32  |    len B     | 2B u16 |
+------+-----+------+-------+--------+---------+---------+--------------+--------+
```

### C 语言结构体定义

```c
#pragma pack(push, 1)
typedef struct {
    uint8_t  magic[2];   // 固定 0xAA, 0x55
    uint8_t  ver;        // 固定 1
    uint8_t  type;       // 帧类型，见第 3 节
    uint8_t  flags;      // 保留标志位，固定为 0
    uint16_t len;        // payload 字节长度（0..4096）
    uint32_t seq;        // 传输层帧序号（每次开机从 0 单调递增）
    uint32_t tick_ms;    // 组帧时刻的 HAL_GetTick()（ms）
} ecg_proto_hdr_t;       // 15 字节
#pragma pack(pop)
```

### CRC-16 校验算法
- 算法：**CRC-16/CCITT-FALSE**（多项式 `0x1021`，初始值 `0xFFFF`，无输入/输出反转，异或输出 `0x0000`）。
- 校验范围：从 `magic[0]` 到 `payload[len - 1]` 共 `15 + len` 字节。
- 校验值按小端序追加在帧尾（2 字节）。
- **解析容错规则**：
  - 按字节流搜索 `0xAA 0x55`；
  - 若 `ver != 1`、`type` 非法或 `len > 4096`，丢弃 1 字节重新同步；
  - 收齐 `17 + len` 字节后校验 CRC16；若失败，记录校验错误计数并丢弃首字节 `0xAA` 继续重同步，绝不将损坏数据送入波形或状态机。

---

## 3. 帧类型定义

| Type | 名称 | 方向 | 负载格式 | 频率 | 说明 |
|---|---|---|---|---|---|
| `0x01` | `HELLO` | 设备 → 云 | UTF-8 JSON | 每次建连或重连 | 设备鉴权、能力声明、上报 `boot_id` 与当前 `cfg_ver` |
| `0x81` | `HELLO_ACK` | 云 → 设备 | UTF-8 JSON | 响应 HELLO | 鉴权结果、服务器校时时间戳、云端最新 `cfg_ver` |
| `0x02` | `PING` | 设备 → 云 | 0 字节 | 每 2 s（空闲或周期） | 应用层保活与链路健康检测 |
| `0x82` | `PONG` | 云 → 设备 | 0 字节 | 立即回复 PING | 回显同 `seq` 与 `tick_ms`，设备据此计算 RTT 与断网超时 |
| `0x10` | `ECG_LIVE` | 设备 → 云 | 二进制 | 每 200 ms（5 帧/s） | 实时心电波形 + 端侧 HR/RR/SQI/心律码/标志位 |
| `0x11` | `ECG_BACKFILL` | 设备 → 云 | 二进制 | 断网恢复后空闲穿插 | SDRAM 缓存的历史心电块，含原始 `orig_tick_ms` 与剩余块数 |
| `0x91` | `BACKFILL_ACK` | 云 → 设备 | UTF-8 JSON | 响应 BACKFILL | 确认 `batch_id` 已持久化入库，设备收到后推进 SDRAM 读指针 |
| `0x12` | `TELEMETRY` | 设备 → 云 | UTF-8 JSON | 每 1 s | 端侧解算后的姿态、体动、温湿度、气压、光照、链路与 SDRAM 水位 |
| `0x13` | `EVENT` | 设备 → 云 | UTF-8 JSON | 边沿/状态变化触发 | 端侧识别的告警与事件（SOS/跌倒/心律/症状/环境/静音状态） |
| `0x83` | `CMD` | 云 → 设备 | UTF-8 JSON | 按需下发 | 远程配置下发、SOS 确认安抚、远程蜂鸣/静音/取消静音、DAC 自测 |
| `0x03` | `CMD_ACK` | 设备 → 云 | UTF-8 JSON | 响应 CMD | 执行结果、最新 `cfg_ver`、是否已写入 24C02 EEPROM |
| `0x04` | `PAIR_REQ` | 设备 → 云 | UTF-8 JSON | 配对模式下每次建连 | 未鉴权配对请求，上报硬件 UID 与固件版本 |
| `0x84` | `PAIR_CODE` | 云 → 设备 | UTF-8 JSON | 响应 PAIR_REQ | 下发 6 位配对码及有效期（秒） |
| `0x85` | `PAIR_CFG` | 云 → 设备 | UTF-8 JSON | Web 端配对操作触发 | 下发 `device_id`、`token` 与可选华为云 IoTDA 凭据 |
| `0x05` | `PAIR_ACK` | 设备 → 云 | UTF-8 JSON | 响应 PAIR_CFG | 24C02 `'P4'` EEPROM 写入结果 |

---

## 4. 各帧负载详细规范

### 4.1 `HELLO (0x01)` 与 `HELLO_ACK (0x81)`

建连后 **5 秒内** 设备必须发送 `HELLO`。鉴权失败或超时，云端直接关闭 TCP 连接。

**HELLO JSON：**
```json
{
  "id": "ecg-01",
  "token": "device-secret-token",
  "boot_id": "boot-a3f19c02",
  "net": "4g",
  "fs": 250,
  "n": 50,
  "fw": "2.0.0",
  "cfg_ver": 1,
  "sdram_pending_blocks": 0,
  "cap": ["ecg", "imu", "env", "sos", "sdram", "4g", "cmd", "eeprom"]
}
```
- `net` 可省略，提供时必须为 `"4g"`。
- `boot_id`：STM32 每次上电生成一次（如基于芯片 UID + 硬件 RNG/启动计数），只要未重启，4G 断网重连均保持不变。
- 云端发现 `boot_id` 未变时，**保留原有会话时间轴与活跃告警状态，接续监护**；若 `boot_id` 改变则按新开机重置会话。

**HELLO_ACK JSON：**
```json
{
  "ok": true,
  "server_ts_ms": 1796372400123,
  "cfg_ver": 3,
  "resume_block_seq": 1024
}
```
- 云端发现设备 `cfg_ver < desired_cfg_ver` 时，在 `HELLO_ACK` 之后立即紧跟下发一条 `CMD(set_cfg)` 自动同步配置。

---

### 4.2 `ECG_LIVE (0x10)`（高频实时心电）

```c
#pragma pack(push, 1)
typedef struct {
    uint32_t block_seq;    // 连续 ECG 块序号（开机从 0 起每 n 点 +1，断网存入 SDRAM 时同样连续递增）
    uint8_t  hr;           // 端侧计算心率 bpm，0 表示无效
    uint8_t  rhythm_code;  // 端侧心律判定：0=UNKNOWN, 1=NORMAL, 2=TACHY, 3=BRADY, 4=ARRHYTHMIA, 5=LEAD_OFF
    uint8_t  sqi;          // 端侧信号质量指数 0..100
    uint8_t  ecg_flags;    // 见下表
    uint16_t rr_ms;        // 最近一次 R-R 间期（ms），0 表示无效
    uint16_t beat_count;   // 累计检出心搏数（uint16 回绕）
    uint16_t sample_count; // 紧随其后的 uint16 采样点数（通常为 50）
    // uint16_t samples[sample_count]; // ADC 原始标度 0..4095 对应 0..3.3V（经本地滤波/或按开关输出）
} ecg_live_payload_t;      // 14 + 2 * sample_count 字节
#pragma pack(pop)
```

**`ecg_flags` 位定义：**

| Bit | 掩码 | 含义 |
|---|---|---|
| bit0 | `0x01` | 无有效心率 / 尚未锁定 R 波 |
| bit1 | `0x02` | 设备本地报警激活中（蜂鸣/LED） |
| bit2 | `0x04` | 50 Hz IIR 数字陷波器已开启 |
| bit3 | `0x08` | DAC 自测波形模式 |
| bit4 | `0x10` | **体动伪影干扰中**（MPU6050 检测到剧烈晃动，提示心率仅供参考并抑制误报） |
| bit5 | `0x20` | **SOS 紧急呼叫激活中** |
| bit6 | `0x40` | SDRAM 存在待补发的历史数据块 |
| bit7 | `0x80` | 保留，置 0 |

---

### 4.3 `ECG_BACKFILL (0x11)` 与 `BACKFILL_ACK (0x91)`（SDRAM 断点续传）

```c
#pragma pack(push, 1)
typedef struct {
    uint32_t batch_id;       // 补发批次号（每次发新块递增，重传保持不变）
    uint32_t block_seq;      // 原始录制时的连续 ECG 块序号
    uint32_t orig_tick_ms;   // 原始录制时的 HAL_GetTick()（ms）
    uint32_t remain_blocks;  // 发送完本块后 SDRAM 中仍待补发的块数（0 表示补传完成）
    uint8_t  hr;             // 当时的端侧心率
    uint8_t  rhythm_code;    // 当时的端侧心律码
    uint8_t  sqi;            // 当时的信号质量
    uint8_t  ecg_flags;      // 当时的 ecg_flags
    uint16_t rr_ms;          // 当时的 R-R 间期
    uint16_t beat_count;     // 当时的心搏计数
    uint16_t sample_count;   // 本块采样点数（建议 50..500 点，单帧不超过 1024 字节）
    // uint16_t samples[sample_count];
} ecg_backfill_payload_t;    // 26 + 2 * sample_count 字节
#pragma pack(pop)
```

**墙上时间反推规则：**
云端维护每台设备当前的 `wall_offset_ms = server_now_ms - current_tick_ms`（按最近 30 s 最小到达延迟平滑）。  
收到 `ECG_BACKFILL` 后，历史墙上时间戳为：
```text
orig_wall_ms = orig_tick_ms + wall_offset_ms
```
云端将补发数据写入时序表（标记 `source = "backfill"`）及补发波形缓冲，若与历史事件时间窗重叠则自动补全事件波形，然后回复 **`BACKFILL_ACK (0x91)`**：
```json
{"batch_id": 42, "ok": true}
```
> **重要原则**：`ECG_BACKFILL` 绝不写入实时播放游标，确保实时监护画面丝滑不跳变；实时帧永远优先于补发帧发送。

---

### 4.4 `TELEMETRY (0x12)`（1 Hz 端侧处理结果遥测）

所有传感器在 STM32 本地完成校准、滤波、解算与评级后，每秒上报一帧 JSON（~220 B）：

```json
{
  "posture": "sitting",
  "tilt_deg": 12,
  "motion_score": 14,
  "temp_c": 24.6,
  "humi_pct": 52.3,
  "press_hpa": 1013.2,
  "press_trend": "stable",
  "lux": 320,
  "light_state": "day",
  "env_level": "comfort",
  "heat_index_c": 24.8,
  "net": "4g",
  "csq": 24,
  "sdram_used_kb": 128,
  "sdram_total_kb": 32768,
  "sdram_pending_blocks": 0,
  "cfg_ver": 3,
  "uptime_s": 3600
}
```

字段枚举约束：
- `posture`: `"unknown" | "supine" | "sitting" | "standing" | "walking" | "fallen"`
- `press_trend`: `"stable" | "falling" | "rising"`（基于端侧 1 小时滑动窗口变化率）
- `light_state`: `"day" | "dim" | "night"`
- `env_level`: `"comfort" | "warn" | "danger"`
- `csq`: 4G 信号质量，0–31，未知时上报 99 或省略。

---

### 4.5 `EVENT (0x13)`（端侧即时告警与事件）

```json
{
  "event_uid": "boot-a3f19c02-0017",
  "kind": "fall",
  "severity": "critical",
  "state": "on",
  "orig_tick_ms": 1842300,
  "hr": 134,
  "title": "端侧检测到跌倒冲击并静止",
  "meta": {
    "impact_g": 3.42,
    "tilt_before_deg": 8,
    "tilt_after_deg": 81,
    "still_sec": 2.4,
    "confidence": 0.94,
    "acc_fs": 25,
    "acc_mag_g": [1.01, 0.98, 0.35, 3.42, 1.12, 0.99]
  }
}
```

标准事件 `kind` 清单：
| `kind` | 默认 `severity` | 说明 | 典型 `meta` 字段 |
|---|---|---|---|
| `sos` | `critical` | 患者长按物理 SOS 键 | `{"trigger": "key1_long"}` |
| `fall` | `critical` | MPU6050 三阶段跌倒状态机确认 | `impact_g`, `tilt_before_deg`, `tilt_after_deg`, `still_sec`, `confidence`, `acc_fs`, `acc_mag_g`(25Hz×4s 合加速度包络) |
| `tachy` | `high` | 心动过速（端侧本地判定） | `{"thr_high": 120}` |
| `brady` | `high` | 心动过缓 | `{"thr_low": 50}` |
| `arrhythmia` | `warn` | 端侧 R-R 间期突缩/突增初筛疑似早搏/心律不齐 | `{"rr_prev_ms": 820, "rr_curr_ms": 590, "delta_pct": 28.0}` |
| `lead_off` | `warn` | 导联脱落 / 无有效信号 | `{"sqi": 5}` |
| `symptom` | `info` | 患者短按 `KEY2` 标记主观不适 | `{"note": "患者标记胸闷/心悸"}` |
| `env_temp` | `warn` / `high` | 温度超限或热应激预警 | `{"temp_c": 34.2, "heat_index_c": 38.5}` |
| `env_humi` | `warn` | 湿度超限 | `{"humi_pct": 86.0}` |
| `env_pressure` | `info` / `warn` | 气压骤变预警 | `{"press_hpa": 996.5, "delta_1h_hpa": -4.2}` |

- **端侧 AI 室性早搏**（`tools/ai` 端侧 INT8 1D-CNN，见 step-07）：复用 `kind="arrhythmia"`，`state="on"` 时 `title="端侧 AI：频发室性早搏（PVC）"`，`event_uid` 形如 `<boot_id>-aiarr-0001`，`meta` 带 `{"source":"ai","ai_model":"ecg_beat_1dcnn_int8","ai_class":"V","confidence":0.87,"infer_ms":12.4,"rr_prev_ms":520,"rr_next_ms":980,"ectopic_beats":3,"window_beats":30}`；云端按 `meta.source="ai"` 与 R-R 初筛（`title="端侧初筛心律不齐"`，`<boot_id>-arrhythmia-XXXX`）区分展示、推送与回放标签。
- `state`: `"on"`（事件开始 / 瞬时事件）、`"off"`（持续性事件解除）。
- **临床与环境告警以设备本地判定为准**：云端不复核 `ECG_LIVE` 中的心率 / 心律 / 信号质量，也不会凭空生成 `tachy` / `brady` / `lead_off`；只有本表 `EVENT` 帧才会进入事件历史。唯一的云端生成事件是设备离线守卫（`kind="offline"`, `source="offline"`，见 API_CONTRACT §4）。
- 云端对瞬时事件（如 `symptom`）直接存为已完结事件；对 `sos`/`fall`/`tachy`/`brady`/`arrhythmia`/`lead_off`/`symptom` 自动截取前后各 5 s（共 10 s）心电波形入库供回放。

**静音状态上报（不属于事件历史）：**

静音只有一套名字 `mute`：

- `CMD (0x83)` 的 `op: "mute"` 是云 → 设备的静音请求；
- `EVENT (0x13)` 的 `kind: "mute"` 是设备 → 云的静音状态上报。

设备用 `state` 表示当前静音状态：

```json
{"kind": "mute", "state": "on", "meta": {"source": "ap3216c_wave"}}
{"kind": "mute", "state": "off"}
```

云端只更新设备快照中的 `mute_active` / `mute_since_ms` / `mute_source`，**不写入事件表、不计入报警、不回放波形**。云端下发的 `mute` 指令仅转发，不会预先改变该状态；最终状态始终以设备最近一次上报为准。

---

### 4.6 `CMD (0x83)` 与 `CMD_ACK (0x03)`（下行控制与配置影子）

**CMD JSON（云 → 设备）：**
```json
{
  "cmd_id": 42,
  "op": "set_cfg",
  "params": {
    "cfg_ver": 4,
    "thr_low": 50,
    "thr_high": 120,
    "notch_50hz": true,
    "fs": 250,
    "fall_sens": "medium",
    "temp_high": 32.0,
    "temp_low": 14.0,
    "humi_high": 80.0
  }
}
```

支持的所有 `op`：
1. `set_cfg`：下发全量设备配置，STM32 校验后立即生效并写入 **24C02 EEPROM**。
   - `fall_sens`: `"low" | "medium" | "high"`
2. `sos_ack`：`{"ack_by": "值班护士", "note": "医护已响应"}` → 设备停止 SOS 蜂鸣长鸣，LED 切换安抚态，LCD 显示确认提示。
3. `beep`：`{"pattern": "page" | "alert" | "short", "duration_ms": 1000, "tts": "请按时服药"}` → 触发板载蜂鸣器（及可选 L610 `AT+GTTS` 语音）。
   - `duration_ms` 为 20–3000 的整数。传 0 或省略时按类型使用默认时长，短提示（`short`）100 毫秒、提醒（`alert`）300 毫秒、呼叫（`page`）600 毫秒。网页和小程序均预填 1000 毫秒。
   - `tts` 留空时仅蜂鸣。服务端将中文转成 GBK，最多保留 96 字节。设备应答表示已接收指令，`beep queued, tts skipped` 表示已跳过语音。
4. `mute`：`{"duration_s": 60}` → 远程静音设备本地报警。
   - `duration_s > 0`：静音指定秒数后由设备自动恢复。
   - `duration_s = 0`：持续静音，直到收到 `unmute` 或用户在设备本地恢复。
   - **云端不记录该指令**：不写 `cmd_logs`、不等待 `CMD_ACK`、不维护云端静音状态；HTTP 响应中的 `status` 仅表示本次转发结果（`sent` / `offline` / `failed`）。
   - 设备实际静音状态通过 `mute` 事件（见 4.5）上报，`DeviceSnapshot.mute_active` 以该上报为准。
5. `unmute`：无参数 → 取消设备当前静音，立即恢复本地报警。
   - 与 `mute` 一样为直通指令：不写 `cmd_logs`、不等待 `CMD_ACK`；设备随后通过 `mute(state: "off")` 事件上报实际状态。
6. `set_dac`：`{"enabled": true | false}` → 切换 DAC 自测心电 / 真实 ADC 采集。

**CMD_ACK JSON（设备 → 云）：**
```json
{
  "cmd_id": 42,
  "ok": true,
  "cfg_ver": 4,
  "saved_eeprom": true,
  "message": "applied"
}
```

---

### 4.7 `PAIR_REQ (0x04)` / `PAIR_CODE (0x84)` / `PAIR_CFG (0x85)` / `PAIR_ACK (0x05)`（6 位配对码下发配置）

新设备首次接入，或已配对设备需要更换板子 / 修改华为云凭据 / 轮换接入密钥时，使用配对模式代替 `HELLO` 鉴权：

1. 设备开机时同时按住 `KEY1 + KEY2` 进入配对模式，屏幕显示“等待配对”。
2. 设备建立 TCP 连接后 **5 秒内** 发送 `PAIR_REQ`（若 5 秒内既无 `HELLO` 也无 `PAIR_REQ`，云端关闭连接）。
3. 云端回复 `PAIR_CODE`，其中 `code` 为 6 位数字，`expires_s` 为有效期（默认 `300` 秒）。
4. 配对窗口内设备继续用 `PING`/`PONG` 保活；窗口到期云端主动断开，设备可重新建连刷新配对码。
5. 用户在 Web 端输入配对码并提交后，云端在配对连接上下发 `PAIR_CFG`。
6. 设备校验字段并把配置写入 24C02 `'P4'` EEPROM，成功后回复 `PAIR_ACK {"ok": true, "message": "saved"}`；写入失败回复 `{"ok": false, "message": "..."}`。
7. 云端仅在收到 `ok: true` 后才创建/更新设备记录；随后设备自动重启，用新的 `device_id + token` 发送 `HELLO` 上线。超时、断连或 `ok: false` 都不会在云端留下“僵尸设备”。

**PAIR_REQ JSON（设备 → 云）：**
```json
{"hw_uid": "a1b2c3d4", "fw": "2.0.0"}
```
- `hw_uid`：STM32 硬件唯一标识（建议 8~16 位十六进制字符串）。
- `fw`：固件版本，便于日志排查。

**PAIR_CODE JSON（云 → 设备）：**
```json
{"ok": true, "code": "482915", "expires_s": 300}
```
- `code` 固定 6 位十进制数字，仅在当前配对连接内有效。
- 同一连接重复发送 `PAIR_REQ` 时，云端以新配对码替换旧配对码。

**PAIR_CFG JSON（云 → 设备）：**
```json
{
  "device_id": "ecg-01",
  "token": "32位hex",
  "iotda_host": "",
  "iotda_port": 1883,
  "iotda_device_id": "",
  "iotda_secret": ""
}
```

字段约束（与 STM32 `'P4'` EEPROM 布局严格一致）：

| 字段 | 约束 |
|---|---|
| `device_id` | 必填，UTF-8 字节长度 1..32 |
| `token` | 必填，UTF-8 字节长度 1..64 |
| `iotda_host` | 选填，≤ 120 B |
| `iotda_port` | 选填，启用华为云时 `1..65535`（默认 `1883`），未启用时下发 `0` |
| `iotda_device_id` | 选填，≤ 64 B |
| `iotda_secret` | 选填，≤ 32 B |
| 合计 | 上述 5 个字符串 UTF-8 字节总长 ≤ **181 B** |

- 所有字符串只允许可见 ASCII `0x20..0x7E`，且不能包含双引号 `"` 或反斜杠 `\`。
- 华为云 4 个字段**全部留空**表示不启用华为云，此时云端下发 `""` / `0`，设备清空对应 EEPROM 区域。
- 只要填写了任意一项（或端口不是 `1883`），`iotda_host`、`iotda_device_id`、`iotda_secret` 必须同时非空，`iotda_port` 必须为 `1..65535`。
- `'P4'` 记录固定 192 B：11 B 记录头（`'P4'` 2 B + 版本 1 B + 标志 1 B + 5 个长度前缀 5 B + CRC16 2 B）+ 最多 181 B 字符串负载。云端在发送前完成全部校验，避免把装不下的配置下发给板子。

**PAIR_ACK JSON（设备 → 云）：**
```json
{"ok": true, "message": "saved"}
```
或：
```json
{"ok": false, "message": "eeprom write failed"}
```

> 配对流程与正常遥测完全独立：配对连接不会创建 `DeviceSession`，也不会出现在 `/ws/ward` 中；`PAIR_CFG` 必须在收到配对码后的有效期内下发，且同一配对码同一时间只允许一次下发。

---

## 5. 4G 重连与 SDRAM 续传

```text
[4G 在线]  --每 2 s 发送 PING--> 云端 <--回复 PONG--
     │
     ├─ TCP 断开或 PONG 持续超时
     ▼
[断网缓存]  ADC 持续写入 SDRAM 环形队列，block_seq 连续递增
     │      L610 重新建立 4G TCP 连接
     ▼
[重连成功]  发送 HELLO（同 boot_id，sdram_pending_blocks=N）
     │      收到 HELLO_ACK
     ├─ 优先恢复 ECG_LIVE
     └─ 在空闲发送窗穿插 ECG_BACKFILL，收到 BACKFILL_ACK 后出队
```
