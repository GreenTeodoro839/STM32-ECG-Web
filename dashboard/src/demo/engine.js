/* ==========================================================================
   内置演示引擎（全功能 4 床位多模态仿真）
   --------------------------------------------------------------------------
   目标：在不连接后端时，以与真实契约完全一致的消息/接口驱动整套前端。
   · connectDevice(id, handlers) / connectWard(handlers)：虚拟 WebSocket，
     推送 snapshot / ecg / telemetry / event / backfill_progress / cmd_update /
     config_shadow / ward_* 消息（字段与 API_CONTRACT.md §5 一致）
   · api：虚拟 REST（/api/* 同名方法、同返回结构、同样的 401 鉴权语义）
   · 演练场景：心律（正常/过速/过缓/早搏/导联脱落/50 Hz 干扰）、
     安全（SOS 安抚闭环、跌倒双轨回放、体动伪影、症状打标、高温预警）、
     通信与存储（WiFi→4G 切换、断网 20 s → SDRAM 补传 → 历史缺口填平）、
     远程下发闭环（≈80 ms RTT → 24C02 落盘 → synced）
   ========================================================================== */
import { EcgSynth, genAccEnvelope, mulberry32, toAdc } from './synth'
import { HistStore, PROFILES, genDay } from './history'
import { ApiError } from '../api/error'
import { auth, displayName, isAuthed } from '../api/auth'
import { RHYTHM, KIND_LABEL, POSTURE, FLAG, clamp } from '../core/format'
import { DEFAULT_ALARM_PRESETS, DEFAULT_NOTIFY_PRESETS, PLACEHOLDERS } from '../core/alerts'

export const DEMO_IDS = ['ecg-01', 'ecg-02', 'ecg-03', 'ecg-04']

const BEDS = {
  'ecg-01': ['01床 · 心内监护', '术后观察 / 无药物过敏'],
  'ecg-02': ['02床 · 呼吸内科', '慢阻肺 / 持续低流量吸氧'],
  'ecg-03': ['03床 · 神经内科', '脑梗恢复期 / 防跌倒重点看护'],
  'ecg-04': ['04床 · 老年病房', '高龄 / 夜间谵妄风险'],
}

const CAPS = ['ecg', 'imu', 'env', 'sos', 'sdram', 'wifi', '4g', 'cmd', 'eeprom']
const SEV_BY_RANK = ['none', 'info', 'warn', 'high', 'critical']
const SEV_RANK = { none: 0, info: 1, warn: 2, high: 3, critical: 4 }
const WAVE_KINDS = new Set(['sos', 'fall', 'tachy', 'brady', 'arrhythmia', 'lead_off', 'symptom'])
const CFG_KEYS = ['thr_low', 'thr_high', 'notch_50hz', 'fs', 'fall_sens', 'temp_high', 'temp_low', 'humi_high', 'net_policy']
export const RHYTHM_MODES = {
  normal: '正常窦性心律',
  tachy: '心动过速',
  brady: '心动过缓',
  arrhythmia: '心律不齐（频发早搏）',
  lead_off: '导联脱落',
}
const BASE_HR = { 'ecg-01': 74, 'ecg-02': 62, 'ecg-03': 80, 'ecg-04': 68 }

const r1 = (v) => Math.round(v * 10) / 10
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const lat = () => sleep(35 + Math.random() * 55)

function defaultCfg(over = {}) {
  return {
    cfg_ver: 1,
    thr_low: 50,
    thr_high: 120,
    notch_50hz: true,
    fs: 250,
    fall_sens: 'medium',
    temp_high: 32.0,
    temp_low: 14.0,
    humi_high: 80.0,
    net_policy: 'auto',
    ...over,
  }
}

let engine = null
/** 获取演示引擎（未启动时报错——演示模式下 boot() 会先调用 startDemo） */
export function getDemo() {
  if (!engine) throw new Error('演示引擎尚未启动')
  return engine
}

export function startDemo() {
  if (!engine) engine = new DemoEngine()
  return engine
}

export function stopDemo() {
  if (engine) engine.stop()
  engine = null
}

export class DemoEngine {
  constructor() {
    this.startedAt = performance.now()
    this.ids = DEMO_IDS.slice()
    this.devices = new Map()
    this.devSocks = new Map(DEMO_IDS.map((id) => [id, new Set()]))
    this.wardSocks = new Set()
    this.nextEventId = 1
    this.nextCmdId = 1
    this.nextMemberUserId = 100
    this.nextShareId = 10
    this.nextRuleId = 20
    this.nextChannelId = 10
    this.nextLogId = 100
    this.log = []
    this.timers = new Set()
    this.lastBlock = -1
    this.lastSec = -1
    this.sharesByToken = new Map()
    this.notifyChannels = []
    this.notifyLogs = []
    this.api = makeApi(this)
    DEMO_IDS.forEach((id, i) => this.devices.set(id, this._makeDevice(i, id)))
    this._seedHistory()
    this._seedActive()
    this._seedV2Data()
    for (const d of this.devices.values()) d.snap = this._buildSnap(d)
    this.timer = setInterval(() => {
      try {
        this._tick()
      } catch (e) {
        console.error('[demo]', e)
      }
    }, 200)
  }

  stop() {
    clearInterval(this.timer)
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    this.wardSocks.clear()
    for (const s of this.devSocks.values()) s.clear()
  }

  /* ------------------------------------------------------------ 工具 */

  _later(ms, fn) {
    const t = setTimeout(() => {
      this.timers.delete(t)
      try {
        fn()
      } catch (e) {
        console.error('[demo]', e)
      }
    }, ms)
    this.timers.add(t)
    return t
  }

  _log(deviceId, text) {
    this.log.unshift({ t: Date.now(), device_id: deviceId, text })
    if (this.log.length > 60) this.log.length = 60
  }

  dev(id) {
    const d = this.devices.get(id)
    if (!d) throw new ApiError(`未知设备：${id}`, { status: 404 })
    return d
  }

  elapsed() {
    return (performance.now() - this.startedAt) / 1000
  }

  /* ------------------------------------------------------------ 设备模型 */

  _randToken(len = 32) {
    const chars = 'abcdef0123456789'
    let out = ''
    for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)]
    return out
  }

  _makeDevice(i, id, custom = null) {
    const prof = PROFILES[id] ?? PROFILES['ecg-01']
    const cfgOver =
      id === 'ecg-02'
        ? { thr_low: 45, cfg_ver: 3 }
        : id === 'ecg-03'
          ? { fall_sens: 'high', cfg_ver: 5 }
          : id === 'ecg-04'
            ? { thr_high: 130, cfg_ver: 2 }
            : { cfg_ver: 4 }
    const cfg = defaultCfg(cfgOver)
    const net = id === 'ecg-03' ? '4g' : 'wifi'
    const posture = id === 'ecg-03' ? 'supine' : 'sitting'
    const hr = BASE_HR[id] ?? 72
    const now = Date.now()
    return {
      id,
      name: custom?.bed_name || BEDS[id]?.[0] || `${id} · 监护床位`,
      note: custom?.patient_note ?? BEDS[id]?.[1] ?? '',
      myRole: 'owner',
      ownerUsername: 'demo',
      deviceToken: custom?.device_token || this._randToken(32),
      members: [
        { user_id: 1, username: 'demo', display_name: '演示医生', role: 'owner', created_at_ms: now - 86400_000 * 30 },
      ],
      shares: [],
      rules: [],
      online: true,
      bootId: `boot-${(0x9c02 + i * 0x1f3a5).toString(16).padStart(8, '0')}`,
      fw: '2.0.0',
      fs: cfg.fs,
      n: cfg.fs / 5,
      uptime0: 3600 * (i + 1) * 7 + 420 + i * 13.7,
      blockSeq: 1024 + i * 10,
      evSeq: 40 + i * 7,
      synth: new EcgSynth(mulberry32((prof.seed + i * 97) >>> 0), hr),
      baseHr: hr,
      sig: { hr, hrTarget: hr, mode: 'normal', pvc: false, leadOff: false, hum: false, humAmp: 380, artifact: false, dac: false },
      vitals: { hr, rr_ms: Math.round(60000 / hr), beat_count: 1200 + i * 340, sqi: 96, rhythm_code: 1, rhythm_label: RHYTHM[1].label, ecg_flags: 0x04 },
      imu: { posture, tilt_deg: posture === 'supine' ? 78 : 12, motion_score: posture === 'supine' ? 3 : 8, steps: 1420 + i * 611, motion_artifact: false },
      postureIn: 90 + i * 37,
      postureLock: false,
      env: {
        temp_c: prof.tempBase,
        tempBase: prof.tempBase,
        humi_pct: prof.humiBase,
        humiBase: prof.humiBase,
        press_hpa: prof.pressBase,
        pressBase: prof.pressBase,
        press_trend: 'stable',
        lux: prof.luxDay,
        light_state: prof.luxDay < 100 ? 'dim' : 'day',
        env_level: 'comfort',
      },
      luxDay: prof.luxDay,
      link: {
        net,
        wifi_rssi: net === 'wifi' ? -56 - i * 3 : -71,
        csq: net === '4g' ? 22 : 24,
        delay_ms: net === '4g' ? 186 : 84 + i * 6,
        loss_pct: 0,
        gaps: 0,
        last_frame_ms: Date.now(),
        switch_count: net === '4g' ? 2 : i,
      },
      sdram: { pending_blocks: 0, syncing: false, sync_pct: 100.0, total: 0, synced: 0, startSec: 0 },
      sdramBlocks: [],
      outage: null,
      sos_active: false,
      cfg: { desired: { ...cfg }, reported: { ...cfg }, sync_state: 'synced' },
      active: new Map(),
      events: [],
      cmds: [
        {
          cmd_id: 100 + i,
          device_id: id,
          op: 'set_cfg',
          params: { cfg_ver: cfg.cfg_ver, ...cfg },
          operator: '值班护士',
          status: 'acked',
          rtt_ms: 72 + i * 4,
          sent_at_ms: Date.now() - 3600_000 * (i + 2),
          acked_at_ms: Date.now() - 3600_000 * (i + 2) + 76,
          message: 'applied',
          cfg_ver: cfg.cfg_ver,
          saved_eeprom: true,
        },
      ],
      links: [],
      hist: new HistStore(),
      secRing: new Map(),
      ring: [],
      arrhythmiaIn: 12 + i * 5,
      tempOverride: null,
      snap: null,
    }
  }

  _seedHistory() {
    const now = Date.now()
    const pend = []
    for (const [id, d] of this.devices) {
      const res = genDay(d.hist, PROFILES[id], now)
      for (const e of res.episodes) pend.push({ t: e.startSec * 1000, fn: () => this._histEvent(d, e, res.outages) })
      for (const o of res.outages) {
        pend.push({
          t: o.endSec * 1000 + 900,
          fn: () =>
            this._histEvent(
              d,
              { kind: 'net_switch', startSec: o.endSec, durSec: 1, outage: true },
              res.outages,
            ),
        })
      }
    }
    pend.sort((a, b) => a.t - b.t)
    for (const p of pend) p.fn()
    for (const d of this.devices.values()) {
      d.events.sort((a, b) => b.t_start_ms - a.t_start_ms)
      // 运维诊断：每次断网对应一条 SDRAM 补传批次记录
      const prof = PROFILES[d.id]
      prof.outages.forEach((o, i) => {
        const blocks = Math.round(o.durSec * 5)
        d.links.push({
          t_ms: Date.now() - o.agoMin * 60000 + o.durSec * 1000 + 1200,
          type: 'sdram_backfill',
          batch_id: 10 + i,
          blocks,
          from_ms: Date.now() - o.agoMin * 60000,
          to_ms: Date.now() - o.agoMin * 60000 + o.durSec * 1000,
          duration_ms: Math.round((blocks * 1000) / 8),
          bytes: blocks * 126,
        })
      })
      d.links.sort((a, b) => b.t_ms - a.t_ms)
    }
  }

  _inOutage(d, ms, outs) {
    return outs?.some((o) => ms >= o.startSec * 1000 && ms < (o.endSec + 2) * 1000) ?? false
  }

  _histEvent(d, e, outs) {
    const t0 = e.startSec * 1000
    const t1 = (e.startSec + e.durSec) * 1000
    const kind = e.kind
    const hr = e.hr ?? (kind === 'brady' ? 43 : kind === 'fall' ? 134 : kind === 'lead_off' ? null : d.baseHr + 4)
    const cfg = d.cfg.reported
    // 默认严重度与文案取自 PROTOCOL.md §4.5「标准事件 kind 清单」
    const preset = {
      sos: ['critical', '患者长按物理 SOS 键呼救'],
      fall: ['critical', '端侧检测到跌倒冲击并静止'],
      tachy: ['high', `心率 ${hr} bpm 超过上限 ${cfg.thr_high}`],
      brady: ['high', `心率 ${hr} bpm 低于下限 ${cfg.thr_low}`],
      arrhythmia: ['warn', 'R-R 间期突缩 28.0%，疑似频发早搏'],
      lead_off: ['warn', '导联脱落，暂无有效心电信号'],
      symptom: ['info', '患者标记胸闷/心悸'],
      env_temp: ['warn', `环境温度 34.2 °C 超过上限 ${cfg.temp_high}，热应激体感 38.5 °C`],
      env_humi: ['warn', `环境湿度 86.0 %RH 超过上限 ${cfg.humi_high}`],
      env_pressure: ['warn', '1 小时气压下降 4.2 hPa，气压骤变'],
      net_switch: ['info', 'WiFi → 4G：pong 超时自动切换（840 ms）'],
      local_mute: ['info', 'AP3216C 挥手本地静音'],
    }[kind] ?? ['info', '']
    const ev = this._mkEvent(d, kind, t0, {
      severity: preset[0],
      title: preset[1],
      state: 'off',
      t_end_ms: t1,
      duration_s: r1(e.durSec),
      source: this._inOutage(d, t0, outs) ? 'backfill' : 'edge',
    })
    if (kind === 'fall') {
      Object.assign(ev.meta, {
        impact_g: 3.42,
        tilt_before_deg: 12,
        tilt_after_deg: 81,
        still_sec: 2.4,
        confidence: 0.94,
        acc_fs: 25,
      })
    } else if (kind === 'tachy') ev.meta = { thr_high: d.cfg.reported.thr_high }
    else if (kind === 'brady') ev.meta = { thr_low: d.cfg.reported.thr_low }
    else if (kind === 'arrhythmia') ev.meta = { rr_prev_ms: 820, rr_curr_ms: 590, delta_pct: 28.0 }
    else if (kind === 'lead_off') ev.meta = { sqi: 5 }
    else if (kind === 'symptom') ev.meta = { note: '患者标记胸闷/心悸' }
    else if (kind === 'env_temp') ev.meta = { temp_c: 34.2, heat_index_c: 38.5 }
    else if (kind === 'env_humi') ev.meta = { humi_pct: 86.0 }
    else if (kind === 'env_pressure') ev.meta = { press_hpa: 1008.6, delta_1h_hpa: -4.2 }
    else if (kind === 'net_switch') ev.meta = { from: 'wifi', to: '4g', reason: 'pong_timeout', switch_ms: 840 }
    else if (kind === 'local_mute') ev.meta = { source: 'ap3216c_wave' }
    if (hr != null) {
      ev.hr_trigger = Math.round(hr)
      ev.hr_min = Math.round(hr - 3)
      ev.hr_max = Math.round(hr + 4)
    }
    if (e.ackBy) {
      ev.ack_by = e.ackBy
      ev.ack_at_ms = t0 + e.ackLat * 1000
      ev.ack_latency_s = e.ackLat
      ev.ack_note = kind === 'fall' ? '已到床旁查看，患者意识清楚' : kind === 'lead_off' ? '重新贴合电极片' : '已到床旁评估'
    }
    d.events.push(ev)
    if (kind === 'net_switch') {
      d.links.push({ t_ms: t0, type: 'net_switch', from: 'wifi', to: '4g', reason: 'pong_timeout', switch_ms: 840 })
    }
  }

  _seedActive() {
    const now = Date.now()
    // 02 床：持续心动过缓（高危报警未确认）
    const d2 = this.devices.get('ecg-02')
    d2.sig.mode = 'brady'
    d2.sig.hr = d2.sig.hrTarget = 43
    const brady = this._mkEvent(d2, 'brady', now - 192000, {})
    brady.severity = 'high'
    brady.title = '心率 43 bpm 低于下限 45'
    brady.meta = { thr_low: 45 }
    brady.hr_trigger = brady.hr_min = brady.hr_max = 43
    d2.active.set('brady', brady)
    d2.events.push(brady)
    // 03 床：心律不齐（频发早搏）+ 开机即有一批 SDRAM 历史待补传
    const d3 = this.devices.get('ecg-03')
    d3.sig.mode = 'arrhythmia'
    d3.sig.pvc = true
    d3.sig.hrTarget = 84
    this._later(1500, () => {
      if (d3.online && !d3.sdram.syncing) this._startBackfill(d3, 40, Math.floor(Date.now() / 1000) - 30)
    })
    // 04 床：导联脱落（预警）
    const d4 = this.devices.get('ecg-04')
    d4.sig.mode = 'lead_off'
    d4.sig.leadOff = true
    const lo = this._mkEvent(d4, 'lead_off', now - 364000, {})
    lo.severity = 'warn'
    lo.title = '导联脱落，暂无有效心电信号'
    lo.meta = { sqi: 4 }
    d4.active.set('lead_off', lo)
    d4.events.push(lo)
    for (const d of this.devices.values()) d.events.sort((a, b) => b.t_start_ms - a.t_start_ms)
    // 立即执行一次慢过程，使首帧快照即为演练态（而非默认基线）
    for (const d of this.devices.values()) this._second(d, now)
  }

  _seedV2Data() {
    const now = Date.now()
    // 预置 2 条哪吒风格通知通道
    this.notifyChannels = [
      {
        id: 1,
        owner_user_id: 1,
        name: '家人 Bark 紧急推送',
        preset_key: 'bark',
        enabled: true,
        url: 'https://api.day.app/DEMO_KEY/#TITLE#/#MESSAGE#?group=ECG监护&level=timeSensitive',
        request_method: 'GET',
        request_type: 'json',
        request_headers: {},
        request_body: '',
        verify_tls: true,
        created_at_ms: now - 86400_000 * 12,
        updated_at_ms: now - 86400_000 * 2,
      },
      {
        id: 2,
        owner_user_id: 1,
        name: '值班飞书群机器人',
        preset_key: 'feishu',
        enabled: true,
        url: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo-hook-id',
        request_method: 'POST',
        request_type: 'json',
        request_headers: {},
        request_body: JSON.stringify({ msg_type: 'text', content: { text: '#TITLE#\n#MESSAGE#\n心率：#HR# bpm | 姿态：#POSTURE# | 时间：#TIME#' } }, null, 2),
        verify_tls: true,
        created_at_ms: now - 86400_000 * 7,
        updated_at_ms: now - 86400_000,
      },
    ]

    this.notifyLogs = [
      {
        id: 1,
        channel_id: 1,
        channel_name: '家人 Bark 紧急推送',
        device_id: 'ecg-02',
        rule_name: '经典心率上下限守护',
        title: '【02床 · 呼吸内科】心率越限告警（触发）',
        ok: true,
        status_code: 200,
        latency_ms: 118,
        response_preview: '{"code":200,"message":"success"}',
        error: null,
        created_at_ms: now - 190_000,
      },
      {
        id: 2,
        channel_id: 2,
        channel_name: '值班飞书群机器人',
        device_id: 'ecg-01',
        rule_name: 'SOS / 跌倒急救告警',
        title: '【紧急 · 01床 · 心内监护】SOS / 跌倒急救告警',
        ok: true,
        status_code: 200,
        latency_ms: 94,
        response_preview: '{"StatusCode":0,"StatusMessage":"success"}',
        error: null,
        created_at_ms: now - 3600_000 * 2,
      },
    ]

    // 为 ecg-01 预置家人共享成员、1 条临时只读链接与 2 条报警规则
    const d1 = this.devices.get('ecg-01')
    if (d1) {
      d1.members.push(
        { user_id: 2, username: 'alice', display_name: '张女士（家属）', role: 'manager', created_at_ms: now - 86400_000 * 10 },
        { user_id: 3, username: 'bob', display_name: '李先生（亲属）', role: 'viewer', created_at_ms: now - 86400_000 * 5 },
      )
      const sh = {
        id: 1,
        device_id: 'ecg-01',
        token: 'shr_demo_ecg01_readonly',
        label: '王医生复诊（演示只读链接）',
        created_by: 'demo',
        created_at_ms: now - 3600_000 * 3,
        expires_at_ms: now + 3600_000 * 21,
        revoked: false,
        view_count: 4,
        last_viewed_at_ms: now - 600_000,
      }
      d1.shares.push(sh)
      this.sharesByToken.set(sh.token, sh)

      d1.rules = [
        {
          id: 1,
          device_id: 'ecg-01',
          ...DEFAULT_ALARM_PRESETS[2],
          enabled: true,
          channel_ids: [1, 2],
          created_at_ms: now - 86400_000 * 6,
          updated_at_ms: now - 86400_000,
        },
        {
          id: 2,
          device_id: 'ecg-01',
          ...DEFAULT_ALARM_PRESETS[1],
          enabled: true,
          channel_ids: [1, 2],
          created_at_ms: now - 86400_000 * 6,
          updated_at_ms: now - 86400_000 * 2,
        },
      ]
    }
    const d2 = this.devices.get('ecg-02')
    if (d2) {
      d2.rules = [
        {
          id: 3,
          device_id: 'ecg-02',
          ...DEFAULT_ALARM_PRESETS[0],
          enabled: true,
          channel_ids: [1],
          created_at_ms: now - 86400_000 * 4,
          updated_at_ms: now - 86400_000,
        },
      ]
    }
  }

  /* ------------------------------------------------------------ 事件 */

  _mkEvent(d, kind, tMs, over = {}) {
    const hr = d.vitals.hr
    const ev = {
      id: this.nextEventId++,
      event_uid: `${d.bootId}-${String(++d.evSeq).padStart(4, '0')}`,
      device_id: d.id,
      kind,
      severity: 'info',
      label: KIND_LABEL[kind] ?? kind,
      title: '',
      state: 'on',
      source: 'edge',
      t_start_ms: tMs,
      t_end_ms: null,
      duration_s: null,
      hr_trigger: WAVE_KINDS.has(kind) && hr > 0 ? hr : null,
      hr_min: WAVE_KINDS.has(kind) && hr > 0 ? hr : null,
      hr_max: WAVE_KINDS.has(kind) && hr > 0 ? hr : null,
      meta: {},
      has_wave: WAVE_KINDS.has(kind),
      has_acc: kind === 'fall',
      ack_by: null,
      ack_at_ms: null,
      ack_note: null,
      ack_latency_s: null,
    }
    Object.assign(ev, over)
    return ev
  }

  _emitEvent(d, action, ev) {
    const msg = { type: 'event', action, event: ev }
    this._emitDev(d.id, msg)
    this._emitWard({ type: 'ward_event', action, event: ev })
  }

  _start(d, kind, severity, title, meta, now) {
    const ev = this._mkEvent(d, kind, now)
    ev.severity = severity
    ev.title = title
    ev.meta = meta ?? {}
    d.events.unshift(ev)
    d.active.set(kind, ev)
    this._emitEvent(d, 'on', ev)
    return ev
  }

  _end(d, ev, now = Date.now()) {
    if (ev.state === 'off') return
    ev.state = 'off'
    ev.t_end_ms = now
    ev.duration_s = r1(Math.max(0, (now - ev.t_start_ms) / 1000))
    if (d.active.get(ev.kind) === ev) d.active.delete(ev.kind)
    this._emitEvent(d, 'off', ev)
  }

  _touch(d, ev, hr) {
    if (!(hr > 0)) return
    if (!(ev.hr_min <= hr)) ev.hr_min = hr
    if (!(ev.hr_max >= hr)) ev.hr_max = hr
  }

  _instant(d, kind, severity, title, meta, now, durMs = 1200) {
    const ev = this._mkEvent(d, kind, now, {
      severity,
      title,
      state: 'off',
      t_end_ms: now + durMs,
      duration_s: r1(durMs / 1000),
    })
    ev.meta = meta ?? {}
    d.events.unshift(ev)
    this._emitEvent(d, 'on', ev)
    return ev
  }

  _checkAlarms(d, now) {
    const thr = d.cfg.reported
    const hr = d.vitals.hr
    const tOn = d.active.get('tachy')
    if (d.sig.mode === 'tachy' && hr > thr.thr_high + 1) {
      if (!tOn) this._start(d, 'tachy', 'high', `心率 ${hr} bpm 超过上限 ${thr.thr_high}`, { thr_high: thr.thr_high }, now)
      else this._touch(d, tOn, hr)
    } else if (tOn) this._end(d, tOn, now)
    const bOn = d.active.get('brady')
    if (d.sig.mode === 'brady' && hr < thr.thr_low - 1) {
      if (!bOn) this._start(d, 'brady', 'high', `心率 ${hr} bpm 低于下限 ${thr.thr_low}`, { thr_low: thr.thr_low }, now)
      else this._touch(d, bOn, hr)
    } else if (bOn) this._end(d, bOn, now)
    const lOn = d.active.get('lead_off')
    if (d.sig.leadOff && !lOn) this._start(d, 'lead_off', 'warn', '导联脱落，暂无有效心电信号', { sqi: 4 }, now)
    else if (!d.sig.leadOff && lOn) this._end(d, lOn, now)
    if (d.sig.mode === 'arrhythmia' && d.online) {
      d.arrhythmiaIn -= 1
      if (d.arrhythmiaIn <= 0) {
        d.arrhythmiaIn = 16 + Math.floor(Math.random() * 22)
        const prev = Math.round(d.vitals.rr_ms)
        const cur = Math.round(prev * (0.52 + Math.random() * 0.12))
        this._instant(
          d,
          'arrhythmia',
          'warn',
          `R-R 间期突缩 ${Math.round((1 - cur / prev) * 100)}%，疑似室性早搏`,
          { rr_prev_ms: prev, rr_curr_ms: cur, delta_pct: r1((1 - cur / prev) * 100) },
          now,
          1600,
        )
      }
    }
  }

  findEvent(eventId) {
    for (const d of this.devices.values()) {
      const ev = d.events.find((e) => e.id === eventId)
      if (ev) return { d, ev }
    }
    throw new ApiError(`事件不存在：${eventId}`, { status: 404 })
  }

  /* ------------------------------------------------------------ 主循环 */

  _tick() {
    const elapsed = this.elapsed()
    const bIdx = Math.floor(elapsed / 0.2)
    if (bIdx - this.lastBlock > 60) this.lastBlock = bIdx - 1 // 页面长期挂起：跳过的块表现为真实缺口
    while (this.lastBlock < bIdx - 1) {
      const b = ++this.lastBlock
      for (const d of this.devices.values()) this._block(d, b)
    }
    if (bIdx !== this.lastSec && bIdx % 5 === 0) {
      this.lastSec = bIdx
      const now = Date.now()
      const snaps = []
      for (const d of this.devices.values()) {
        this._second(d, now)
        if (d.snap) snaps.push(d.snap)
      }
      this._emitWard({ type: 'ward_telemetry', devices: snaps })
    }
  }

  _block(d, b) {
    const uptime = d.uptime0 + b * 0.2
    if (!d.online) {
      // 断网缓冲态：ADC 持续采样写入 SDRAM 环形队列，block_seq 连续递增。
      // 设备已离线、无法上报，界面上的 pending_blocks 保持断网前的最后已知值，重连后才更新
      d.blockSeq++
      d.sdramBlocks.push(uptime)
      return
    }
    const n = d.n
    const fs = d.fs
    const syn = d.synth
    const samples = new Array(n)
    let beats = 0
    for (let i = 0; i < n; i++) {
      const p0 = syn.phase
      samples[i] = toAdc(syn.next(d.sig, 1 / fs))
      if (syn.phase < p0) beats++
    }
    if (beats) {
      d.vitals.beat_count += beats
      d.vitals.rr_ms = Math.round(syn.rr * 1000)
    }
    d.blockSeq++
    const msg = {
      type: 'ecg',
      device_id: d.id,
      block_seq: d.blockSeq,
      t0: uptime,
      fs,
      hr: d.sig.leadOff ? 0 : Math.round(d.sig.hr),
      rr_ms: d.sig.leadOff ? 0 : d.vitals.rr_ms,
      beat_count: d.vitals.beat_count & 0xffff,
      sqi: d.vitals.sqi,
      rhythm_code: d.vitals.rhythm_code,
      ecg_flags: d.vitals.ecg_flags,
      net: d.link.net,
      samples,
    }
    d.ring.push(msg)
    if (d.ring.length > 40) d.ring.shift()
    this._emitDev(d.id, msg)
    if (this.wardSocks.size) {
      const step = Math.max(1, Math.round(fs / 125))
      const ds = []
      for (let i = 0; i < n; i += step) ds.push(samples[i])
      this._emitWard({ type: 'ward_ecg', device_id: d.id, t0: uptime, fs: fs / step, hr: msg.hr, ecg_flags: msg.ecg_flags, samples: ds })
    }
    d.link.last_frame_ms = Date.now()
  }

  _second(d, now) {
    const s = d.sig
    const rand = Math.random
    // 生理性心率变异：呼吸性窦性心律不齐 + 慢漂移，让趋势图呈现真实起伏
    const wob = 2.4 * Math.sin(now / 37000 + d.uptime0) + 1.3 * Math.sin(now / 11300 + d.uptime0 * 0.7) + 0.6 * Math.sin(now / 4300)
    s.hr += (s.hrTarget + wob - s.hr) * 0.5
    d.vitals.hr = s.leadOff ? 0 : Math.round(s.hr)
    d.vitals.rr_ms = Math.round(60000 / Math.max(20, s.hr))
    d.vitals.rhythm_code = s.leadOff ? 5 : s.mode === 'tachy' ? 2 : s.mode === 'brady' ? 3 : s.mode === 'arrhythmia' ? 4 : 1
    d.vitals.rhythm_label = RHYTHM[d.vitals.rhythm_code].label
    const notch = d.cfg.reported.notch_50hz
    s.humAmp = notch ? 11 : 380
    d.vitals.sqi = Math.round(
      s.artifact ? 38 : s.leadOff ? 4 : s.mode === 'arrhythmia' ? 63 : s.hum && !notch ? 81 : 95 + (rand() - 0.5) * 3,
    )
    // 链路随机游走
    const L = d.link
    if (d.online) {
      if (L.net === 'wifi') {
        L.wifi_rssi = Math.round(clamp(L.wifi_rssi + (rand() - 0.5) * 1.6, -68, -44))
        L.delay_ms = Math.round(clamp(L.delay_ms + (rand() - 0.5) * 6, 62, 118))
        L.csq = Math.round(clamp(L.csq + (rand() - 0.5) * 1.2, 14, 30))
      } else {
        L.csq = Math.round(clamp(L.csq + (rand() - 0.5) * 1.4, 12, 30))
        L.delay_ms = Math.round(clamp(L.delay_ms + (rand() - 0.5) * 24, 120, 330))
      }
      L.loss_pct = r1(Math.max(0, L.loss_pct * 0.85 + (rand() < 0.012 ? 0.2 : 0)))
    }
    // 体位与运动
    const imu = d.imu
    if (!d.postureLock) {
      d.postureIn -= 1
      if (d.postureIn <= 0) {
        const night = imu.posture === 'supine'
        const pool = night ? ['supine', 'supine', 'sitting'] : ['sitting', 'standing', 'walking', 'sitting']
        imu.posture = pool[Math.floor(rand() * pool.length)]
        d.postureIn = imu.posture === 'walking' ? 24 + Math.floor(rand() * 30) : 80 + Math.floor(rand() * 200)
      }
      imu.tilt_deg += ({ supine: 78, sitting: 12, standing: 86, walking: 84, fallen: 81, unknown: 0 })[imu.posture] - imu.tilt_deg
      const target = s.artifact ? 74 : imu.posture === 'walking' ? 44 + rand() * 26 : imu.posture === 'supine' ? 2 + rand() * 4 : 4 + rand() * 8
      imu.motion_score += (target - imu.motion_score) * 0.5
    } else if (!s.artifact) {
      imu.motion_score += (2 + rand() * 2 - imu.motion_score) * 0.4
    }
    if (imu.posture === 'walking') imu.steps += 1.6
    // 环境慢过程
    const e = d.env
    if (d.tempOverride) {
      e.temp_c += (d.tempOverride.to - e.temp_c) * 0.05
    } else e.temp_c += (e.tempBase - e.temp_c) * 0.01 + (rand() - 0.5) * 0.03
    e.humi_pct += (e.humiBase - e.humi_pct) * 0.01 + (rand() - 0.5) * 0.12
    e.press_hpa += (e.pressBase + 0.8 * Math.sin(now / 900000) - e.press_hpa) * 0.02 + (rand() - 0.5) * 0.04
    const hourAgo = d.hist.row(Math.floor(now / 1000) - 3600)
    const dp = hourAgo ? e.press_hpa - hourAgo.press_hpa : 0
    e.press_trend = dp > 0.8 ? 'rising' : dp < -0.8 ? 'falling' : 'stable'
    const hLocal = new Date(now).getHours()
    const daytime = hLocal >= 8 && hLocal < 18
    e.lux += ((daytime ? d.luxDay : d.luxDay * 0.3 + 8) - e.lux) * 0.05 + (rand() - 0.5) * 3
    e.light_state = e.lux > 120 ? 'day' : e.lux > 25 ? 'dim' : 'night'
    const thr = d.cfg.reported
    e.env_level = e.temp_c > thr.temp_high || e.temp_c < thr.temp_low ? 'danger' : e.humi_pct > thr.humi_high ? 'warn' : 'comfort'
    e.heat_index_c = e.temp_c + (e.humi_pct - 50) * 0.06 + 0.2

    this._checkAlarms(d, now)

    // 时序行：在线 → 直接入库；离线 → 暂存，待补传时以 backfill 来源补齐
    const sec = Math.floor(now / 1000)
    const row = this._row(d, sec)
    d.secRing.set(sec, row)
    for (const k of d.secRing.keys()) if (k < sec - 150) d.secRing.delete(k)
    if (d.online) d.hist.put(sec, row)

    d.snap = this._buildSnap(d)
    if (d.online) this._emitDev(d.id, { type: 'telemetry', device: d.snap })
  }

  _row(d, sec) {
    const v = d.vitals
    const e = d.env
    return {
      t_ms: sec * 1000,
      hr: v.hr > 0 ? v.hr : null,
      rr_ms: v.hr > 0 ? v.rr_ms : null,
      sqi: v.sqi,
      rhythm_code: v.rhythm_code,
      posture: d.imu.posture,
      motion_score: Math.round(d.imu.motion_score),
      temp_c: r1(e.temp_c),
      humi_pct: r1(e.humi_pct),
      press_hpa: r1(e.press_hpa),
      lux: Math.round(e.lux),
      env_level: e.env_level,
      net: d.link.net,
      source: 'live',
    }
  }

  _buildSnap(d) {
    const v = d.vitals
    const active = [...d.active.values()]
    let rank = 0
    for (const ev of active) rank = Math.max(rank, SEV_RANK[ev.severity] ?? 0)
    if (d.sos_active) rank = 4
    let flags = 0
    if (d.sig.leadOff) flags |= FLAG.NO_HR
    if (rank >= 3 && !d.muteUntil) flags |= FLAG.LOCAL_ALARM
    if (d.cfg.reported.notch_50hz) flags |= FLAG.NOTCH
    if (d.sig.dac) flags |= FLAG.DAC
    if (d.sig.artifact) flags |= FLAG.ARTIFACT
    if (d.sos_active) flags |= FLAG.SOS
    const pending = d.sdram.pending_blocks
    if (pending > 0) flags |= FLAG.SDRAM_PENDING
    v.ecg_flags = flags
    const e = d.env
    const pct = d.sdram.syncing || pending > 0 ? ((d.sdram.total - pending) / Math.max(1, d.sdram.total)) * 100 : 100
    return {
      device_id: d.id,
      bed_name: d.name,
      patient_note: d.note,
      my_role: d.myRole ?? 'owner',
      owner_username: d.ownerUsername ?? 'demo',
      online: d.online,
      boot_id: d.bootId,
      fw: d.fw,
      fs: d.fs,
      n: d.n,
      capabilities: CAPS.slice(),
      link: { ...d.link },
      vitals: {
        hr: v.hr,
        rr_ms: v.rr_ms,
        beat_count: v.beat_count & 0xffff,
        sqi: v.sqi,
        rhythm_code: v.rhythm_code,
        rhythm_label: v.rhythm_label,
        ecg_flags: flags,
      },
      imu: {
        posture: d.imu.posture,
        posture_label: POSTURE[d.imu.posture],
        tilt_deg: Math.round(d.imu.tilt_deg),
        motion_score: Math.round(d.imu.motion_score),
        steps: Math.round(d.imu.steps),
        motion_artifact: !!d.sig.artifact,
      },
      env: {
        temp_c: r1(e.temp_c),
        humi_pct: r1(e.humi_pct),
        press_hpa: r1(e.press_hpa),
        press_trend: e.press_trend,
        lux: Math.round(e.lux),
        light_state: e.light_state,
        env_level: e.env_level,
        heat_index_c: r1(e.heat_index_c),
      },
      sdram: {
        used_kb: Math.round(pending * 0.123),
        total_kb: 32768,
        pending_blocks: pending,
        syncing: d.sdram.syncing,
        sync_pct: r1(clamp(pct, 0, 100)),
      },
      sos_active: d.sos_active,
      active_alarm_count: active.length,
      highest_severity: SEV_BY_RANK[rank],
      config_shadow: {
        desired: { ...d.cfg.desired },
        reported: { ...d.cfg.reported },
        sync_state: d.cfg.sync_state,
      },
      uptime_s: Math.floor(d.uptime0 + this.elapsed()),
    }
  }

  /* ------------------------------------------------------------ 虚拟连接 */

  _emitDev(id, msg) {
    for (const h of this.devSocks.get(id) ?? []) {
      try {
        h.onMessage?.(msg)
      } catch (e) {
        console.error('[demo:device-handler]', e)
      }
    }
  }

  _emitWard(msg) {
    for (const h of this.wardSocks) {
      try {
        h.onMessage?.(msg)
      } catch (e) {
        console.error('[demo:ward-handler]', e)
      }
    }
  }

  connectDevice(id, h) {
    const set = this.devSocks.get(id)
    if (!set) {
      this._later(0, () => h.onStatus?.('unknown', { code: 4404 }))
      return { close() {} }
    }
    set.add(h)
    h.onStatus?.('open')
    const d = this.devices.get(id)
    this._later(0, () => {
      if (!set.has(h)) return
      h.onMessage?.({
        type: 'snapshot',
        device: this._buildSnap(d),
        active_events: [...d.active.values()],
        backlog: d.ring.slice(-25).map((b) => ({ t0: b.t0, fs: b.fs, samples: b.samples })),
      })
    })
    return { close: () => set.delete(h) }
  }

  connectShare(shareToken, h) {
    const sh = this.sharesByToken.get(shareToken)
    if (!sh) {
      this._later(0, () => h.onStatus?.('unknown', { code: 4404 }))
      return { close() {} }
    }
    if (sh.revoked || (sh.expires_at_ms != null && sh.expires_at_ms <= Date.now())) {
      this._later(0, () => h.onStatus?.('expired', { code: 4410 }))
      return { close() {} }
    }
    return this.connectDevice(sh.device_id, {
      ...h,
      onMessage: (msg) => {
        if (msg.type === 'cmd_update' || msg.type === 'config_shadow') return
        if (msg.type === 'snapshot' || msg.type === 'telemetry') {
          const dev = { ...msg.device, my_role: 'share' }
          delete dev.config_shadow
          h.onMessage?.({ ...msg, device: dev })
          return
        }
        h.onMessage?.(msg)
      },
    })
  }

  connectWard(h) {
    this.wardSocks.add(h)
    h.onStatus?.('open')
    this._later(0, () => {
      if (!this.wardSocks.has(h)) return
      const devices = []
      const active = []
      for (const d of this.devices.values()) {
        devices.push(this._buildSnap(d))
        active.push(...d.active.values())
      }
      h.onMessage?.({ type: 'ward_snapshot', devices, active_events: active })
    })
    return { close: () => this.wardSocks.delete(h) }
  }

  /* ------------------------------------------------------------ 演练场景 */

  /** 当前心律场景对应的心率目标。跌倒等场景结束恢复心率时必须按场景恢复，
      否则在「心动过速」场景下处置跌倒后会出现「心动过速」标签配正常心率的矛盾画面 */
  _modeHr(d) {
    const m = d.sig.mode
    return m === 'tachy' ? 152 : m === 'brady' ? 43 : m === 'arrhythmia' ? d.baseHr + 8 : d.baseHr
  }

  setRhythm(id, mode) {
    if (!RHYTHM_MODES[mode]) throw new ApiError(`未知心律场景：${mode}`, { status: 400 })
    const d = this.dev(id)
    d.sig.mode = mode
    d.sig.leadOff = mode === 'lead_off'
    d.sig.pvc = mode === 'arrhythmia'
    d.sig.artifact = false
    d.imu.motion_artifact = false
    d.sig.hrTarget = this._modeHr(d)
    this._log(id, `心律场景 → ${RHYTHM_MODES[mode]}`)
  }

  setHum(id, on) {
    const d = this.dev(id)
    d.sig.hum = !!on
    this._log(id, on ? '开启 50 Hz 工频干扰（对比频谱图陷波效果）' : '关闭 50 Hz 工频干扰')
  }

  triggerSos(id) {
    const d = this.dev(id)
    if (d.sos_active) return null
    d.sos_active = true
    const ev = this._start(d, 'sos', 'critical', '患者长按物理 SOS 键呼救', { trigger: 'key1_long' }, Date.now())
    this._log(id, '患者长按 SOS → 设备蜂鸣长鸣，等待医护「确认并安抚」')
    return ev
  }

  ackEvent(eventId, body = {}) {
    const { d, ev } = this.findEvent(eventId)
    const now = Date.now()
    const by = body.ack_by || displayName() || '演示医生'
    ev.ack_by = by
    ev.ack_at_ms = now
    ev.ack_note = body.note || null
    ev.ack_latency_s = r1(Math.max(0, (now - ev.t_start_ms) / 1000))
    this._emitEvent(d, 'acked', ev)
    if (ev.kind === 'sos' && d.sos_active) {
      // 契约：活跃 sos 被确认 → 后端自动向设备下发 CMD(sos_ack)，设备停蜂鸣、LED 切安抚态
      this.sendCmd(d.id, 'sos_ack', { ack_by: by, note: body.note || '医护已响应' })
    }
    if (ev.kind === 'fall' && d.active.has('fall')) {
      this._later(3000, () => this._resolveFall(d, '医护已到床旁处置'))
    }
    return { ...ev }
  }

  _resolveFall(d, note) {
    const ev = d.active.get('fall')
    d.postureLock = false
    d.imu.posture = 'supine'
    d.postureIn = 60
    d.sig.hrTarget = this._modeHr(d)
    if (ev) {
      ev.state = 'off'
      ev.t_end_ms = Date.now()
      ev.duration_s = r1((ev.t_end_ms - ev.t_start_ms) / 1000)
      if (!ev.ack_note && note) ev.ack_note = note
      d.active.delete('fall')
      this._emitEvent(d, 'off', ev)
    }
  }

  triggerFall(id) {
    const d = this.dev(id)
    if (d.active.has('fall')) return null
    const impactG = Math.round((2.9 + Math.random() * 1.4) * 100) / 100
    const conf = Math.round((0.88 + Math.random() * 0.1) * 100) / 100
    const acc = genAccEnvelope(mulberry32((this.nextEventId * 131) >>> 0), impactG)
    const tiltBefore = Math.round(d.imu.tilt_deg)
    d.imu.posture = 'fallen'
    d.imu.tilt_deg = 81
    d.imu.motion_score = 6
    d.postureLock = true
    d.sig.artifact = false
    d.sig.hrTarget = Math.min(d.baseHr + 50, d.cfg.reported.thr_high - 3) // 疼痛应激
    const ev = this._start(
      d,
      'fall',
      'critical',
      '端侧检测到跌倒冲击并静止',
      { impact_g: impactG, tilt_before_deg: tiltBefore, tilt_after_deg: 81, still_sec: 2.4, confidence: conf, acc_fs: 25 },
      Date.now(),
    )
    ev.meta.acc_mag_g = acc
    this._log(id, `触发跌倒：撞击 ${impactG} g · 置信度 ${Math.round(conf * 100)}% → 在事件流中打开「双轨回放」`)
    this._later(120000, () => {
      if (d.active.get('fall') === ev) this._resolveFall(d, '患者已自行起身，报警自动解除')
    })
    return ev
  }

  triggerArtifact(id, sec = 8) {
    const d = this.dev(id)
    d.sig.artifact = true
    d.imu.motion_artifact = true
    d.imu.motion_score = 74
    if (!d.postureLock) {
      d.imu.posture = 'walking'
      d.imu.tilt_deg = 84
      d.postureIn = Math.max(d.postureIn, Math.ceil(sec) + 20)
    }
    this._log(id, `体动伪影 ${sec}s：MPU6050 检测到剧烈晃动，心率仅供参考`)
    this._later(sec * 1000, () => {
      d.sig.artifact = false
      d.imu.motion_artifact = false
    })
  }

  triggerSymptom(id) {
    const d = this.dev(id)
    this._instant(d, 'symptom', 'info', '患者标记胸闷/心悸', { note: '患者标记胸闷/心悸' }, Date.now(), 1500)
    this._log(id, '患者短按 KEY2 症状打标 → 时间轴插入蓝色旗标')
  }

  triggerHighTemp(id, sec = 90) {
    const d = this.dev(id)
    if (d.active.has('env_temp')) return
    d.tempOverride = { to: 34.2 }
    const heat = 38.5
    this._start(d, 'env_temp', 'high', `环境温度 34.2°C，热应激指数 ${heat}°C`, { temp_c: 34.2, heat_index_c: heat }, Date.now())
    this._log(id, `高温预警 ${sec}s：AHT10 温度升至 34.2°C，热应激指数 ${heat}°C`)
    this._later(sec * 1000, () => {
      d.tempOverride = null
      const ev = d.active.get('env_temp')
      if (ev) this._end(d, ev)
    })
  }

  _doSwitch(d, from, to, reason, ms) {
    d.link.net = to
    d.link.switch_count++
    d.link.delay_ms = to === '4g' ? 150 + Math.round(Math.random() * 80) : 70 + Math.round(Math.random() * 30)
    this._instant(
      d,
      'net_switch',
      'info',
      to === '4g' ? `WiFi 链路异常，已自动切换至 4G（${ms} ms）` : `WiFi 恢复稳定，已平滑回切（${ms} ms）`,
      { from, to, reason, switch_ms: ms },
      Date.now(),
      800,
    )
    d.links.unshift({ t_ms: Date.now(), type: 'net_switch', from, to, reason, switch_ms: ms })
  }

  switchNet(id, to = null) {
    const d = this.dev(id)
    const policy = d.cfg.reported.net_policy
    const from = d.link.net
    const next = to ?? (from === 'wifi' ? '4g' : 'wifi')
    if ((next === '4g' && policy === 'wifi_only') || (next === 'wifi' && policy === '4g_only')) {
      throw new ApiError(`当前双网策略为 ${policy}，不允许切换到 ${next}`, { status: 400 })
    }
    if (next === from || !d.online) return null
    const ms = Math.round(620 + Math.random() * 900)
    this._doSwitch(d, from, next, next === '4g' ? 'pong_timeout' : 'wifi_recovered', ms)
    this._log(id, `WiFi → 4G 自动切换（${ms} ms）：同 boot_id 热切换，会话时间轴与活跃告警保留`)
    return next
  }

  outage(id, sec = 20) {
    const d = this.dev(id)
    if (!d.online) return false
    d.online = false
    const now = Date.now()
    d.outage = { startMs: now, endMs: now + sec * 1000 }
    this._log(id, `模拟断网 ${sec}s：实时流中断，ADC 250 Hz 持续写入 SDRAM 环形队列，L610 4G 建连中…`)
    this._later(3200, () => {
      if (d.online) return
      this._emitDev(d.id, { type: 'telemetry', device: this._buildSnap(d) })
    })
    this._later(sec * 1000, () => this._reconnect(d))
    return true
  }

  _reconnect(d) {
    if (d.online) return
    d.online = true
    const total = d.sdramBlocks.length
    const startSec = Math.floor(d.outage.startMs / 1000)
    d.outage = null
    if (d.cfg.reported.net_policy !== 'wifi_only' && d.link.net === 'wifi') this._doSwitch(d, 'wifi', '4g', 'pong_timeout', 840)
    d.snap = this._buildSnap(d)
    this._emitDev(d.id, { type: 'telemetry', device: d.snap })
    this._startBackfill(d, total, startSec)
    if (d.cfg.sync_state === 'offline') this._later(600, () => this._autoSync(d))
  }

  _startBackfill(d, total, startSec) {
    if (!total) return
    d.sdram = { pending_blocks: total, syncing: true, sync_pct: 0, total, synced: 0, startSec }
    const step = () => {
      const s = d.sdram
      if (!s.syncing) return
      s.synced = Math.min(s.total, s.synced + 2)
      s.pending_blocks = s.total - s.synced
      s.sync_pct = r1((s.synced / s.total) * 100)
      for (let i = s.synced - 2; i < s.synced; i++) {
        const sec = startSec + Math.floor(i / 5)
        const row = d.secRing.get(sec) ?? this._row(d, sec)
        d.hist.put(sec, { ...row, source: 'backfill' })
      }
      const done = s.synced >= s.total
      const msg = {
        type: 'backfill_progress',
        device_id: d.id,
        syncing: !done,
        synced_blocks: s.synced,
        pending_blocks: s.pending_blocks,
        total_blocks: s.total,
        sync_pct: s.sync_pct,
        filled_from_ms: s.startSec * 1000,
        filled_to_ms: (s.startSec + Math.floor(s.synced / 5)) * 1000,
        done,
      }
      if (done) {
        s.syncing = false
        s.pending_blocks = 0
        s.sync_pct = 100
        d.sdramBlocks = []
        d.links.unshift({
          t_ms: Date.now(),
          type: 'sdram_backfill',
          batch_id: 40 + d.link.switch_count,
          blocks: s.total,
          from_ms: s.startSec * 1000,
          to_ms: msg.filled_to_ms,
          duration_ms: Math.round((s.total * 1000) / 8),
          bytes: Math.round(s.total * 126),
        })
        this._log(d.id, `SDRAM 补传完成：${s.total} 块历史数据已缝合入库，趋势图缺口已填平`)
      }
      this._emitDev(d.id, msg)
    }
    const timer = setInterval(() => {
      try {
        step()
        if (!d.sdram.syncing) clearInterval(timer)
      } catch (e) {
        clearInterval(timer)
        console.error('[demo:backfill]', e)
      }
    }, 250)
    this.timers.add(timer)
    step()
  }

  /* ------------------------------------------------------------ 连环演练 */

  /** 一键连环演练：症状打标 → 心动过速 → 体动伪影 → 跌倒 → WiFi→4G → 断网/补传（约 80 s） */
  tour(id) {
    const d = this.dev(id)
    if (d.tour) return false
    const steps = [
      [0, () => this.triggerSymptom(id), '患者短按症状打标（蓝色旗标）'],
      [4000, () => this.setRhythm(id, 'tachy'), '心动过速 → 触发高危报警'],
      [15000, () => this.triggerArtifact(id, 8), '体动伪影干扰 8 s'],
      [25000, () => this.setRhythm(id, 'normal'), '心律恢复正常，高危报警解除'],
      [27500, () => this.triggerFall(id), '跌倒事件 → 在事件流中打开双轨回放'],
      [41000, () => this.switchNet(id), 'WiFi → 4G 自动切换'],
      [46000, () => this.outage(id, 20), '断网 20 s → SDRAM 缓存 → 重连补传'],
      [80000, () => this._log(id, '【演练】连环演练结束：可手动触发 SOS 体验「确认并安抚」闭环')],
    ]
    d.tour = steps.map(([ms, fn, text]) =>
      this._later(ms, () => {
        this._log(id, `【演练】${text}`)
        try {
          fn()
        } catch (e) {
          this._log(id, `【演练】步骤跳过：${e?.message ?? e}`)
        }
      }),
    )
    this._log(id, '开始连环演练（约 80 s，可随时停止）')
    return true
  }

  stopTour(id) {
    const d = this.dev(id)
    for (const t of d.tour ?? []) clearTimeout(t)
    if (d.tour) this._log(id, '连环演练已停止')
    d.tour = null
  }

  /* ------------------------------------------------------------ 指令与配置 */

  sendCmd(id, op, params = {}) {
    const d = this.dev(id)
    const now = Date.now()
    const cmd = {
      cmd_id: this.nextCmdId++,
      device_id: id,
      op,
      params,
      operator: displayName() || '演示医生',
      status: d.online ? 'sent' : 'queued',
      rtt_ms: null,
      sent_at_ms: now,
      acked_at_ms: null,
      message: d.online ? 'sent' : 'device offline, queued',
    }
    d.cmds.unshift(cmd)
    this._emitDev(id, { type: 'cmd_update', cmd: { ...cmd } })
    if (d.online) {
      this._later(68 + Math.round(Math.random() * 22), () => this._ackCmd(d, cmd))
    }
    return { ...cmd }
  }

  _ackCmd(d, cmd) {
    const now = Date.now()
    const p = cmd.params ?? {}
    let ok = true
    let message = 'applied'
    switch (cmd.op) {
      case 'beep':
        message = `beep ${p.pattern ?? 'page'}${p.tts ? ` · tts="${p.tts}"` : ''}`
        break
      case 'mute':
        d.muteUntil = now + (Number(p.duration_s) || 60) * 1000
        message = `muted ${Number(p.duration_s) || 60}s`
        break
      case 'set_dac':
        d.sig.dac = !!p.enabled
        d.synth._dacInit = false
        message = p.enabled ? 'dac self-test on' : 'adc live'
        break
      case 'set_net': {
        const policy = NET_POLICIES.includes(p.policy) ? p.policy : 'auto'
        d.cfg.reported.net_policy = policy
        d.cfg.desired.net_policy = policy
        message = `net_policy=${policy}`
        if (d.online && ((policy === 'wifi_only' && d.link.net === '4g') || (policy === '4g_only' && d.link.net === 'wifi'))) {
          this._doSwitch(d, d.link.net, policy === 'wifi_only' ? 'wifi' : '4g', 'policy', 920)
        }
        break
      }
      case 'sos_ack':
        d.sos_active = false
        message = 'sos acked, buzzer off'
        this._later(900, () => {
          const ev = d.active.get('sos')
          if (ev) {
            ev.ack_note = ev.ack_note || p.note || '医护已响应'
            this._end(d, ev)
          }
        })
        break
      case 'set_cfg': {
        const rep = { ...d.cfg.reported }
        for (const k of CFG_KEYS) if (k in p) rep[k] = p[k]
        if (p.cfg_ver != null) rep.cfg_ver = p.cfg_ver
        if (rep.fs !== d.fs) {
          d.fs = rep.fs
          d.n = rep.fs / 5
        }
        d.cfg.reported = rep
        d.cfg.sync_state = 'synced'
        d.sig.dac = false
        cmd.saved_eeprom = true
        cmd.cfg_ver = rep.cfg_ver
        this._emitDev(d.id, {
          type: 'config_shadow',
          device_id: d.id,
          config_shadow: { desired: { ...d.cfg.desired }, reported: { ...rep }, sync_state: 'synced' },
        })
        break
      }
      default:
        ok = false
        message = `unsupported op: ${cmd.op}`
    }
    cmd.status = ok ? 'acked' : 'failed'
    cmd.rtt_ms = now - cmd.sent_at_ms
    cmd.acked_at_ms = now
    cmd.message = message
    this._emitDev(d.id, { type: 'cmd_update', cmd: { ...cmd } })
  }

  _autoSync(d) {
    const desired = d.cfg.desired
    d.cfg.sync_state = 'pending'
    this._emitShadow(d)
    this.sendCmd(d.id, 'set_cfg', { cfg_ver: desired.cfg_ver, ...desired })
    this._log(d.id, `设备重连：检测到 cfg_ver 落后，自动下发 set_cfg v${desired.cfg_ver}`)
  }

  _emitShadow(d) {
    this._emitDev(d.id, {
      type: 'config_shadow',
      device_id: d.id,
      config_shadow: { desired: { ...d.cfg.desired }, reported: { ...d.cfg.reported }, sync_state: d.cfg.sync_state },
    })
  }

  putConfig(id, patch) {
    const d = this.dev(id)
    const sh = d.cfg
    const desired = { ...sh.desired }
    for (const k of CFG_KEYS) if (k in patch) desired[k] = patch[k]
    if (!(desired.thr_low < desired.thr_high)) throw new ApiError('参数校验失败：心率下限必须小于上限', { status: 422 })
    if (!(desired.temp_low < desired.temp_high)) throw new ApiError('参数校验失败：温度下限必须小于上限', { status: 422 })
    if (![250, 500].includes(Number(desired.fs))) throw new ApiError('参数校验失败：fs 仅支持 250 / 500', { status: 422 })
    if (!['low', 'medium', 'high'].includes(desired.fall_sens)) throw new ApiError('参数校验失败：fall_sens 非法', { status: 422 })
    if (!NET_POLICIES.includes(desired.net_policy)) throw new ApiError('参数校验失败：net_policy 非法', { status: 422 })
    desired.cfg_ver = (sh.desired.cfg_ver ?? 0) + 1
    sh.desired = desired
    let cmd = null
    if (d.online) {
      sh.sync_state = 'pending'
      this._emitShadow(d)
      cmd = this.sendCmd(id, 'set_cfg', { cfg_ver: desired.cfg_ver, ...desired })
      this._log(id, `下发配置 v${desired.cfg_ver} → 约 80 ms RTT → STM32 写入 24C02 → synced`)
    } else {
      sh.sync_state = 'offline'
      this._emitShadow(d)
      this._log(id, `设备离线：配置 v${desired.cfg_ver} 已保存为 desired，待上线自动同步`)
    }
    return { config_shadow: { desired: { ...sh.desired }, reported: { ...sh.reported }, sync_state: sh.sync_state }, cmd }
  }

  /* ------------------------------------------------------------ 回放与导出 */

  replay(eventId) {
    const { d, ev } = this.findEvent(eventId)
    const fs = ev._fs ?? d.fs
    const rand = mulberry32((eventId * 7919 + 17) >>> 0)
    const base = ev.hr_trigger > 0 ? ev.hr_trigger : d.baseHr
    const syn = new EcgSynth(rand, base)
    const notch = d.cfg.reported.notch_50hz
    const sig = { hr: d.baseHr, pvc: false, leadOff: false, hum: d.sig.hum, humAmp: notch ? 11 : 380, artifact: false, dac: false }
    const N = fs * 10
    const samples = new Array(N)
    let armed = false
    for (let i = 0; i < N; i++) {
      const ts = i / fs
      const after = ts >= 5
      switch (ev.kind) {
        case 'tachy':
          sig.hr = d.baseHr + (Math.max(base, 150) - d.baseHr) * clamp((ts - 4.4) / 1.6, 0, 1)
          break
        case 'brady':
          sig.hr = d.baseHr + (Math.min(base, 44) - d.baseHr) * clamp((ts - 4.4) / 1.6, 0, 1)
          break
        case 'fall':
          sig.hr = d.baseHr + 44 * clamp((ts - 5) / 1.2, 0, 1) - 10 * clamp((ts - 7) / 3, 0, 1)
          break
        case 'lead_off':
          sig.leadOff = after
          break
        case 'arrhythmia':
        case 'symptom':
          sig.pvc = after
          if (after && !armed) {
            armed = true
            syn.countdown = 0
          }
          break
        default:
          break
      }
      samples[i] = toAdc(syn.next(sig, 1 / fs))
    }
    const acc =
      ev.has_acc || ev.kind === 'fall'
        ? ev.meta?.acc_mag_g?.length
          ? ev.meta.acc_mag_g
          : genAccEnvelope(rand, ev.meta?.impact_g ?? 3.42)
        : []
    return {
      id: ev.id,
      device_id: ev.device_id,
      kind: ev.kind,
      label: ev.label,
      t_start_ms: ev.t_start_ms,
      fs,
      samples,
      acc_fs: 25,
      acc_mag_g: acc,
      meta: { ...(ev.meta ?? {}) },
    }
  }

  exportCsv(id, q) {
    const rows = this.queryVitals(id, q)
    const head = 'timestamp_ms,iso_time,device,hr_bpm,rr_ms,sqi,posture,motion_score,temp_c,humi_pct,press_hpa,lux,env_level,net,source'
    const lines = [head]
    for (const r of rows) {
      lines.push(
        [
          r.t_ms,
          new Date(r.t_ms).toISOString(),
          id,
          r.hr ?? '',
          r.rr_ms ?? '',
          r.sqi,
          r.posture,
          r.motion_score,
          r.temp_c,
          r.humi_pct,
          r.press_hpa,
          r.lux,
          r.env_level,
          r.net,
          r.source,
        ].join(','),
      )
    }
    return new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
  }

  /* ------------------------------------------------------------ 查询 */

  normRange(q = {}, defSec) {
    const now = Date.now()
    const n = (v, d) => {
      if (v == null || v === '') return d
      const x = Number(v)
      return Number.isFinite(x) ? (x < 1e12 ? x * 1000 : x) : d
    }
    return { from: n(q.from, now - defSec * 1000), to: n(q.to, now) }
  }

  queryVitals(id, q = {}) {
    const d = this.dev(id)
    const { from, to } = this.normRange(q, 3600)
    const limit = Math.max(1, Number(q.limit) || 3600)
    return d.hist.rows(Math.floor(from / 1000), Math.floor(to / 1000), limit)
  }

  queryEvents(id, q = {}) {
    const d = this.dev(id)
    const { from, to } = this.normRange(q, 86400)
    const limit = Math.max(1, Number(q.limit) || 100)
    const kinds = q.kind ? String(q.kind).split(',').filter(Boolean) : null
    const sevs = q.severity ? String(q.severity).split(',').filter(Boolean) : null
    const out = []
    for (const ev of d.events) {
      if (ev.t_start_ms < from || ev.t_start_ms > to) continue
      if (kinds && !kinds.includes(ev.kind)) continue
      if (sevs && !sevs.includes(ev.severity)) continue
      if (q.state && ev.state !== q.state) continue
      out.push({ ...ev, meta: { ...(ev.meta ?? {}) } })
      if (out.length >= limit) break
    }
    return out
  }

  /* 控制台用的状态摘要 */
  describe(id) {
    const d = this.devices.get(id)
    if (!d) return null
    return {
      online: d.online,
      rhythm: d.sig.mode,
      hum: d.sig.hum,
      sos: d.sos_active,
      fall: d.active.has('fall'),
      artifact: d.sig.artifact,
      net: d.link.net,
      syncing: d.sdram.syncing,
      sync_pct: d.sdram.sync_pct,
      // 断网期间设备无法上报，此处给出仿真真值（已写入 SDRAM 的块数）供演练日志展示
      pending: d.outage ? d.sdramBlocks.length : d.sdram.pending_blocks,
      outageLeft: d.outage ? Math.max(0, Math.ceil((d.outage.endMs - Date.now()) / 1000)) : 0,
      tour: !!d.tour,
    }
  }
}

const NET_POLICIES = ['auto', 'wifi_only', '4g_only']

/* ------------------------------------------------------------------ 虚拟 REST */

function makeApi(eng) {
  const snaps = () => [...eng.devices.values()].map((d) => eng._buildSnap(d))
  const getValidShare = (token) => {
    const sh = eng.sharesByToken.get(token)
    if (!sh) throw new ApiError('分享链接不存在', { status: 404 })
    if (sh.revoked || (sh.expires_at_ms != null && sh.expires_at_ms <= Date.now())) {
      throw new ApiError('分享链接已过期或已吊销', { status: 410 })
    }
    return sh
  }
  return {
    async health() {
      await lat()
      const all = snaps()
      return { ok: true, ts_ms: Date.now(), devices_online: all.filter((s) => s.online).length, devices_total: all.length }
    },
    /* ----------------------------- §2.2 账号鉴权 ----------------------------- */
    async authConfig() {
      await lat()
      return { allow_register: true }
    },
    async login(username) {
      await sleep(100)
      const u = String(username || 'demo').trim()
      return {
        token: `demo.${eng._randToken(16)}`,
        user: { id: 1, username: u, display_name: u === 'demo' ? '演示医生' : u, is_admin: true, created_at_ms: Date.now() },
        expires_at_ms: Date.now() + 7 * 86400_000,
      }
    },
    async register(body = {}) {
      await sleep(100)
      const u = String(body.username || 'demo').trim()
      return {
        token: `demo.${eng._randToken(16)}`,
        user: { id: 1, username: u, display_name: body.display_name || u, is_admin: false, created_at_ms: Date.now() },
        expires_at_ms: Date.now() + 7 * 86400_000,
      }
    },
    async me() {
      await lat()
      return { authenticated: isAuthed(), user: auth.user }
    },
    async changePassword() {
      await lat()
      return { ok: true }
    },

    /* ----------------------------- §3.1 设备管理 ----------------------------- */
    async devices() {
      await lat()
      return { devices: snaps() }
    },
    async createDevice(body = {}) {
      await lat()
      const rawId = String(body.device_id || '').trim()
      const id = rawId || `ecg-${String(eng.devices.size + 1).padStart(2, '0')}`
      if (eng.devices.has(id)) throw new ApiError(`设备 ID「${id}」已存在`, { status: 409 })
      const d = eng._makeDevice(eng.devices.size, id, {
        bed_name: body.bed_name || `${id} · 新建监护`,
        patient_note: body.patient_note || '',
      })
      genDay(d.hist, PROFILES['ecg-01'], Date.now())
      d.snap = eng._buildSnap(d)
      eng.devices.set(id, d)
      eng.ids.push(id)
      eng.devSocks.set(id, new Set())
      return { device: eng._buildSnap(d), device_token: d.deviceToken }
    },
    async bindDevice(body = {}) {
      await lat()
      const id = String(body.device_id || '').trim()
      const tok = String(body.device_token || '').trim()
      if (!id || !tok) throw new ApiError('请填写设备 ID 与密钥', { status: 422 })
      if (eng.devices.has(id)) throw new ApiError('该设备已被认领', { status: 409 })
      const d = eng._makeDevice(eng.devices.size, id, {
        bed_name: body.bed_name || `${id} · 已认领设备`,
        device_token: tok,
      })
      genDay(d.hist, PROFILES['ecg-01'], Date.now())
      d.snap = eng._buildSnap(d)
      eng.devices.set(id, d)
      eng.ids.push(id)
      eng.devSocks.set(id, new Set())
      return { device: eng._buildSnap(d) }
    },
    async device(id) {
      await lat()
      const d = eng.dev(id)
      return { ...eng._buildSnap(d), active_events: [...d.active.values()] }
    },
    async patchDevice(id, body) {
      await lat()
      const d = eng.dev(id)
      if (typeof body?.bed_name === 'string' && body.bed_name.trim()) d.name = body.bed_name.trim()
      if (typeof body?.patient_note === 'string') d.note = body.patient_note.trim()
      return eng._buildSnap(d)
    },
    async deleteDevice(id) {
      await lat()
      eng.dev(id)
      eng.devices.delete(id)
      eng.ids = eng.ids.filter((x) => x !== id)
      eng.devSocks.delete(id)
      for (const [tok, sh] of eng.sharesByToken.entries()) {
        if (sh.device_id === id) eng.sharesByToken.delete(tok)
      }
      return { ok: true }
    },
    async deviceCredentials(id) {
      await lat()
      const d = eng.dev(id)
      return { device_id: d.id, device_token: d.deviceToken, tcp_port: 9000 }
    },
    async rotateDeviceToken(id) {
      await lat()
      const d = eng.dev(id)
      d.deviceToken = eng._randToken(32)
      return { device_id: d.id, device_token: d.deviceToken }
    },

    /* ----------------------------- §3.2 家人共享 ----------------------------- */
    async members(id) {
      await lat()
      const d = eng.dev(id)
      return d.members.map((m) => ({ ...m }))
    },
    async addMember(id, body = {}) {
      await lat()
      const d = eng.dev(id)
      const u = String(body.username || '').trim()
      if (!u) throw new ApiError('请输入用户名', { status: 422 })
      if (d.members.some((m) => m.username === u)) throw new ApiError('该用户已是设备共享成员', { status: 409 })
      const m = {
        user_id: eng.nextMemberUserId++,
        username: u,
        display_name: u,
        role: body.role === 'manager' ? 'manager' : 'viewer',
        created_at_ms: Date.now(),
      }
      d.members.push(m)
      return { ...m }
    },
    async updateMember(id, userId, body = {}) {
      await lat()
      const d = eng.dev(id)
      const m = d.members.find((x) => String(x.user_id) === String(userId))
      if (!m) throw new ApiError('成员不存在', { status: 404 })
      if (m.role === 'owner') throw new ApiError('不能修改拥有者角色', { status: 400 })
      m.role = body.role === 'manager' ? 'manager' : 'viewer'
      return { ...m }
    },
    async removeMember(id, userId) {
      await lat()
      const d = eng.dev(id)
      const idx = d.members.findIndex((x) => String(x.user_id) === String(userId))
      if (idx >= 0 && d.members[idx].role !== 'owner') d.members.splice(idx, 1)
      return { ok: true }
    },

    /* ----------------------------- §3.3 临时分享 ----------------------------- */
    async shares(id) {
      await lat()
      const d = eng.dev(id)
      return d.shares.map((s) => ({ ...s }))
    },
    async createShare(id, body = {}) {
      await lat()
      const d = eng.dev(id)
      const now = Date.now()
      const ttl = body.ttl_hours != null ? Number(body.ttl_hours) : null
      const item = {
        id: eng.nextShareId++,
        device_id: d.id,
        token: `shr_${eng._randToken(20)}`,
        label: String(body.label || '').trim() || `${d.name} 临时分享`,
        created_by: auth.user?.username || 'demo',
        created_at_ms: now,
        expires_at_ms: ttl ? now + ttl * 3600_000 : null,
        revoked: false,
        view_count: 0,
        last_viewed_at_ms: null,
      }
      d.shares.unshift(item)
      eng.sharesByToken.set(item.token, item)
      return { ...item }
    },
    async revokeShare(id, shareId) {
      await lat()
      const d = eng.dev(id)
      const s = d.shares.find((x) => String(x.id) === String(shareId))
      if (s) s.revoked = true
      return { ok: true }
    },
    async shareInfo(shareToken) {
      await lat()
      const sh = getValidShare(shareToken)
      sh.view_count = (sh.view_count ?? 0) + 1
      sh.last_viewed_at_ms = Date.now()
      const d = eng.dev(sh.device_id)
      const snap = { ...eng._buildSnap(d), my_role: 'share' }
      delete snap.config_shadow
      return {
        share: { label: sh.label, expires_at_ms: sh.expires_at_ms, device_id: sh.device_id },
        device: snap,
        active_events: [...d.active.values()],
      }
    },
    async shareVitals(shareToken, q) {
      await lat()
      const sh = getValidShare(shareToken)
      return eng.queryVitals(sh.device_id, q)
    },
    async shareEvents(shareToken, q) {
      await lat()
      const sh = getValidShare(shareToken)
      return eng.queryEvents(sh.device_id, q)
    },
    async shareReplay(shareToken, eventId) {
      await lat()
      const sh = getValidShare(shareToken)
      const found = eng.findEvent(Number(eventId))
      if (found.d.id !== sh.device_id) throw new ApiError('事件不存在', { status: 404 })
      return eng.replay(Number(eventId))
    },

    /* ----------------------------- §4 报警规则引擎 --------------------------- */
    async alarmPresets() {
      await lat()
      return DEFAULT_ALARM_PRESETS.map((p) => ({ ...p, conditions: p.conditions.map((c) => ({ ...c })) }))
    },
    async rules(id) {
      await lat()
      const d = eng.dev(id)
      return d.rules.map((r) => ({ ...r }))
    },
    async createRule(id, body = {}) {
      await lat()
      const d = eng.dev(id)
      const now = Date.now()
      const rule = {
        ...body,
        id: eng.nextRuleId++,
        device_id: d.id,
        created_at_ms: now,
        updated_at_ms: now,
      }
      d.rules.unshift(rule)
      return { ...rule }
    },
    async updateRule(id, ruleId, body = {}) {
      await lat()
      const d = eng.dev(id)
      const idx = d.rules.findIndex((r) => String(r.id) === String(ruleId))
      if (idx < 0) throw new ApiError('报警规则不存在', { status: 404 })
      const updated = { ...d.rules[idx], ...body, id: d.rules[idx].id, device_id: d.id, updated_at_ms: Date.now() }
      d.rules[idx] = updated
      return { ...updated }
    },
    async deleteRule(id, ruleId) {
      await lat()
      const d = eng.dev(id)
      d.rules = d.rules.filter((r) => String(r.id) !== String(ruleId))
      return { ok: true }
    },

    /* ----------------------------- §5 通用 HTTP 通知通道 --------------------- */
    async notifyPresets() {
      await lat()
      return { presets: DEFAULT_NOTIFY_PRESETS, placeholders: PLACEHOLDERS }
    },
    async notifyChannels() {
      await lat()
      return eng.notifyChannels.map((c) => ({ ...c }))
    },
    async createNotifyChannel(body = {}) {
      await lat()
      const now = Date.now()
      const ch = {
        ...body,
        id: eng.nextChannelId++,
        owner_user_id: 1,
        created_at_ms: now,
        updated_at_ms: now,
      }
      eng.notifyChannels.unshift(ch)
      return { ...ch }
    },
    async updateNotifyChannel(channelId, body = {}) {
      await lat()
      const idx = eng.notifyChannels.findIndex((c) => String(c.id) === String(channelId))
      if (idx < 0) throw new ApiError('通知通道不存在', { status: 404 })
      const updated = { ...eng.notifyChannels[idx], ...body, id: eng.notifyChannels[idx].id, updated_at_ms: Date.now() }
      eng.notifyChannels[idx] = updated
      return { ...updated }
    },
    async deleteNotifyChannel(channelId) {
      await lat()
      eng.notifyChannels = eng.notifyChannels.filter((c) => String(c.id) !== String(channelId))
      for (const d of eng.devices.values()) {
        for (const r of d.rules) r.channel_ids = (r.channel_ids ?? []).filter((x) => String(x) !== String(channelId))
      }
      return { ok: true }
    },
    async testNotifyChannel(channelId, body = {}) {
      await sleep(160 + Math.random() * 140)
      const ch = eng.notifyChannels.find((c) => String(c.id) === String(channelId))
      if (!ch) throw new ApiError('通知通道不存在', { status: 404 })
      const devId = body.device_id || eng.ids[0] || 'ecg-01'
      const d = eng.devices.get(devId)
      const latency = Math.round(72 + Math.random() * 90)
      const res = {
        ok: true,
        status_code: 200,
        latency_ms: latency,
        response_preview: JSON.stringify({
          code: 200,
          message: 'success (demo simulated)',
          method: ch.request_method,
          target_url: ch.url,
          device: d?.bed_name ?? devId,
        }),
        error: null,
      }
      eng.notifyLogs.unshift({
        id: eng.nextLogId++,
        channel_id: ch.id,
        channel_name: ch.name,
        device_id: devId,
        rule_name: '手动测试',
        title: `【${d?.bed_name ?? devId}】通道连通性测试通知`,
        ...res,
        created_at_ms: Date.now(),
      })
      return res
    },
    async notifyLogs(q = {}) {
      await lat()
      const limit = Math.max(1, Number(q.limit) || 50)
      let out = eng.notifyLogs
      if (q.channel_id) out = out.filter((l) => String(l.channel_id) === String(q.channel_id))
      if (q.device_id) out = out.filter((l) => String(l.device_id) === String(q.device_id))
      return out.slice(0, limit).map((l) => ({ ...l }))
    },

    /* ----------------------------- §6 原有监护核心接口 ----------------------- */
    async vitals(id, q) {
      await lat()
      return eng.queryVitals(id, q)
    },
    async events(id, q) {
      await lat()
      return eng.queryEvents(id, q)
    },
    async allEvents(q = {}) {
      await lat()
      const { from, to } = eng.normRange(q, 86400)
      const limit = Math.max(1, Number(q.limit) || 100)
      const ids = q.device ? [String(q.device)] : eng.ids
      const out = []
      for (const id of ids) out.push(...eng.queryEvents(id, { ...q, from, to, limit: 10000 }))
      out.sort((a, b) => b.t_start_ms - a.t_start_ms)
      return out.slice(0, limit)
    },
    async replay(eventId) {
      await lat()
      return eng.replay(Number(eventId))
    },
    async ack(eventId, body = {}) {
      await lat()
      return eng.ackEvent(Number(eventId), body)
    },
    async config(id) {
      await lat()
      const d = eng.dev(id)
      return { desired: { ...d.cfg.desired }, reported: { ...d.cfg.reported }, sync_state: d.cfg.sync_state }
    },
    async putConfig(id, patch) {
      await lat()
      return eng.putConfig(id, patch)
    },
    async cmd(id, op, params = {}) {
      await lat()
      if (!op) throw new ApiError('缺少 op', { status: 422 })
      return eng.sendCmd(id, op, params)
    },
    async cmds(id, limit = 50) {
      await lat()
      const d = eng.dev(id)
      return d.cmds.slice(0, Math.max(1, Number(limit) || 50)).map((c) => ({ ...c }))
    },
    async links(id, limit = 50) {
      await lat()
      const d = eng.dev(id)
      return d.links.slice(0, Math.max(1, Number(limit) || 50)).map((l) => ({ ...l }))
    },
    async exportCsv(id, q) {
      await lat()
      return eng.exportCsv(id, q)
    },
  }
}
