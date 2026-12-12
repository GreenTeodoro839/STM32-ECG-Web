import { ApiClient } from './api.js';
import { DemoClient } from './demo.js';
import { ECGChart, accEnvelopeChart, sparkline, trendChart } from './charts.js';
import { SpectrumChart } from './spectrum.js';
import { icon } from './icons.js';
import { renderHistory, mountHistory } from './history.js';
import { createNotificationUI, describeRule } from './notifications.js';
import { renderSharingTab, mountSharingTab, shareStatusInfo } from './sharing.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const positive = v => Number(v) > 0 ? v : null;
const rhythmLabels={0:'等待设备上报',1:'窦性心律正常',2:'心动过速',3:'心动过缓',4:'心律不齐 / 疑似早搏',5:'导联脱落 / 无信号'};
const val = (v, digits = 0) => v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(digits);
const storage = {
  read(key, session = false) { try { return JSON.parse((session ? sessionStorage : localStorage).getItem(key)); } catch { return null; } },
  write(key, value, session = false) { try { (session ? sessionStorage : localStorage).setItem(key, JSON.stringify(value)); } catch {} },
  remove(key, session = false) { try { (session ? sessionStorage : localStorage).removeItem(key); } catch {} }
};
const fmt = (ms, full = false) => !ms ? '—' : new Date(ms).toLocaleString('zh-CN', full ? {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false} : {hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const dateLabel = () => new Date().toLocaleDateString('zh-CN', {year:'numeric',month:'2-digit',day:'2-digit'}).replaceAll('/', '.');
const relative = ms => !ms ? '尚未连接' : Date.now()-ms < 5000 ? '刚刚更新' : Date.now()-ms < 60000 ? `${Math.floor((Date.now()-ms)/1000)} 秒前` : Date.now()-ms < 3600000 ? `${Math.floor((Date.now()-ms)/60000)} 分钟前` : fmt(ms, true);
const kindNames = {sos:'紧急呼叫',fall:'跌倒告警',tachy:'心动过速',brady:'心动过缓',arrhythmia:'心律不齐',lead_off:'导联脱落',symptom:'症状标记',env_temp:'环境温度异常',env_humi:'环境湿度异常',env_pressure:'气压变化',offline:'设备离线'};
const severityNames = {info:'提示',warn:'关注',high:'高',critical:'紧急'};
const roleNames = {owner:'拥有者',manager:'协作管理',viewer:'只读查看'};
const muteSourceNames = {remote_cmd:'云端指令',ap3216c_wave:'挥手',key:'按键',device:'设备上报'};
const postureNames = {unknown:'未知',supine:'平躺',sitting:'静坐',standing:'站立',walking:'活动',fallen:'疑似跌倒'};
const envLevelNames = {comfort:'环境舒适',warn:'环境预警',danger:'环境异常'};
const envLevelTypes = {comfort:'',warn:'warn',danger:'high'};
const lightStateNames = {day:'白天',dim:'偏暗',night:'夜间'};
const pressTrendNames = {stable:'平稳',rising:'上升',falling:'下降'};
const pressTrendArrows = {stable:'→',rising:'↗',falling:'↘'};
const finite = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const envBadgeHtml = env => env?.env_level && envLevelNames[env.env_level] ? badge(envLevelNames[env.env_level], envLevelTypes[env.env_level] || '') : '<span class="legend">设备上报</span>';
const motionLabel = imu => {
  if (!imu) return '—';
  if (imu.motion_artifact) return '体动干扰';
  if (!finite(imu.motion_score)) return '—';
  return Math.round(Number(imu.motion_score)) >= 20 ? '轻度活动' : '平静';
};
const tiltSub = imu => finite(imu?.tilt_deg) ? `· ${Math.round(Number(imu.tilt_deg))}°` : '';
const heatSub = env => finite(env?.heat_index_c) ? `· 体感 ${val(env.heat_index_c, 1)}°` : '';
const pressTrendSub = env => finite(env?.press_hpa) && env?.press_trend && pressTrendNames[env.press_trend] ? `· ${pressTrendArrows[env.press_trend]} ${pressTrendNames[env.press_trend]}` : '';
const lightStateSub = env => finite(env?.lux) && env?.light_state && lightStateNames[env.light_state] ? `· ${lightStateNames[env.light_state]}` : '';
function eventSensorMetaHtml(event, meta = {}) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const items = [];
  if (event.kind === 'fall') {
    if (finite(m.impact_g)) items.push(['冲击峰值', `${val(m.impact_g, 2)} g`]);
    if (finite(m.tilt_before_deg) || finite(m.tilt_after_deg)) items.push(['倾角变化', `${val(m.tilt_before_deg)}° → ${val(m.tilt_after_deg)}°`]);
    if (finite(m.still_sec)) items.push(['静止确认', `${val(m.still_sec, 1)} 秒`]);
    if (finite(m.confidence)) items.push(['判定置信度', `${Math.round(Number(m.confidence) * 100)} %`]);
  } else if (event.kind === 'env_temp') {
    if (finite(m.temp_c)) items.push(['触发温度', `${val(m.temp_c, 1)} °C`]);
    if (finite(m.heat_index_c)) items.push(['体感热指数', `${val(m.heat_index_c, 1)} °C`]);
  } else if (event.kind === 'env_humi') {
    if (finite(m.humi_pct)) items.push(['触发湿度', `${val(m.humi_pct, 1)} %`]);
  } else if (event.kind === 'env_pressure') {
    if (finite(m.press_hpa)) items.push(['当前气压', `${val(m.press_hpa, 1)} hPa`]);
    if (finite(m.delta_1h_hpa)) items.push(['1 小时变化', `${Number(m.delta_1h_hpa) > 0 ? '+' : ''}${val(m.delta_1h_hpa, 1)} hPa`]);
  }
  if (!items.length) return '';
  return `<dl class="modal-meta sensor-meta">${items.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`;
}
const sourceNames = {edge:'设备上报',offline:'离线监测',cloud:'离线监测'};
const sourceName = source => sourceNames[source] || '设备上报';
const routes = {monitor:{title:'实时监测',icon:'pulse'},history:{title:'历史数据',icon:'history'},events:{title:'事件中心',icon:'bell'},devices:{title:'设备管理',icon:'device'},settings:{title:'系统设置',icon:'settings'}};
function parseRoute(hash) {
  const name=String(hash||'').replace(/^#\/?/,'').split('?')[0];
  const share=name.match(/^share\/([^/?#]+)(?:\/(monitor|history|events))?$/);
  if(share){
    let token=share[1];
    try{token=decodeURIComponent(token);}catch{}
    return {route:'share',shareToken:token,shareTab:share[2]||'monitor'};
  }
  return {route:routes[name]?name:'monitor',shareToken:'',shareTab:'monitor'};
}
const prefs = {...{seconds:5,amplitude:1,pageSize:8,showFrameRate:false,spectrumScale:'db',spectrumSize:512}, ...(storage.read('xinji.preferences') || {})};
if (![5,10].includes(prefs.seconds)) prefs.seconds = 5;
if (![8,15,30].includes(prefs.pageSize)) prefs.pageSize = 8;
if (!['db','linear'].includes(prefs.spectrumScale)) prefs.spectrumScale = 'db';
if (![512,1024].includes(prefs.spectrumSize)) prefs.spectrumSize = 512;
const NOTCH_50HZ_FLAG = 0x04;
const state = {
  client:null, user:null, devices:[], device:null, events:[], history:[], recent:[], rules:[], commands:[],
  route:'monitor', eventsTab:'records', eventFilter:'all', severity:'', historyHours:1, historyRange:null, historyLoadedRange:null,
  eventPage:1, deviceFilter:'all', deviceQuery:'', settingsTab:'connection',
  connection:'connecting', loading:true, pageLoading:false, error:'', eventError:'', historyError:'',
  paused:false, signalAt:0, chart:null, modalChart:null, pageCleanup:null, modalCleanup:null, modalInvoker:null,
  spectrumChart:null, notchBusy:false,
  unsubscribe:null, deviceEpoch:0, deviceRevision:0, eventsRevision:0, routeEpoch:0, blocks:[], authenticated:true, authOpening:false,
  commandsLoaded:false, config:null,
  shareToken:'', shareInfo:null, shareTab:'monitor', shareError:'', shareErrorCode:0, shareClient:null,
  managedShareId:'', managedShareToken:''
};
let refreshTimer;
let trendObserver;
let trendRaf;
let liveUpdateTimer;
const htmlCache = new WeakMap();
function setText(el, text) { if(el && el.textContent!==String(text))el.textContent=String(text); }
function setHTML(el, html) { if(el && htmlCache.get(el)!==html){el.innerHTML=html;htmlCache.set(el,html);} }
function scheduleLiveUpdate() { if(!liveUpdateTimer)liveUpdateTimer=setTimeout(()=>{liveUpdateTimer=0;updateLive();},250); }
let clientGeneration = 0;
let ruleRevision = 0;
const ruleWrites = new Map();
const ruleWriteKey = (id,deviceId=state.device?.device_id) => `${deviceId}/${id}`;
const ruleBusy = rule => ruleWrites.get(ruleWriteKey(rule.id))?.client===state.client;
const manage = d => ['owner','manager'].includes((d || state.device)?.my_role);
const owner = d => (d || state.device)?.my_role === 'owner';
const demo = () => state.client?.mode === 'demo';
const hasDevice = () => !!state.device;
const badge = (text, type = '') => `<span class="badge ${esc(type)}">${esc(text)}</span>`;
const notifications = createNotificationUI({
  getClient:()=>state.client,
  getDevice:()=>state.device,
  canManage:()=>manage(),
  showModal,closeModal,toast,
  onRulesChanged:async()=>{++ruleRevision;if(state.route==='events'&&state.eventsTab==='rules')await loadRouteData();},
  onGoChannels:()=>{state.eventsTab='channels';if(state.route==='events'){renderPage();loadRouteData();}else location.hash='#/events';},
  onRender:()=>{if(state.route==='events'&&state.eventsTab==='channels')renderPage();}
});

function toast(message, error = false) {
  const el = document.createElement('div'); el.className = `toast${error?' error':''}`;
  el.setAttribute('role', error ? 'alert' : 'status'); el.innerHTML = `${icon(error?'alert':'checkCircle',18)}<span>${esc(message)}</span>`;
  $('#toast-root').append(el); setTimeout(() => el.remove(), 5500);
}
function savePrefs() { storage.write('xinji.preferences', prefs); }
function errorText(error) { return error?.message || '操作未完成，请稍后重试。'; }
function navItem(key) { return `<a class="nav-link ${state.route===key?'active':''}" href="#/${key}" ${state.route===key?'aria-current="page"':''}>${icon(routes[key].icon)}<span>${routes[key].title}</span>${key==='events'?'<span id="nav-event-count" class="nav-count hidden"></span>':''}</a>`; }
function renderShell() {
  $('#app').innerHTML = `<div class="app-shell">
    <aside class="sidebar" id="sidebar" aria-label="主导航">
      <a class="brand" href="#/monitor" aria-label="心迹，返回实时监测"><span class="brand-symbol">${icon('pulse',27)}</span><span><span class="brand-name">心迹</span><span class="brand-sub" style="display:block">ECG MONITOR</span></span></a>
      <div class="nav-label">监测工作台</div><nav class="nav-items">${['monitor','history','events','devices'].map(navItem).join('')}</nav>
      <div class="sidebar-bottom"><nav>${navItem('settings')}</nav>
        <div class="sidebar-status"><div class="sidebar-status-title">${icon('server',15)}<span id="sidebar-mode">${demo()?'演示工作台':'设备服务'}</span></div><p id="sidebar-mode-desc">${demo()?'使用模拟数据体验完整流程':'已启用真实设备数据连接'}</p><button data-action="connect">${icon('link',13)}${demo()?'登录设备账户':'账户设置'}</button></div>
        <div class="profile"><div class="avatar">${icon('user',18)}</div><div class="profile-text"><strong id="profile-name">${esc(demo()?'演示用户':state.user?.display_name||state.user?.username||'未登录')}</strong><small>${demo()?'课程设计 · 展示模式':'ECG 监测工作台'}</small></div><button class="icon-button" data-action="account" aria-label="账户设置">${icon('settings',16)}</button></div>
      </div>
    </aside><button class="sidebar-overlay" id="sidebar-overlay" data-action="close-menu" aria-label="关闭导航菜单"></button>
    <header class="topbar"><div class="topbar-left"><button class="icon-button mobile-menu" data-action="menu" aria-label="打开导航菜单" aria-expanded="false">${icon('menu')}</button><div class="breadcrumbs"><span>监测工作台</span><span class="separator">/</span><span class="current" id="breadcrumb">${routes[state.route].title}</span></div></div>
      <div class="topbar-right"><span class="date">${dateLabel()}</span><button data-action="connect" class="mode-tag ${demo()?'':'live'}">${icon(demo()?'grid':'link',13)}${demo()?'演示模式':'设备数据'}</button><a href="#/events" class="topbar-bell" aria-label="查看事件中心">${icon('bell',19)}</a></div>
    </header><main class="page" id="page-content" tabindex="-1"></main>
  </div>`;
}
function devicePicker() {
  if (!state.devices.length) return '';
  return `<div class="device-picker">${icon('device',18)}<select data-action="device-select" aria-label="选择监测设备">${state.devices.map(d=>`<option value="${esc(d.device_id)}" ${state.device?.device_id===d.device_id?'selected':''}>${esc(d.bed_name||d.device_id)} · ${d.online?'在线':'离线'}</option>`).join('')}</select></div>`;
}
function muteDetail(device) {
  const parts = [];
  if (device?.mute_since_ms) parts.push(`自 ${fmt(device.mute_since_ms, true)} 起`);
  if (device?.mute_source) parts.push(muteSourceNames[device.mute_source] || device.mute_source);
  return parts.length ? parts.join(' · ') : '以设备最近一次上报为准';
}
function muteChip(device) {
  return `<button type="button" class="mute-chip${device?.mute_active?'':' hidden'}" id="mute-chip" data-action="unmute-device">${icon('volumeOff',15)}<span>已静音</span></button>`;
}
function syncMuteChip() {
  const chip=$('#mute-chip'),announcer=$('#mute-status-live');if(!chip)return;
  const device=state.device,active=Boolean(device?.mute_active),wasHidden=chip.classList.contains('hidden');
  chip.classList.toggle('hidden',!active);
  if(announcer&&wasHidden===active)announcer.textContent=active?'当前设备已静音。':'当前设备已解除静音。';
  if(!active)return;
  const detail=muteDetail(device),allowed=manage(device),canAct=Boolean(device?.online&&allowed);
  const action=!device?.online?'设备离线，无法取消静音':!allowed?'当前权限仅可查看':'点击取消静音';
  chip.title=`已静音 · ${detail} · ${action}`;
  chip.setAttribute('aria-label',`当前设备已静音，${detail}。${action}`);
  chip.setAttribute('aria-disabled',String(!canAct));
}
function syncDevicePickers() {
  for(const select of $$('[data-action="device-select"]')) {
    const options=[...select.options];
    if(options.length!==state.devices.length||options.some((option,index)=>option.value!==state.devices[index].device_id)) {
      select.replaceChildren(...state.devices.map(device=>{
        const option=document.createElement('option');option.value=device.device_id;return option;
      }));
    }
    [...select.options].forEach((option,index)=>{
      const device=state.devices[index];setText(option,`${device.bed_name||device.device_id} · ${device.online?'在线':'离线'}`);
    });
    if(state.device&&select.value!==state.device.device_id)select.value=state.device.device_id;
  }
}
function streamIsActive() {
  return Boolean(state.device?.online&&state.connection==='connected'&&state.signalAt&&Date.now()-state.signalAt<=6000);
}
function syncChartStreaming() {
  const active=streamIsActive();state.chart?.setStreaming(active);
  if($('#expanded-canvas'))state.modalChart?.setStreaming(active);
}
function restoreChart(chart) {
  chart.setAmplitude(prefs.amplitude);
  chart.setSnapshot(state.blocks,{streaming:streamIsActive()});
  chart.setPaused(state.paused);
}
// Device-reported ecg_flags win over the config shadow once live frames arrive:
// before the first ECG frame (or offline), the server initializes ecg_flags to 0,
// so fall back to the reported/desired config shadow instead of reporting "off".
function deviceNotchState(device=state.device) {
  const flags=device?.vitals?.ecg_flags;
  const hasLiveFrame=Boolean(device?.online)&&(Number(device?.link?.last_frame_ms)>0||(device===state.device&&state.signalAt>0));
  if(hasLiveFrame&&flags!==null&&flags!==undefined&&flags!==''&&Number.isFinite(Number(flags)))return {on:(Number(flags)&NOTCH_50HZ_FLAG)!==0,known:true,source:'设备心电包实时上报'};
  const reported=device?.config_shadow?.reported?.notch_50hz;
  if(typeof reported==='boolean')return {on:reported,known:true,source:'设备已确认的配置'};
  const desired=device?.config_shadow?.desired?.notch_50hz;
  if(typeof desired==='boolean')return {on:desired,known:true,source:'云端期望配置'};
  return {on:false,known:false,source:'设备尚未上报滤波状态'};
}
function notchStatusMarkup() {
  const info=deviceNotchState(),type=info.known?(info.on?'':'warn'):'neutral';
  return `<span class="badge spectrum-notch-badge ${type}" id="spectrum-notch-status" title="${esc(info.source)}">${info.known?`设备端 50 Hz 滤波：${info.on?'开':'关'}`:'设备端滤波状态未知'}</span>`;
}
function notchToggleLabel(info=deviceNotchState()) { return info.known?`板端 50 Hz 滤波：${info.on?'开':'关'}`:'板端 50 Hz 滤波：未知'; }
function spectrumCard({interactive=true}={}) {
  const fs=Number(state.device?.fs)>0?Number(state.device.fs):250,size=prefs.spectrumSize;
  const scaleButtons=[['db','dB 对数'],['linear','线性']].map(([value,label])=>`<button data-action="spectrum-scale" data-value="${value}" class="${prefs.spectrumScale===value?'selected':''}" aria-pressed="${prefs.spectrumScale===value}">${label}</button>`).join('');
  const sizeButtons=[512,1024].map(value=>`<button data-action="spectrum-size" data-value="${value}" class="${size===value?'selected':''}" aria-pressed="${size===value}">${value} 点</button>`).join('');
  return `<section class="panel spectrum-panel">
    <div class="panel-heading spectrum-heading"><div class="spectrum-heading-copy"><div class="panel-title"><h2>实时频谱分析（FFT）</h2>${notchStatusMarkup()}</div><p class="panel-subtitle">Hann 窗 · <span data-spectrum="fft-size">${size}</span> 点 · 频率分辨率 <span data-spectrum="bin">${(fs/size).toFixed(3)}</span> Hz · <span data-spectrum="window">${(size/fs).toFixed(2)}</span> 秒窗</p></div>
      <div class="panel-tools spectrum-tools"><div class="segmented" aria-label="频谱纵轴">${scaleButtons}</div><div class="segmented" aria-label="FFT 窗长">${sizeButtons}</div>${interactive&&manage()?`<button type="button" class="btn small spectrum-notch-toggle" id="notch-toggle" data-action="toggle-notch">${notchToggleLabel()}</button>`:''}</div>
    </div>
    <div class="spectrum-wrap"><canvas id="spectrum-canvas" role="img" aria-label="实时心电频谱，横轴 0 至 ${fs/2} 赫兹；纵轴为${prefs.spectrumScale==='db'?'相对心电主峰的 dB 幅值':'ADC 码值幅值'}"></canvas></div>
    <div class="spectrum-metrics">
      <div class="spectrum-metric"><span>主频</span><p><b data-spectrum="dominant">—</b><small>Hz · 0.5–40 Hz</small></p></div>
      <div class="spectrum-metric"><span>50 Hz 工频</span><p><b data-spectrum="notch-db">—</b><small data-spectrum="notch-amp">峰值 —</small></p></div>
      <div class="spectrum-metric"><span>高频噪声</span><p><b data-spectrum="hf-rms">—</b><small>RMS 码值 · &gt;52 Hz</small></p></div>
    </div>
    <div class="spectrum-foot"><span>${icon('info',12)}频谱由浏览器本地计算 · 0 dB = 0.5–40 Hz 峰值</span><span data-spectrum="progress">等待采样…</span></div>
  </section>`;
}
function mountSpectrumChart() {
  if(!$('#spectrum-canvas')){state.spectrumChart=null;return;}
  const chart=new SpectrumChart($('#spectrum-canvas'),{fftSize:prefs.spectrumSize,scale:prefs.spectrumScale,onSpectrum:renderSpectrumResult});
  state.spectrumChart=chart;
  chart.setPaused(state.paused);
  chart.setSnapshot(state.blocks);
  syncSpectrumUi();
}
function renderSpectrumResult(result) {
  const ready=Boolean(result?.ready);
  setText($('[data-spectrum="dominant"]'),ready&&result.dominantAmp>0?val(result.dominantHz,1):'—');
  setText($('[data-spectrum="notch-db"]'),ready&&result.notch50Amp>0?`${val(result.notch50Db,1)} dB`:'—');
  setText($('[data-spectrum="notch-amp"]'),ready&&result.notch50Amp>0?`峰值 ${val(result.notch50Amp,1)} 码值`:'峰值 —');
  setText($('[data-spectrum="hf-rms"]'),ready?val(result.highFreqRms,1):'—');
  setText($('[data-spectrum="progress"]'),ready?`${result.fftSize} 点窗已就绪`:`已收集 ${result?.collected??0} / ${result?.fftSize??prefs.spectrumSize} 点`);
}
function syncSpectrumUi() {
  const info=deviceNotchState(),status=$('#spectrum-notch-status');
  if(status){status.className=`badge spectrum-notch-badge ${info.known?(info.on?'':'warn'):'neutral'}`;status.title=info.source;setHTML(status,info.known?`设备端 50 Hz 滤波：${info.on?'开':'关'}`:'设备端滤波状态未知');}
  const toggle=$('#notch-toggle');
  if(toggle){toggle.disabled=state.notchBusy;if(!state.notchBusy){toggle.classList.toggle('is-on',info.known&&info.on);setHTML(toggle,notchToggleLabel(info));toggle.title=info.known?`${info.source}。点击${info.on?'关闭':'开启'}板端 50 Hz 陷波。`:'点击开启板端 50 Hz 陷波。';}}
  const fs=Number(state.device?.fs)>0?Number(state.device.fs):250;
  setText($('[data-spectrum="fft-size"]'),prefs.spectrumSize);
  setText($('[data-spectrum="bin"]'),(fs/prefs.spectrumSize).toFixed(3));
  setText($('[data-spectrum="window"]'),(prefs.spectrumSize/fs).toFixed(2));
  $$('[data-action="spectrum-scale"]').forEach(button=>{const active=button.dataset.value===prefs.spectrumScale;button.classList.toggle('selected',active);button.setAttribute('aria-pressed',String(active));});
  $$('[data-action="spectrum-size"]').forEach(button=>{const active=Number(button.dataset.value)===prefs.spectrumSize;button.classList.toggle('selected',active);button.setAttribute('aria-pressed',String(active));});
  const canvas=$('#spectrum-canvas');
  if(canvas)canvas.setAttribute('aria-label',`实时心电频谱，横轴 0 至 ${fs/2} 赫兹；纵轴为${prefs.spectrumScale==='db'?'相对心电主峰的 dB 幅值':'ADC 码值幅值'}`);
}
async function toggleNotch(button) {
  const device=state.device;
  if(!device||state.route==='share'||!manage(device)||state.notchBusy)return;
  const next=!deviceNotchState(device).on,client=state.client;
  state.notchBusy=true;button.disabled=true;button.setAttribute('aria-busy','true');
  const label=button.innerHTML;button.textContent=next?'正在开启板端滤波…':'正在关闭板端滤波…';
  try{
    const result=await client.updateConfig(device.device_id,{notch_50hz:next});
    if(state.client!==client||state.device?.device_id!==device.device_id)return;
    const shadow=result?.config_shadow;
    if(shadow){state.device={...state.device,config_shadow:shadow};state.devices=state.devices.map(item=>item.device_id===device.device_id?{...item,config_shadow:shadow}:item);}
    const sync=shadow?.sync_state;
    const flags=Number(state.device.vitals?.ecg_flags);
    if(sync==='synced'&&state.device.vitals&&Number.isFinite(flags))state.device.vitals={...state.device.vitals,ecg_flags:next?(flags|NOTCH_50HZ_FLAG):(flags&~NOTCH_50HZ_FLAG)};
    toast(sync==='synced'?`板端 50 Hz 滤波已${next?'开启':'关闭'}。`:`配置已保存，${sync==='offline'?'设备重连后自动同步':'等待设备确认'}。`);
  }catch(e){toast(errorText(e),true);}
  finally{
    state.notchBusy=false;
    if(button.isConnected){button.disabled=false;button.removeAttribute('aria-busy');button.innerHTML=label;}
    syncSpectrumUi();updateLive();
  }
}
function heading(title, description, actions = devicePicker()) { return `<div class="page-heading"><div><h1>${title}</h1><p>${description}</p></div><div class="heading-actions">${actions}</div></div>`; }
function footer() { return `<footer class="page-footer"><span>${icon('shield',12)}${demo()?'当前为模拟数据，仅用于课程设计演示':'数据来自已连接设备 · 状态仅反映设备上报结果'}</span><span>心迹 ECG Monitor <span style="color:#bac3bc;margin:0 5px">/</span> 用心记录，每一次心跳</span></footer>`; }
function empty(title, text, button = '', symbol='pulse', small=false) { return `<div class="empty ${small?'small':''}">${icon(symbol,34)}<h3>${esc(title)}</h3><p>${esc(text)}</p>${button}</div>`; }
function noDevices() {
  if (!state.authenticated) return `<div class="panel">${empty('登录后连接设备','登录你的 ECG 服务，查看已绑定设备与采集记录。','<button class="btn primary" data-action="connect">登录账户</button>','lock')}</div>`;
  if (state.error) return `<div class="panel">${empty('暂时无法载入设备',state.error,'<button class="btn" data-action="reload">重新加载</button>','server')}</div>`;
  return `<div class="panel">${empty('还没有监测设备','设备通电后，输入屏幕上的 6 位配对码即可完成云端配置下发。','<button class="btn primary" data-action="add-device">添加设备</button>','device')}</div>`;
}
function panelError(message, action='reload-page') { return `<div class="alert-banner error"><div class="alert-copy">${icon('alert',18)}<span>${esc(message)}</span></div><button data-action="${action}">重新加载</button></div>`; }
function monitorPage() {
  let content = heading('实时监测','每一次心跳，都清晰可见。',muteChip(state.device)+devicePicker());
  if (state.loading) return content+`<div class="panel">${empty('正在载入监测设备','请稍候…','','pulse')}</div>`;
  if (!hasDevice()) return content+noDevices()+footer();
  const d=state.device, v=d.vitals||{}, env=d.env||{}, link=d.link||{};
  const hrData=state.recent.filter(x=>x.hr!=null).slice(-60).map(x=>x.hr);
  const qs = Array.from({length:10},(_,i)=>`<i class="${i<Math.round((v.sqi||0)/10)?'filled':''}"></i>`).join('');
  content += `<span class="screen-reader-only" id="mute-status-live" role="status" aria-live="polite"></span><div id="stream-notice"></div><div class="stats-grid">
    <section class="stat-card"><div class="stat-head">当前心率${icon('heart')}</div><div class="stat-value"><span class="stat-number" data-live="hr">${val(positive(v.hr))}</span><span class="stat-unit">bpm</span></div><div class="stat-foot"><span data-live="rhythm" class="positive">${esc(v.rhythm_label||'等待设备上报')}</span>${sparkline(hrData,{width:90,height:26})}</div></section>
    <section class="stat-card"><div class="stat-head">R-R 间期${icon('clock')}</div><div class="stat-value"><span class="stat-number" data-live="rr_ms">${val(positive(v.rr_ms))}</span><span class="stat-unit">ms</span></div><div class="stat-foot"><span>相邻两次心搏间隔</span></div></section>
    <section class="stat-card"><div class="stat-head">信号质量${icon('signal')}</div><div class="stat-value"><span class="stat-number" data-live="sqi">${val(v.sqi)}</span><span class="stat-unit">/ 100</span></div><div class="stat-foot"><span data-live="quality-text">${v.sqi==null?'尚无信号':v.sqi>=80?'信号清晰':v.sqi>=50?'信号一般':'请检查电极'}</span><span class="quality-track" id="quality-track" aria-hidden="true">${qs}</span></div></section>
    <section class="stat-card"><div class="stat-head">设备连接${icon('wifi')}</div><div class="stat-value"><span class="stat-number connection-value" data-live="online">${d.online?'<span class="dot"></span>在线':'<span class="dot offline"></span>离线'}</span><span class="stat-unit">4G</span></div><div class="stat-foot"><span data-live="link">${d.online?`链路延迟 ${val(link.delay_ms)} ms`:'等待设备重新连接'}</span>${badge(roleNames[d.my_role]||'查看','neutral')}</div></section>
  </div>
  <section class="panel wave-panel"><div class="panel-heading wave-heading"><div><div class="panel-title"><h2>实时心电图</h2><span class="live-label" id="wave-live-label"><span class="dot"></span>实时</span></div><p class="panel-subtitle">单导联 · <span data-live="fs">${val(d.fs)}</span> Hz 采样</p></div><div class="panel-tools"><div class="segmented" aria-label="波形时间窗口"><button data-action="wave-seconds" data-value="5" class="${prefs.seconds===5?'selected':''}" aria-pressed="${prefs.seconds===5}">5 秒</button><button data-action="wave-seconds" data-value="10" class="${prefs.seconds===10?'selected':''}" aria-pressed="${prefs.seconds===10}">10 秒</button></div><button class="btn small" data-action="pause" id="pause-btn">${icon(state.paused?'play':'pause',14)}${state.paused?'继续':'暂停'}</button><button class="icon-button" data-action="expand-wave" aria-label="展开波形">${icon('expand',17)}</button></div></div>
    <div class="wave-wrap"><canvas id="live-canvas" role="img" aria-label="实时心电波形，纵轴为采集电压，单位伏，范围 0 至 3.3 伏；横轴为秒"></canvas><span class="wave-stamp">${demo()?'DEMO SIGNAL':'ECG SIGNAL'}</span><div id="wave-overlay" class="wave-status hidden"></div></div>
    <div class="wave-footer"><div class="wave-footer-group"><span><i class="dot"></i><b>${demo()?'模拟信号':'采集电压'}</b></span><span>电压 <b>0–3.3 V</b></span><span>时间窗 <b id="window-label">${prefs.seconds} s</b></span></div><div class="wave-footer-group secondary">${prefs.showFrameRate?'<span>绘制 <b data-live="render-fps">—</b> fps</span>':''}<span>最近更新 <b data-live="updated">${relative(link.last_frame_ms)}</b></span>${icon('shield',13)}</div></div>
  </section>${spectrumCard()}
  <div class="under-grid"><section class="panel"><div class="panel-heading"><div class="panel-title"><h2>近 1 小时心率</h2></div><a class="text-btn" href="#/history">查看历史</a></div><div class="mini-trend" id="monitor-trend">${state.recent.length?trendChart(state.recent,{width:650,height:155}):empty('暂无历史数据','收到采样后将在这里显示趋势。','','history',true)}</div></section>
    <section class="panel"><div class="panel-heading"><div class="panel-title"><h2>监测详情</h2></div><span id="env-level-slot">${envBadgeHtml(env)}</span></div><dl class="details-grid">
      <div class="detail"><span class="detail-icon">${icon('posture',18)}</span><div><dt>当前体位</dt><dd><b data-live="posture" class="${d.imu?.posture==='fallen'?'detail-alert':''}">${esc(d.imu?.posture_label||postureNames[d.imu?.posture]||'未知')}</b><span class="detail-sub" data-live="tilt">${esc(tiltSub(d.imu))}</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('motion',18)}</span><div><dt>体动状态</dt><dd><b data-live="motion" class="${d.imu?.motion_artifact?'detail-warn':''}">${esc(motionLabel(d.imu))}</b></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('thermometer',18)}</span><div><dt>环境温度</dt><dd><b data-live="temp">${val(env.temp_c,1)}</b><span>°C</span><span class="detail-sub" data-live="heat-index">${esc(heatSub(env))}</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('drop',18)}</span><div><dt>环境湿度</dt><dd><b data-live="humi">${val(env.humi_pct,0)}</b><span>%</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('gauge',18)}</span><div><dt>大气压强</dt><dd><b data-live="press">${val(env.press_hpa,1)}</b><span>hPa</span><span class="detail-sub" data-live="press-trend">${esc(pressTrendSub(env))}</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('sun',18)}</span><div><dt>光照强度</dt><dd><b data-live="lux">${val(env.lux)}</b><span>lux</span><span class="detail-sub" data-live="light-state">${esc(lightStateSub(env))}</span></dd></div></div>
    </dl><div class="detail-footer">${icon('info',13)}<span id="detail-info">${d.online?'体位与环境信息由板载传感器实时融合':'设备离线，以上为最近一次上报'}</span></div></section></div>`;
  return content+footer();
}
function shareExpiryText(expiresAtMs) {
  if(expiresAtMs==null)return '永久有效';
  return `有效期至 ${new Date(Number(expiresAtMs)).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false})}`;
}
function renderShareShell() {
  const info=state.shareInfo?.share||{};
  const status=shareStatusInfo({expires_at_ms:info.expires_at_ms},Date.now());
  $('#app').innerHTML=`<div class="share-shell">
    <header class="share-topbar"><div class="share-topbar-inner">
      <a class="share-brand" href="#/share/${encodeURIComponent(state.shareToken)}" aria-label="心迹临时只读分享"><span class="brand-symbol">${icon('pulse',24)}</span><span><span class="brand-name">心迹</span><span class="brand-sub" style="display:block">ECG MONITOR · 临时只读分享</span></span></a>
      <div class="share-topbar-meta"><span class="badge neutral">${icon('lock',12)}临时只读分享</span>${info.label?`<span class="share-topbar-label">${esc(info.label)}</span>`:''}<span class="badge ${status.badgeType}">${esc(status.label)}</span></div>
      <a class="btn share-back" href="#/monitor">${icon('chevronLeft',15)}前往工作台</a>
    </div></header>
    <main class="page share-page" id="page-content" tabindex="-1"></main>
  </div>`;
}
function shareErrorPanel() {
  const code=state.shareErrorCode;
  const title=code===404?'分享链接不存在':code===410?'分享链接已失效':'无法打开只读分享';
  const action=code===404||code===410?'<a class="btn primary" href="#/monitor">前往工作台</a>':`<button class="btn primary" data-action="share-reload">${icon('refresh',15)}重新加载</button>`;
  return `<div class="share-error-panel">${icon('lock',36)}<h1>${title}</h1><p>${esc(state.shareError)}</p><div class="share-error-actions">${action}</div></div>`;
}
function shareMonitorTab(d,v,env,imu,link) {
  const hrData=state.recent.filter(x=>x.hr!=null).slice(-60).map(x=>x.hr);
  const qs=Array.from({length:10},(_,i)=>`<i class="${i<Math.round((v.sqi||0)/10)?'filled':''}"></i>`).join('');
  return `<span class="screen-reader-only" id="mute-status-live" role="status" aria-live="polite"></span><div id="stream-notice"></div><div class="stats-grid">
    <section class="stat-card"><div class="stat-head">当前心率${icon('heart')}</div><div class="stat-value"><span class="stat-number" data-live="hr">${val(positive(v.hr))}</span><span class="stat-unit">bpm</span></div><div class="stat-foot"><span data-live="rhythm" class="positive">${esc(v.rhythm_label||'等待设备上报')}</span>${sparkline(hrData,{width:90,height:26})}</div></section>
    <section class="stat-card"><div class="stat-head">R-R 间期${icon('clock')}</div><div class="stat-value"><span class="stat-number" data-live="rr_ms">${val(positive(v.rr_ms))}</span><span class="stat-unit">ms</span></div><div class="stat-foot"><span>相邻两次心搏间隔</span></div></section>
    <section class="stat-card"><div class="stat-head">信号质量${icon('signal')}</div><div class="stat-value"><span class="stat-number" data-live="sqi">${val(v.sqi)}</span><span class="stat-unit">/ 100</span></div><div class="stat-foot"><span data-live="quality-text">${v.sqi==null?'尚无信号':v.sqi>=80?'信号清晰':v.sqi>=50?'信号一般':'请检查电极'}</span><span class="quality-track" id="quality-track" aria-hidden="true">${qs}</span></div></section>
    <section class="stat-card"><div class="stat-head">设备连接${icon('wifi')}</div><div class="stat-value"><span class="stat-number connection-value" data-live="online">${d.online?'<span class="dot"></span>在线':'<span class="dot offline"></span>离线'}</span><span class="stat-unit">4G</span></div><div class="stat-foot"><span data-live="link">${d.online?`链路延迟 ${val(link.delay_ms)} ms`:'等待设备重新连接'}</span>${badge('临时只读','neutral')}</div></section>
  </div>
  <section class="panel wave-panel"><div class="panel-heading wave-heading"><div><div class="panel-title"><h2>实时心电图</h2><span class="live-label" id="wave-live-label"><span class="dot"></span>实时</span></div><p class="panel-subtitle">单导联 · <span data-live="fs">${val(d.fs)}</span> Hz 采样</p></div><div class="panel-tools"><div class="segmented" aria-label="波形时间窗口"><button data-action="wave-seconds" data-value="5" class="${prefs.seconds===5?'selected':''}" aria-pressed="${prefs.seconds===5}">5 秒</button><button data-action="wave-seconds" data-value="10" class="${prefs.seconds===10?'selected':''}" aria-pressed="${prefs.seconds===10}">10 秒</button></div><button class="btn small" data-action="pause" id="pause-btn">${icon(state.paused?'play':'pause',14)}${state.paused?'继续':'暂停'}</button><button class="icon-button" data-action="expand-wave" aria-label="展开波形">${icon('expand',17)}</button></div></div>
    <div class="wave-wrap"><canvas id="live-canvas" role="img" aria-label="实时心电波形，纵轴为采集电压，单位伏，范围 0 至 3.3 伏；横轴为秒"></canvas><span class="wave-stamp">${demo()?'DEMO SIGNAL':'READ-ONLY SIGNAL'}</span><div id="wave-overlay" class="wave-status hidden"></div></div>
    <div class="wave-footer"><div class="wave-footer-group"><span><i class="dot"></i><b>${demo()?'模拟信号':'采集电压'}</b></span><span>电压 <b>0–3.3 V</b></span><span>时间窗 <b id="window-label">${prefs.seconds} s</b></span></div><div class="wave-footer-group secondary"><span>最近更新 <b data-live="updated">${relative(link.last_frame_ms)}</b></span>${icon('shield',13)}</div></div>
  </section>${spectrumCard({interactive:false})}
  <div class="under-grid"><section class="panel"><div class="panel-heading"><div class="panel-title"><h2>近 1 小时心率</h2></div><button class="text-btn" data-action="share-tab" data-tab="history">查看历史</button></div><div class="mini-trend" id="monitor-trend">${state.recent.length?trendChart(state.recent,{width:650,height:155}):empty('暂无历史数据','收到采样后将在这里显示趋势。','','history',true)}</div></section>
    <section class="panel"><div class="panel-heading"><div class="panel-title"><h2>监测详情</h2></div><span id="env-level-slot">${envBadgeHtml(env)}</span></div><dl class="details-grid">
      <div class="detail"><span class="detail-icon">${icon('posture',18)}</span><div><dt>当前体位</dt><dd><b data-live="posture" class="${imu?.posture==='fallen'?'detail-alert':''}">${esc(imu?.posture_label||postureNames[imu?.posture]||'未知')}</b><span class="detail-sub" data-live="tilt">${esc(tiltSub(imu))}</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('motion',18)}</span><div><dt>体动状态</dt><dd><b data-live="motion" class="${imu?.motion_artifact?'detail-warn':''}">${esc(motionLabel(imu))}</b></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('thermometer',18)}</span><div><dt>环境温度</dt><dd><b data-live="temp">${val(env.temp_c,1)}</b><span>°C</span><span class="detail-sub" data-live="heat-index">${esc(heatSub(env))}</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('drop',18)}</span><div><dt>环境湿度</dt><dd><b data-live="humi">${val(env.humi_pct,0)}</b><span>%</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('gauge',18)}</span><div><dt>大气压强</dt><dd><b data-live="press">${val(env.press_hpa,1)}</b><span>hPa</span><span class="detail-sub" data-live="press-trend">${esc(pressTrendSub(env))}</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('sun',18)}</span><div><dt>光照强度</dt><dd><b data-live="lux">${val(env.lux)}</b><span>lux</span><span class="detail-sub" data-live="light-state">${esc(lightStateSub(env))}</span></dd></div></div>
    </dl><div class="detail-footer">${icon('info',13)}<span id="detail-info">${d.online?'体位与环境信息由板载传感器实时融合':'设备离线，以上为最近一次上报'}</span></div></section></div>`;
}
function shareEventsTab() {
  const rows=filteredEvents();state.eventPage=Math.min(state.eventPage,Math.max(1,Math.ceil(rows.length/prefs.pageSize)));
  const shown=rows.slice((state.eventPage-1)*prefs.pageSize,state.eventPage*prefs.pageSize);
  return `<div class="toolbar"><div class="toolbar-main"><div class="segmented">${[['all','全部事件'],['pending','未确认'],['acked','已确认']].map(([key,label])=>`<button data-action="event-filter" data-filter="${key}" class="${state.eventFilter===key?'selected':''}">${label}</button>`).join('')}</div><select data-action="severity" aria-label="按事件等级筛选"><option value="">全部等级</option>${Object.entries(severityNames).map(([k,v])=>`<option value="${k}" ${state.severity===k?'selected':''}>${v}</option>`).join('')}</select></div><button class="btn" data-action="reload-page">${icon('refresh',15)}刷新记录</button></div>
  ${state.eventError?panelError(state.eventError):''}
  <section class="panel">${state.pageLoading?'<div class="loading-bar"></div>':''}<div class="table-heading"><h2>近 24 小时事件</h2><div class="event-summary"><span>未确认<b>${state.events.filter(e=>!e.ack_at_ms).length}</b></span><span>已载入<b>${state.events.length}</b></span></div></div>${shown.length?`<div class="table-scroll"><table class="event-table"><thead><tr><th>事件</th><th>发生时间</th><th>等级</th><th>事件状态</th><th>确认状态</th><th>操作</th></tr></thead><tbody>${shown.map(e=>`<tr><td><div class="event-title"><span class="event-symbol ${esc(e.severity)}">${icon(['sos','fall'].includes(e.kind)?'alert':e.kind==='lead_off'?'link':'pulse',16)}</span><span class="table-primary">${esc(e.title||e.label||kindNames[e.kind]||e.kind)}<small class="table-secondary">${esc(sourceName(e.source))}</small></span></div></td><td class="nowrap">${fmt(e.t_start_ms,true)}</td><td>${badge(severityNames[e.severity]||'提示',e.severity)}</td><td>${badge(e.state==='on'&&!e.t_end_ms?'持续中':'已结束',e.state==='on'&&!e.t_end_ms?'warn':'neutral')}</td><td>${e.ack_at_ms?'<span class="muted">已确认</span>':'<span style="color:var(--amber)">未确认</span>'}</td><td><button class="text-btn" data-action="event-detail" data-id="${e.id}">查看详情</button></td></tr>`).join('')}</tbody></table></div>`:empty(state.pageLoading?'正在加载事件':'没有符合条件的事件',state.pageLoading?'请稍候…':'可切换筛选条件，或等待设备上报。','','checkCircle',true)}${pagination(rows.length,state.eventPage,'events')}</section><p class="list-note">临时分享仅支持查看事件与波形回放，不支持确认报警或远程控制。</p>`;
}
function sharePage() {
  if(state.shareError)return shareErrorPanel();
  if(state.loading||!state.device)return `<div class="panel">${empty('正在打开只读分享','请稍候…','','pulse')}</div>`;
  const d=state.device,v=d.vitals||{},env=d.env||{},imu=d.imu||{},link=d.link||{},info=state.shareInfo?.share||{};
  const tabs=[['monitor','实时监测'],['history','历史数据'],['events','事件与回放']];
  const body=state.shareTab==='history'?renderHistory({...historyOptions(),allowExport:false}):state.shareTab==='events'?shareEventsTab():shareMonitorTab(d,v,env,imu,link);
  return `<div class="share-header"><div class="share-header-title"><div class="share-header-meta"><span class="badge neutral">${icon('lock',12)}临时只读</span>${badge(d.online?'在线':'离线',d.online?'':'neutral')}<span class="muted">${esc(shareExpiryText(info.expires_at_ms))}</span></div><h1>${esc(d.bed_name||d.device_id)}</h1><p>${esc(d.patient_note||'未填写患者备注')}${info.label?` · ${esc(info.label)}`:''}</p></div><div class="share-header-actions">${icon('shield',15)}<span>免登录只读访问 · 不含设备密钥</span></div></div>
  <div class="tabs share-tabs" role="tablist" aria-label="分享页面">${tabs.map(([key,label])=>`<button class="tab ${state.shareTab===key?'active':''}" role="tab" aria-selected="${state.shareTab===key}" data-action="share-tab" data-tab="${key}">${label}</button>`).join('')}</div>
  ${body}${footer()}`;
}
function currentRange() { const to=Date.now();return state.historyRange || {from:to-state.historyHours*3600000,to}; }
function pagination(total, current, kind) {
  const size=prefs.pageSize, pages=Math.max(1,Math.ceil(total/size)); current=Math.min(pages,Math.max(1,current));
  let numbers=[]; for(let i=1;i<=pages;i++) if(i===1||i===pages||Math.abs(i-current)<=1) numbers.push(i);
  let before=0; const buttons=numbers.map(i=>{const gap=before&&i-before>1?'<span class="page-gap">…</span>':'';before=i;return gap+`<button class="${current===i?'current':''}" data-action="page" data-kind="${kind}" data-page="${i}" aria-label="第 ${i} 页" ${current===i?'aria-current="page"':''}>${i}</button>`;}).join('');
  return `<div class="pagination"><div class="pagination-meta"><span>${total?`第 ${(current-1)*size+1}–${Math.min(total,current*size)} 条，已载入 ${total.toLocaleString()} 条`:'已载入 0 条'}</span><select class="page-size" data-action="page-size" aria-label="每页条数">${[8,15,30].map(n=>`<option value="${n}" ${size===n?'selected':''}>${n} 条 / 页</option>`).join('')}</select></div><div class="page-controls"><button data-action="page" data-kind="${kind}" data-page="${current-1}" ${current<=1?'disabled':''} aria-label="上一页">${icon('chevronLeft',16)}</button>${buttons}<button data-action="page" data-kind="${kind}" data-page="${current+1}" ${current>=pages?'disabled':''} aria-label="下一页">${icon('chevronRight',16)}</button></div></div>`;
}
function historyOptions() {
  return {rows:state.history,range:state.historyLoadedRange||currentRange(),hours:state.historyHours,customRange:!!state.historyRange,loading:state.pageLoading,error:state.historyError,demo:demo()};
}
function historyPage() {
  const content=heading('历史数据','先看趋势，再回到值得关注的时刻。');
  if(!hasDevice()) return content+noDevices()+footer();
  return content+renderHistory(historyOptions())+footer();
}
function filteredEvents() { return state.events.filter(e=>(state.eventFilter==='all'||(state.eventFilter==='pending'?!e.ack_at_ms:!!e.ack_at_ms))&&(!state.severity||e.severity===state.severity)); }
function eventsPage() {
  let content=heading('事件中心','关注重要变化，及时查看与确认。');
  if(!state.authenticated) return content+noDevices()+footer();
  content+=`<div class="tabs" role="tablist" aria-label="事件中心页面">${[['records','事件记录'],['rules','推送规则'],['channels','通知渠道']].map(([key,label])=>`<button class="tab ${state.eventsTab===key?'active':''}" role="tab" aria-selected="${state.eventsTab===key}" data-action="events-tab" data-tab="${key}">${label}</button>`).join('')}</div>`;
  if(state.eventsTab==='channels') return content+notifications.renderChannels()+footer();
  if(!hasDevice()) return content+noDevices()+footer();
  if(state.eventsTab==='rules') return content+rulesPage()+footer();
  const rows=filteredEvents();state.eventPage=Math.min(state.eventPage,Math.max(1,Math.ceil(rows.length/prefs.pageSize)));
  const shown=rows.slice((state.eventPage-1)*prefs.pageSize,state.eventPage*prefs.pageSize);
  content+=`<div class="toolbar"><div class="toolbar-main"><div class="segmented">${[['all','全部事件'],['pending','未确认'],['acked','已确认']].map(([key,label])=>`<button data-action="event-filter" data-filter="${key}" class="${state.eventFilter===key?'selected':''}">${label}</button>`).join('')}</div><select data-action="severity" aria-label="按事件等级筛选"><option value="">全部等级</option>${Object.entries(severityNames).map(([k,v])=>`<option value="${k}" ${state.severity===k?'selected':''}>${v}</option>`).join('')}</select></div><button class="btn" data-action="reload-page">${icon('refresh',15)}刷新记录</button></div>`;
  if(state.eventError)content+=panelError(state.eventError);
  content+=`<section class="panel">${state.pageLoading?'<div class="loading-bar"></div>':''}<div class="table-heading"><h2>最近 24 小时</h2><div class="event-summary"><span>未确认<b>${state.events.filter(e=>!e.ack_at_ms).length}</b></span><span>已载入<b>${state.events.length}</b></span></div></div>${shown.length?`<div class="table-scroll"><table class="event-table"><thead><tr><th>事件</th><th>发生时间</th><th>等级</th><th>事件状态</th><th>确认状态</th><th>操作</th></tr></thead><tbody>${shown.map(e=>`<tr><td><div class="event-title"><span class="event-symbol ${esc(e.severity)}">${icon(['sos','fall'].includes(e.kind)?'alert':e.kind==='lead_off'?'link':'pulse',16)}</span><span class="table-primary">${esc(e.title||e.label||kindNames[e.kind]||e.kind)}<small class="table-secondary">${esc(sourceName(e.source))}</small></span></div></td><td class="nowrap">${fmt(e.t_start_ms,true)}</td><td>${badge(severityNames[e.severity]||'提示',e.severity)}</td><td>${badge(e.state==='on'&&!e.t_end_ms?'持续中':'已结束',e.state==='on'&&!e.t_end_ms?'warn':'neutral')}</td><td>${e.ack_at_ms?'<span class="muted">已确认</span>':'<span style="color:var(--amber)">未确认</span>'}</td><td><button class="text-btn" data-action="event-detail" data-id="${e.id}">查看详情</button></td></tr>`).join('')}</tbody></table></div>`:empty(state.pageLoading?'正在加载事件':'没有符合条件的事件',state.pageLoading?'请稍候…':'可切换筛选条件，或等待设备上报。','','checkCircle',true)}${pagination(rows.length,state.eventPage,'events')}</section><p class="list-note">事件的结束状态与人工确认分别记录。${state.events.length>=1000?' 已载入最近 1,000 条事件，已达到本次查询上限。':''}</p>`;
  return content+footer();
}
function rulesPage() {
  let content=`<div class="toolbar"><p class="muted" style="font-size:.875rem">设备上报事件或离线超时时，按以下规则推送通知。</p><button class="btn primary" data-action="rule-presets" ${manage()?'':'disabled'}>${icon('plus',16)}添加预设规则</button></div>`;
  if(state.eventError)content+=panelError(state.eventError);
  if(state.pageLoading) return content+`<div class="panel">${empty('正在载入规则','请稍候…','','settings')}</div>`;
  if(!state.rules.length)return content+`<div class="panel">${empty('还没有通知推送规则','从常用预设开始，选择要转发的设备事件或离线守卫。',manage()?'<button class="btn" data-action="rule-presets">选择预设规则</button>':'','bell')}</div>`;
  content+=`<div class="rule-grid">${state.rules.map(r=>`<section class="panel rule-card"><div class="rule-top"><h3>${esc(r.name)}</h3><label class="switch"><input type="checkbox" data-action="toggle-rule" data-id="${r.id}" ${r.enabled?'checked':''} ${manage()&&!ruleBusy(r)?'':'disabled'} aria-label="${esc(r.name)} 启用"><span class="switch-track"></span></label></div><p class="rule-description">${esc(describeRule(r))}</p><p class="rule-notification-summary">${r.channel_ids?.length?`${r.channel_ids.length} 个通知渠道`:'仅推送通知（未绑定渠道）'}${r.notify_on_recover?' · 恢复时通知':''}</p><div class="rule-footer"><div class="inline">${badge(severityNames[r.severity]||'关注',r.severity)}<small>冷却 ${val(r.cooldown_s)} 秒</small></div><button class="text-btn" data-action="edit-rule" data-id="${r.id}" ${ruleBusy(r)?'disabled':''}>${manage()?'编辑规则':'查看规则'}</button></div></section>`).join('')}</div><p class="list-note">云端仅在收到设备 EVENT 或设备离线超时时推送通知，不会复核或改写设备端的临床判定。</p>`;
  return content;
}
function devicesPage() {
  let content=heading('设备管理','连接你的设备，有序管理每一次采集。',`<button class="btn primary" data-action="add-device">${icon('plus',17)}添加设备</button>`);
  if(!state.authenticated)return content+noDevices()+footer();
  const rows=state.devices.filter(d=>(state.deviceFilter==='all'||(state.deviceFilter==='online'?d.online:!d.online))&&`${d.bed_name} ${d.device_id} ${d.patient_note}`.toLowerCase().includes(state.deviceQuery.toLowerCase()));
  content+=`<div class="toolbar"><div class="toolbar-main"><div class="segmented">${[['all','全部设备'],['online','在线'],['offline','离线']].map(([key,label])=>`<button data-action="device-filter" data-filter="${key}" class="${state.deviceFilter===key?'selected':''}">${label}${key==='all'?` · ${state.devices.length}`:''}</button>`).join('')}</div><input type="search" id="device-search" data-action="device-search" aria-label="搜索设备" placeholder="搜索名称或设备 ID" value="${esc(state.deviceQuery)}" style="font-size:.8125rem;max-width:240px;padding:10px 12px"></div><button class="icon-button" data-action="reload" aria-label="刷新设备列表">${icon('refresh',18)}</button></div>`;
  if(state.error)content+=panelError(state.error,'reload');
  content+=rows.length?`<div class="device-grid">${rows.map(d=>`<section class="panel device-card ${d.online?'':'offline'}"><div class="device-card-head"><span class="device-symbol">${icon('device',27)}</span>${badge(d.online?'在线':'离线',d.online?'':'neutral')}</div><h2>${esc(d.bed_name||d.device_id)}</h2><p class="device-id">${esc(d.device_id)}</p><dl class="device-info"><div><dt>设备备注</dt><dd>${esc(d.patient_note||'未填写')}</dd></div><div><dt>传输方式</dt><dd>4G 蜂窝网络</dd></div><div><dt>采样率</dt><dd>${val(d.fs)} Hz</dd></div><div><dt>我的权限</dt><dd>${esc(roleNames[d.my_role]||'查看')}</dd></div><div><dt>最近上报</dt><dd>${esc(relative(d.link?.last_frame_ms))}</dd></div></dl><div class="device-card-actions"><button class="btn ${d.online?'primary':''}" data-action="view-device" data-id="${esc(d.device_id)}">查看监测</button><button class="btn" data-action="manage-device" data-id="${esc(d.device_id)}">${icon('settings',15)}管理</button>${manage(d)?`<button class="icon-button device-share-btn" data-action="share-device" data-id="${esc(d.device_id)}" aria-label="共享与分享" title="共享与分享">${icon('share',16)}</button>`:''}</div></section>`).join('')}</div>`:`<div class="panel">${empty('没有匹配的设备',state.devices.length?'尝试其他关键词或筛选条件。':'添加设备后，打开设备电源即可在屏幕上看到 6 位配对码。',state.devices.length?'':'<button class="btn primary" data-action="add-device">添加设备</button>','device')}</div>`;
  content+=`<div class="device-bottom-note">${icon('info',17)}<span>添加设备时输入屏幕上的 6 位配对码，云端会把设备 ID、接入密钥与可选华为云配置写入板子 EEPROM，设备随后自动重启上线。</span></div>`;
  return content+footer();
}
function settingsPage() {
  let content=heading('系统设置','让工作台适合你的使用习惯。','');
  content+=`<div class="settings-layout"><nav class="settings-nav" aria-label="设置分类">${[['connection','server','运行模式'],['display','grid','显示偏好'],['account','user','账户安全'],['about','info','关于项目']].map(([k,i,n])=>`<button data-action="settings-tab" data-tab="${k}" class="${state.settingsTab===k?'active':''}">${icon(i,17)}${n}</button>`).join('')}</nav><section class="panel settings-panel">`;
  if(state.settingsTab==='connection') content+=`<h2>运行模式</h2><p class="settings-intro">演示模式用于体验页面与答辩展示。登录账户后，可查看你的设备和采集记录。</p><div class="connection-card">${icon(demo()?'grid':'server',24)}<div><h3>${demo()?'当前使用演示数据':state.authenticated?'当前使用设备数据':'等待登录账户'}</h3><p>${demo()?'模拟设备、采样与事件，不来自真实采集。':state.authenticated?'采集记录与设备状态来自当前站点。':'登录后继续查看设备和采集记录。'}</p></div>${badge(demo()?'演示模式':state.authenticated?'已登录':'未登录',demo()?'neutral':'')}</div><div class="setting-row"><div><h3>${demo()?'使用我的设备':'设备账户'}</h3><p>使用账户登录，查看设备、波形与历史记录。</p></div><button class="btn primary" data-action="${!demo()&&state.authenticated?'account':'connect'}">${!demo()&&state.authenticated?'管理账户':'登录账户'}</button></div>${!demo()?'<div class="setting-row"><div><h3>切换到演示模式</h3><p>使用独立模拟数据，便于演示页面功能。</p></div><button class="btn" data-action="demo-mode">进入演示</button></div>':''}`;
  if(state.settingsTab==='display')content+=`<h2>显示偏好</h2><p class="settings-intro">偏好保存在当前浏览器，下次打开时自动恢复。</p><div class="setting-row"><div><h3>默认波形窗口</h3><p>每屏显示的心电信号时长。</p></div><select data-action="preference-seconds" aria-label="默认波形窗口"><option value="5" ${prefs.seconds===5?'selected':''}>5 秒</option><option value="10" ${prefs.seconds===10?'selected':''}>10 秒</option></select></div><div class="setting-row"><div><h3>波形纵向缩放</h3><p>仅影响显示，原始采样值保持不变。</p></div><select data-action="preference-amplitude" aria-label="波形纵向缩放">${[.5,1,2].map(v=>`<option value="${v}" ${prefs.amplitude===v?'selected':''}>${v} ×</option>`).join('')}</select></div><div class="setting-row"><div><h3>显示刷新率</h3><p>在实时波形下显示绘制帧率，便于检查高刷新率显示效果。</p></div><select data-action="preference-fps" aria-label="显示刷新率"><option value="off" ${!prefs.showFrameRate?'selected':''}>关闭</option><option value="on" ${prefs.showFrameRate?'selected':''}>显示</option></select></div><div class="setting-row"><div><h3>列表每页条数</h3><p>应用于事件记录列表。历史数据按时段整理。</p></div><select data-action="page-size" aria-label="列表每页条数">${[8,15,30].map(n=>`<option value="${n}" ${prefs.pageSize===n?'selected':''}>${n} 条</option>`).join('')}</select></div>`;
  if(state.settingsTab==='account')content+=`<h2>账户安全</h2><p class="settings-intro">${demo()?'演示模式无需登录。登录设备账户后，可以在这里管理账户。':'登录信息仅保存在当前标签页会话中，关闭标签页后清除。'}</p><div class="connection-card">${icon('user',24)}<div><h3>${esc(demo()?'演示用户':state.user?.display_name||state.user?.username||'未登录')}</h3><p>${esc(demo()?'用于课程设计体验':state.user?.username||'请登录账户')}</p></div></div>${demo()?'<button class="btn primary" data-action="connect">登录账户</button>':'<div class="setting-row"><div><h3>登录密码</h3><p>修改当前账户的登录密码。</p></div><button class="btn" data-action="change-password">修改密码</button></div><div class="setting-row"><div><h3>退出登录</h3><p>清除当前会话并断开实时数据连接。</p></div><button class="btn" data-action="logout">退出登录</button></div>'}`;
  if(state.settingsTab==='about')content+=`<div class="about-mark"><span class="brand-symbol">${icon('pulse',34)}</span><div><h2>心迹 · ECG Monitor</h2><p>STM32 心电监测课程设计</p></div></div><p class="about-copy">从单片机到浏览器，让每一次采集清晰可见。心迹以实时心电为核心，将历史记录、事件与设备管理组织在各自的页面中。</p><div class="about-grid">${[['pulse','实时监测','电压波形与关键指标'],['history','历史回看','时段摘要、分钟明细与 CSV 导出'],['bell','事件中心','设备事件、通知推送规则与渠道'],['device','设备管理','设备接入、阈值配置与指令记录']].map(([i,t,d])=>`<div class="about-feature">${icon(i,21)}<h3>${t}</h3><p>${d}</p></div>`).join('')}</div><p class="about-copy">版本 1.1 · 本项目用于课程设计与功能展示。波形将 12 位采样映射为 0–3.3 V 采集电压，设备状态与心律文字来自上报数据。</p>`;
  return content+'</section></div>'+footer();
}
function renderPage() {
  state.pageCleanup?.();state.pageCleanup=null;
  trendObserver?.disconnect();cancelAnimationFrame(trendRaf);
  state.chart?.destroy();state.chart=null;
  state.spectrumChart?.destroy();state.spectrumChart=null;
  if(state.route==='share'){
    if(!$('#page-content'))return;
    $('#page-content').innerHTML=sharePage();
    document.title='临时只读分享 · 心迹 ECG';
    const container=$('#page-content');
    if($('#live-canvas')){state.chart=new ECGChart($('#live-canvas'),{seconds:prefs.seconds,streaming:false});restoreChart(state.chart);}
    mountSpectrumChart();
    if(state.shareTab==='history'&&state.device)state.pageCleanup=mountHistory(container,{
      ...historyOptions(),allowExport:false,
      onRangeChange:(range,hours)=>{state.historyRange=range;state.historyHours=hours||state.historyHours;return loadRouteData();},
      onRefresh:loadRouteData,showModal,
      onModalCleanup:cleanup=>{state.modalCleanup=cleanup;}
    });
    mountTrends();updateLive();
    return;
  }
  if(!$('#page-content'))return;
  $('#page-content').innerHTML = ({monitor:monitorPage,history:historyPage,events:eventsPage,devices:devicesPage,settings:settingsPage}[state.route])();
  const breadcrumb=$('#breadcrumb');if(breadcrumb)breadcrumb.textContent=routes[state.route].title;
  $$('.nav-link').forEach(a=>{const active=a.hash===`#/${state.route}`;a.classList.toggle('active',active);if(active)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});
  document.title=`${routes[state.route].title} · 心迹 ECG`;
  if($('#live-canvas')){state.chart=new ECGChart($('#live-canvas'),{seconds:prefs.seconds,streaming:false});restoreChart(state.chart);}
  mountSpectrumChart();
  const container=$('#page-content');
  if(state.route==='history'&&hasDevice())state.pageCleanup=mountHistory(container,{
    ...historyOptions(),
    onRangeChange:(range,hours)=>{state.historyRange=range;state.historyHours=hours||state.historyHours;return loadRouteData();},
    onExport:exportHistory,onRefresh:loadRouteData,showModal,
    onModalCleanup:cleanup=>{state.modalCleanup=cleanup;}
  });
  if(state.route==='events'&&state.eventsTab==='channels'&&state.authenticated)state.pageCleanup=notifications.mountChannels(container);
  mountTrends();updateLive();
}
function mountTrends(){
  const containers=$$('#monitor-trend');
  const draw=()=>{for(const el of containers){if(!el.isConnected)continue;const rows=el.id==='monitor-trend'?state.recent:state.history;if(!rows.length)continue;const css=getComputedStyle(el);const width=el.clientWidth-parseFloat(css.paddingLeft)-parseFloat(css.paddingRight);const height=el.clientHeight-parseFloat(css.paddingTop)-parseFloat(css.paddingBottom);el.innerHTML=trendChart(rows,{width:Math.max(240,width),height:Math.max(130,height)});}};
  draw();trendObserver=new ResizeObserver(()=>{cancelAnimationFrame(trendRaf);trendRaf=requestAnimationFrame(draw);});containers.forEach(el=>trendObserver.observe(el));
}
function updateLive() {
  clearTimeout(liveUpdateTimer);liveUpdateTimer=0;
  syncDevicePickers();syncChartStreaming();
  const pending=state.events.filter(e=>!e.ack_at_ms).length;
  const nb=$('#nav-event-count');if(nb){setText(nb,pending);nb.classList.toggle('hidden',!pending);}
  const liveView=state.route==='monitor'||(state.route==='share'&&state.shareTab==='monitor');
  if(!liveView||!state.device)return;
  syncMuteChip();syncSpectrumUi();
  const d=state.device,v=d.vitals||{},link=d.link||{},env=d.env||{},imu=d.imu||{};
  const stale=!streamIsActive();
  const values={hr:val(positive(v.hr)),rr_ms:val(positive(v.rr_ms)),sqi:val(v.sqi),rhythm:v.rhythm_label||'等待设备上报','quality-text':!d.online?'离线待采集':v.sqi==null?'尚无信号':v.sqi>=80?'信号清晰':v.sqi>=50?'信号一般':'请检查电极',link:d.online?`链路延迟 ${val(link.delay_ms)} ms`:'等待设备重新连接',fs:val(d.fs),updated:relative(link.last_frame_ms),posture:imu.posture_label||postureNames[imu.posture]||'未知',tilt:tiltSub(imu),motion:motionLabel(imu),temp:val(env.temp_c,1),'heat-index':heatSub(env),humi:val(env.humi_pct,0),press:val(env.press_hpa,1),'press-trend':pressTrendSub(env),lux:val(env.lux),'light-state':lightStateSub(env),'render-fps':val(state.chart?.getStats().fps)};
  for(const [k,vv]of Object.entries(values))$$(`[data-live="${k}"]`).forEach(el=>setText(el,vv));
  $$('[data-live="posture"]').forEach(el=>el.classList.toggle('detail-alert',imu.posture==='fallen'));
  $$('[data-live="motion"]').forEach(el=>el.classList.toggle('detail-warn',Boolean(imu.motion_artifact)));
  setHTML($('#env-level-slot'),envBadgeHtml(env));
  $$('[data-live="online"]').forEach(el=>setHTML(el,d.online?'<span class="dot"></span>在线':'<span class="dot offline"></span>离线'));
  $$('#quality-track i').forEach((el,i)=>el.classList.toggle('filled',i<Math.round((v.sqi||0)/10)));
  const label=$('#wave-live-label');if(label){setHTML(label,state.paused?`${icon('pause',12)}已暂停`:stale?`<span class="dot offline"></span>${d.online?'等待数据':'离线'}`:'<span class="dot"></span>实时');}
  const overlay=$('#wave-overlay');if(overlay){const shareFailure=state.route==='share'?(state.shareErrorCode===404?'分享链接不存在，或对应设备已移除':state.shareErrorCode===410?'分享链接已过期或已被吊销':state.shareError):'';const text=shareFailure||(!d.online?(state.blocks.length?'设备离线 · 保留最近一次波形':'设备离线 · 暂无波形数据'):state.connection==='unauthorized'?'登录已过期，请重新登录':state.connection==='forbidden'?'设备访问权限已变更':!demo()&&state.connection!=='connected'?'实时连接中断，正在重连…':!state.signalAt?'等待首个心电采样包':Date.now()-state.signalAt>6000?'暂未收到新采样 · 显示最近波形':state.paused?'波形已暂停 · 后台仍在接收':'');setText(overlay,text);overlay.classList.toggle('hidden',!text);const expanded=$('#expanded-status');if(expanded){setText(expanded,text);expanded.classList.toggle('hidden',!text);}}
  const detail=$('#detail-info');setText(detail,d.online?'体位与环境信息由板载传感器实时融合':'设备离线，以上为最近一次上报');
  const notice=$('#stream-notice');if(notice){let text='',type='',eventLink=false;if(state.error){text=state.error;type='error';}else if(!d.online)text='设备当前离线。指标保留最后一次上报值，重新连接后自动更新。';else if(d.sos_active){text='设备发出了 SOS 紧急呼叫，请查看事件并及时响应。';type='error';eventLink=true;}else if(imu.posture==='fallen'){text='端侧检测到疑似跌倒，请立即确认患者状态。';type='error';eventLink=true;}else if(imu.motion_artifact)text='检测到较强体动，当前心电信号可能受到影响。';else if(d.sdram?.syncing)text=`正在补传离线数据 · ${val(d.sdram.sync_pct)}%`;setHTML(notice,text?`<div class="alert-banner ${type}"><div class="alert-copy">${icon(type==='error'?'alert':'info',17)}<span>${esc(text)}</span></div>${eventLink?(state.route==='share'?'<button type="button" data-action="share-tab" data-tab="events">查看事件</button>':'<a href="#/events">查看事件</a>'):''}</div>`:'');}
}
function setDeviceSnapshot(d, {revision}={}) {
  // A delayed REST read must not roll back a newer WebSocket snapshot/boot.
  if(!d||!state.device||d.device_id!==state.device.device_id||(revision!==undefined&&revision!==state.deviceRevision))return false;
  const old=state.device;
  if(old&&old.device_id===d.device_id&&old.boot_id!=null&&d.boot_id!=null&&old.boot_id!==d.boot_id){state.blocks=[];state.chart?.reset();state.spectrumChart?.reset();if($('#expanded-canvas'))state.modalChart?.reset();state.signalAt=0;}
  const merged={...old,...d,my_role:d.my_role||old?.my_role};state.device=merged;
  if(!merged.online)state.signalAt=0;
  ++state.deviceRevision;
  state.devices=state.devices.map(x=>x.device_id===d.device_id?{...x,...merged}:x);
  syncChartStreaming();syncDevicePickers();
  return true;
}
function onMessage(message, epoch) {
  if(epoch!==state.deviceEpoch)return;
  if(message.type==='snapshot'){
    if(!setDeviceSnapshot(message.device))return;
    // Backlog is a historical snapshot, including when the TCP device is offline.
    // Only a subsequent live ECG packet can start the playback clock.
    state.blocks=[];state.signalAt=0;
    for(const block of message.backlog||[])cacheBlock(block);
    state.chart?.setSnapshot(state.blocks,{streaming:false});
    state.spectrumChart?.setSnapshot(state.blocks);
    if($('#expanded-canvas'))state.modalChart?.setSnapshot(state.blocks,{streaming:false});
    for(const ev of message.active_events||[])mergeEvent(ev);
    updateLive();
  }else if(message.type==='ecg'){
    if(message.device_id&&message.device_id!==state.device?.device_id)return;
    if(!addBlock(message))return;
    if(state.device){state.device.vitals={...state.device.vitals,...(message.rhythm_code!==undefined?{rhythm_label:rhythmLabels[message.rhythm_code]||'未知'}:{}),...Object.fromEntries(['hr','rr_ms','beat_count','sqi','rhythm_code','ecg_flags'].filter(k=>message[k]!==undefined).map(k=>[k,message[k]]))};}
  }else if(message.type==='telemetry'){if(!setDeviceSnapshot(message.device))return;updateManagedMuteStatus(message.device);for(const ev of message.active_events||[])mergeEvent(ev);updateLive();}
  else if(message.type==='event')mergeEvent(message.event);
  else if(message.type==='config_shadow'){if(state.device)state.device.config_shadow=message.config_shadow;state.config=message.config_shadow;updateConfigSync();}
  else if(message.type==='backfill_progress'){if(state.device)state.device.sdram={...state.device.sdram,...message,syncing:Boolean(message.syncing&&!message.done)};}
  else if(message.type==='cmd_update'){const cmd=message.cmd;if(cmd){state.commands=[cmd,...state.commands.filter(c=>c.cmd_id!==cmd.cmd_id)];updateCommandStatus(cmd);}}
  scheduleLiveUpdate();
}
function blockEnd(block) { return Number(block.t0)+(block.samples.length-1)/Number(block.fs); }
function cacheBlock(block, {resuming=false}={}) {
  const start=Number(block.t0),rate=Number(block.fs);
  if(block.t0===null||block.t0===undefined||block.t0===''||!Number.isFinite(start)||!Number.isFinite(rate)||rate<=0||rate>100000||!Array.isArray(block.samples)||!block.samples.length)return false;
  const end=blockEnd(block),last=state.blocks.at(-1);
  if(last&&end<=blockEnd(last)) {
    if(resuming&&end<blockEnd(last)-0.5/rate) {
      state.blocks=[];state.chart?.reset();state.spectrumChart?.reset();if($('#expanded-canvas'))state.modalChart?.reset();
    }else return false;
  }
  state.blocks.push(block);
  state.blocks=state.blocks.filter(item=>blockEnd(item)>=end-12);
  return true;
}
function addBlock(block) {
  if(!state.device||!cacheBlock(block,{resuming:!streamIsActive()}))return false;
  state.signalAt=Date.now();++state.deviceRevision;
  // A live sample also proves that the selected device is connected; do not
  // wait for the next periodic telemetry to leave an offline UI state.
  state.device={...state.device,online:true,fs:block.fs};
  state.devices=state.devices.map(device=>device.device_id===state.device.device_id?{...device,...state.device}:device);
  syncChartStreaming();state.chart?.push(block);state.spectrumChart?.push(block);
  if($('#expanded-canvas'))state.modalChart?.push(block);
  return true;
}
function eventOrder(a,b) { return (Number(b?.t_start_ms)||0)-(Number(a?.t_start_ms)||0); }
function normalizeEvents(rows) { return (Array.isArray(rows)?rows:[]).filter(e=>e&&e.id!=null).sort(eventOrder).slice(0,1000); }
// A REST reply may have been queried before the latest WS event.  Closed beats
// open and a later acknowledgement beats an earlier one; ties keep the WS row.
function newerEventRow(rest,ws) {
  const restEnded=rest.t_end_ms!=null, wsEnded=ws.t_end_ms!=null;
  if(restEnded!==wsEnded)return restEnded?rest:ws;
  const restAck=Number(rest.ack_at_ms)||0, wsAck=Number(ws.ack_at_ms)||0;
  if(restAck!==wsAck)return restAck>wsAck?rest:ws;
  return ws;
}
function mergeEventRows(rows) {
  const map=new Map();
  for(const row of normalizeEvents(rows))map.set(row.id,row);
  for(const row of state.events) {
    if(!row||row.id==null)continue;
    const rest=map.get(row.id);
    if(!rest){map.set(row.id,row);continue;}
    const newer=newerEventRow(rest,row);
    map.set(row.id,{...rest,...newer,has_wave:Boolean(rest.has_wave||row.has_wave)});
  }
  state.events=normalizeEvents([...map.values()]);
}
// Apply a REST event list.  ``rev`` is captured before the request; if any WS
// event (or another REST apply) landed meanwhile the reply is stale, so merge
// by id instead of replacing the list.  Matches setDeviceSnapshot's revision
// guard for the device snapshot.
function applyEventRows(rows,rev) {
  if(rev===state.eventsRevision)state.events=normalizeEvents(rows);
  else mergeEventRows(rows);
  ++state.eventsRevision;
}
function mergeEvent(event) {
  if(!event||event.device_id!==state.device?.device_id)return;
  ++state.eventsRevision;
  state.events=normalizeEvents([event,...state.events.filter(e=>e.id!==event.id)]);
  if(state.route==='events'&&state.eventsTab==='records'&&!$('#modal-root').children.length)renderPage();
}
async function selectDevice(id, {render=true}={}) {
  const epoch=++state.deviceEpoch;state.unsubscribe?.();state.unsubscribe=null;state.blocks=[];state.signalAt=0;state.paused=false;state.deviceRevision=0;state.chart?.setStreaming(false);state.chart?.reset();state.spectrumChart?.reset();
  state.device=state.devices.find(d=>d.device_id===id)||state.devices[0]||null;state.recent=[];state.events=[];state.history=[];state.historyLoadedRange=null;state.rules=[];state.commands=[];state.error='';state.eventError='';state.historyError='';state.config=null;state.eventPage=1;
  if(!state.device){if(render)renderPage();return;}
  const deviceId=state.device.device_id;storage.write(`xinji.selected.${state.client.mode}`,deviceId);state.connection='connecting';
  state.unsubscribe=state.client.subscribe(deviceId,{onMessage:m=>onMessage(m,epoch),onState:(s)=>{if(epoch!==state.deviceEpoch)return;state.connection=s;if(s!=='connected')state.signalAt=0;updateLive();}});
  if(render)renderPage();
  const revision=state.deviceRevision, eventsRev=state.eventsRevision;
  const results=await Promise.allSettled([state.client.getDevice(deviceId),state.client.getVitals(deviceId,{from:Date.now()-3600000,to:Date.now(),limit:3600}),state.client.getEvents(deviceId,{limit:1000})]);
  if(epoch!==state.deviceEpoch)return;
  if(results[0].status==='fulfilled')setDeviceSnapshot(results[0].value,{revision});else state.error=errorText(results[0].reason);
  if(results[1].status==='fulfilled')state.recent=results[1].value;
  if(results[2].status==='fulfilled')applyEventRows(results[2].value,eventsRev);
  state.loading=false;renderPage();await loadRouteData();
}
async function loadDevices({keep=true}={}) {
  const generation=clientGeneration;state.loading=true;state.error='';
  try{const devices=await state.client.getDevices();if(generation!==clientGeneration)return;state.devices=devices;state.loading=false;const preferred=keep?state.device?.device_id||storage.read(`xinji.selected.${state.client.mode}`):null;await selectDevice(preferred||devices[0]?.device_id);}
  catch(e){if(generation!==clientGeneration)return;state.error=errorText(e);state.loading=false;renderPage();}
}
async function loadRouteData() {
  const route=state.route,epoch=++state.routeEpoch,deviceEpoch=state.deviceEpoch;
  if(route==='share'){
    if(!state.shareToken||state.shareError||state.shareTab==='monitor')return;
    state.pageLoading=true;
    if(state.shareTab==='history'){state.historyError='';state.historyLoadedRange=currentRange();state.history=[];}
    else state.eventError='';
    renderPage();
    try{
      if(state.shareTab==='history'){const rows=await state.client.getPublicShareVitals(state.shareToken,{...state.historyLoadedRange,limit:100000});if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch)state.history=rows;}
      else{const eventsRev=state.eventsRevision;const events=await state.client.getPublicShareEvents(state.shareToken,{limit:1000});if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch)applyEventRows(events,eventsRev);}
    }catch(e){if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch){if(state.shareTab==='history')state.historyError=errorText(e);else state.eventError=errorText(e);}}
    finally{if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch&&state.route==='share'){state.pageLoading=false;renderPage();}}
    return;
  }
  if(route==='events'&&state.eventsTab==='channels'){
    if(state.authenticated){
      const pending=notifications.loadChannels();renderPage();
      await pending;
      if(epoch===state.routeEpoch&&state.route==='events'&&state.eventsTab==='channels')renderPage();
    }
    return;
  }
  if(!state.device){renderPage();return;}
  if(!['history','events'].includes(route))return;
  const id=state.device.device_id;
  if(route==='history'){state.historyError='';state.historyLoadedRange=currentRange();state.history=[];}
  else state.eventError='';
  state.pageLoading=true;renderPage();
  try{
    if(route==='history'){const rows=await state.client.getVitals(id,{...state.historyLoadedRange,limit:100000});if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch)state.history=rows;}
    else if(state.eventsTab==='rules'){const revision=ruleRevision;const rules=await state.client.getRules(id);if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch&&revision===ruleRevision)state.rules=rules.map(rule=>{const pending=ruleWrites.get(ruleWriteKey(rule.id,id));return pending?.client===state.client?{...rule,enabled:pending.enabled}:rule;});}
    else{const eventsRev=state.eventsRevision;const events=await state.client.getEvents(id,{limit:1000});if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch)applyEventRows(events,eventsRev);}
  }catch(e){if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch){if(route==='history')state.historyError=errorText(e);else state.eventError=errorText(e);}}
  finally{if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch){state.pageLoading=false;if(state.route===route)renderPage();}}
}
function routeTo() {
  const parsed=parseRoute(location.hash);
  if(parsed.route==='share'){
    enterShareMode(parsed.shareToken,parsed.shareTab).catch(e=>{state.loading=false;state.shareError=errorText(e);state.shareErrorCode=0;renderPage();});
    return;
  }
  if(state.route==='share'){exitShareMode(parsed.route);return;}
  state.route=parsed.route;
  ++state.routeEpoch;state.pageLoading=false;closeMobileMenu();closeModal();renderPage();loadRouteData();window.scrollTo({top:0});
}
async function enterShareMode(token,tab='monitor',{force=false}={}) {
  const same=state.route==='share'&&state.shareToken===token;
  if(same&&!force){state.shareTab=tab;renderPage();await loadRouteData();return;}
  closeModal();closeMobileMenu();
  ++clientGeneration;++state.deviceEpoch;++state.routeEpoch;
  state.unsubscribe?.();state.unsubscribe=null;
  state.client?.close();
  state.chart?.destroy();state.chart=null;state.spectrumChart?.destroy();state.spectrumChart=null;state.modalChart?.destroy();state.modalChart=null;
  state.route='share';state.shareToken=token;state.shareTab=tab;state.shareInfo=null;state.shareError='';state.shareErrorCode=0;state.shareClient=null;
  state.device=null;state.devices=[];state.events=[];state.recent=[];state.history=[];state.historyRange=null;state.historyLoadedRange=null;state.blocks=[];state.signalAt=0;state.paused=false;state.connection='connecting';state.error='';state.eventError='';state.historyError='';state.loading=true;state.pageLoading=false;state.eventPage=1;state.authenticated=true;state.deviceRevision=0;state.eventsRevision=0;
  const client=token.startsWith('shr_demo_')?new DemoClient():new ApiClient();
  state.shareClient=client;state.client=client;
  renderShareShell();renderPage();
  await loadShareData();
  window.scrollTo({top:0});
}
async function loadShareData() {
  const token=state.shareToken,generation=clientGeneration,client=state.client;
  state.loading=true;state.shareError='';state.shareErrorCode=0;state.error='';state.eventError='';state.historyError='';
  renderPage();
  try{
    const initial=await client.getPublicShare(token);
    if(generation!==clientGeneration||state.route!=='share'||state.shareToken!==token)return;
    state.shareInfo=initial;
    state.device=initial.device||null;
    state.devices=state.device?[{...state.device}]:[];
    state.events=normalizeEvents(initial.active_events||[]);
    state.loading=false;state.deviceRevision=0;
    state.connection='connecting';
    renderShareShell();renderPage();
    const epoch=++state.deviceEpoch;
    state.unsubscribe?.();
    state.unsubscribe=client.subscribeShare(token,{
      onMessage:message=>onMessage(message,epoch),
      onState:(value,message)=>{
        if(generation!==clientGeneration||state.route!=='share'||state.shareToken!==token)return;
        if(value==='not_found'||value==='expired'){
          state.shareErrorCode=value==='not_found'?404:410;
          state.shareError=message||(value==='not_found'?'分享链接不存在，或对应设备已移除。':'分享链接已过期或已被吊销。');
          state.connection=value;state.signalAt=0;renderPage();return;
        }
        state.connection=value;
        if(value!=='connected')state.signalAt=0;
        updateLive();
      }
    });
  }catch(error){
    if(generation!==clientGeneration||state.route!=='share')return;
    state.loading=false;
    state.shareErrorCode=error?.status===410?410:error?.status===404?404:0;
    state.shareError=state.shareErrorCode===410?'该临时分享链接已过期或已被吊销，请联系分享人重新生成。':state.shareErrorCode===404?'分享链接不存在，或对应设备已移除。':errorText(error);
    renderPage();
    return;
  }
  const results=await Promise.allSettled([
    client.getPublicShareVitals(token,{from:Date.now()-3600000,to:Date.now(),limit:3600}),
    client.getPublicShareEvents(token,{limit:1000})
  ]);
  if(generation!==clientGeneration||state.route!=='share'||state.shareToken!==token)return;
  if(results[0].status==='fulfilled')state.recent=results[0].value;
  if(results[1].status==='fulfilled')applyEventRows(results[1].value,state.eventsRevision);
  state.loading=false;renderPage();
  if(state.shareTab!=='monitor')await loadRouteData();
}
async function exitShareMode(route='monitor') {
  closeModal();closeMobileMenu();
  ++clientGeneration;++state.deviceEpoch;++state.routeEpoch;
  state.unsubscribe?.();state.unsubscribe=null;
  state.shareClient?.close();state.shareClient=null;
  state.client?.close();state.client=null;
  state.chart?.destroy();state.chart=null;state.spectrumChart?.destroy();state.spectrumChart=null;state.modalChart?.destroy();state.modalChart=null;
  state.route=route;state.shareToken='';state.shareTab='monitor';state.shareInfo=null;state.shareError='';state.shareErrorCode=0;
  state.device=null;state.devices=[];state.events=[];state.recent=[];state.history=[];state.historyRange=null;state.historyLoadedRange=null;state.blocks=[];state.signalAt=0;state.paused=false;state.loading=true;state.error='';state.eventError='';state.historyError='';state.pageLoading=false;state.eventPage=1;state.deviceRevision=0;state.eventsRevision=0;state.connection='connecting';
  let session=storage.read('xinji.session',true);
  if(session?.baseUrl){storage.remove('xinji.session',true);session=null;}
  if(session?.token){const client=new ApiClient({token:session.token});client.onUnauthorized=()=>{if(state.client===client)handleUnauthorized();};state.client=client;state.user=session.user;state.authenticated=true;}
  else{state.client=new DemoClient();state.user=state.client.user;state.authenticated=true;}
  renderShell();renderPage();
  await loadDevices({keep:false});
}
function closeMobileMenu() { $('#sidebar')?.classList.remove('open');$('#sidebar-overlay')?.classList.remove('open');$('[data-action="menu"]')?.setAttribute('aria-expanded','false'); }
function showModal(title, content, wide='', setup) {
  closeModal();state.modalInvoker=document.activeElement;
  $('#modal-root').innerHTML=`<div class="modal-backdrop"><section class="modal ${wide}" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-head"><h2 id="modal-title">${esc(title)}</h2><button class="icon-button" data-action="close-modal" aria-label="关闭对话框">${icon('close',20)}</button></div><div class="modal-body">${content}</div></section></div>`;
  document.body.style.overflow='hidden';setup?.();
  const focus=$('input:not([type=hidden]):not([type=checkbox]), select, textarea, button', $('.modal-body'))||$('.modal-head button');focus?.focus({preventScroll:true});
}
function closeModal() { state.modalChart?.destroy();state.modalChart=null;state.modalCleanup?.();state.modalCleanup=null;const wasOpen=$('#modal-root')?.children.length;$('#modal-root')?.replaceChildren();document.body.style.overflow='';if(wasOpen&&state.modalInvoker?.isConnected)state.modalInvoker.focus({preventScroll:true});state.modalInvoker=null; }
function modalError(message) { const el=$('#modal-error');if(el){el.textContent=message;el.scrollIntoView({block:'nearest'});}else toast(message,true); }
function formObject(form) { return Object.fromEntries(new FormData(form)); }
async function withForm(form, callback, busyText = '处理中…') { const submit=$('button[type=submit]',form);if(submit?.disabled)return;const label=submit?.innerHTML;if(submit){submit.disabled=true;submit.textContent=busyText;}const error=$('#modal-error');if(error)error.textContent='';try{await callback(formObject(form));}catch(e){if(form.isConnected&&e.code!=='CANCELLED')modalError(errorText(e));}finally{if(submit?.isConnected){submit.disabled=false;submit.innerHTML=label;}} }
function bindForm(selector, fn, busyText) { $(selector)?.addEventListener('submit',e=>{e.preventDefault();withForm(e.currentTarget,fn,busyText);}); }
const errorSlot='<div class="form-error" id="modal-error" role="alert"></div>';
async function exportHistory(button) {
  if(!state.device)return;button.disabled=true;
  try{const blob=await state.client.exportCsv(state.device.device_id,state.historyLoadedRange||currentRange());const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`${demo()?'demo-':''}ecg-${state.device.device_id}-${new Date().toISOString().slice(0,10)}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);toast('CSV 已导出，可使用 Excel 打开。');}catch(e){toast(errorText(e),true);}finally{if(button.isConnected)button.disabled=false;}
}
function expandWave() {
  showModal('实时心电波形',`<div class="inline"><span class="badge ${demo()?'neutral':''}">${demo()?'模拟信号':'真实设备'}</span><span class="muted" style="font-size:.8125rem">${esc(state.device?.bed_name)} · ${val(state.device?.fs)} Hz</span></div><div class="wave-wrap" style="height:min(48vh,400px)"><canvas id="expanded-canvas" aria-label="展开的心电电压波形，单位伏"></canvas><div id="expanded-status" class="wave-status hidden"></div></div><div class="wave-footer"><span>纵轴为采集电压 V · 0–3.3 V 映射 · 时间窗口 ${prefs.seconds} 秒</span><span>${state.paused?'当前波形已暂停':''}</span></div>`,'xwide',()=>{state.modalChart=new ECGChart($('#expanded-canvas'),{seconds:prefs.seconds,streaming:false});restoreChart(state.modalChart);});
  updateLive();
}

function sosResendBlock(event, active) {
  if (!(event.kind === 'sos' && active && event.ack_at_ms)) return '';
  const online = Boolean(state.device?.online), allowed = manage();
  const hint = !online
    ? '设备当前离线，无法重新下发 SOS 响应。设备重新连接后会自动补发。'
    : !allowed
      ? '当前设备仅有查看权限，无法重新下发 SOS 响应。'
      : '事件已确认，但设备端尚未解除 SOS。若设备未收到确认响应，可重新下发。';
  return `<div class="form-info mt-20" id="sos-resend"><div class="inline" style="gap:8px;align-items:flex-start">${icon('info',15)}<span>${esc(hint)}</span></div><div class="inline mt-20"><button class="btn" data-action="resend-sos-ack" data-id="${event.id}" ${online&&allowed?'':'disabled'}>${icon('refresh',15)}重新下发 SOS 响应</button></div></div>`;
}
async function openEvent(id) {
  const event=state.events.find(e=>e.id===Number(id));if(!event)return;
  const active=event.state==='on'&&!event.t_end_ms;
  const readOnly=state.route==='share';
  const readOnlyNote=readOnly?`<div class="form-info mt-20" id="share-readonly-note">${icon('lock',15)}临时分享链接仅支持只读查看与波形回放。</div>`:'';
  const ackSection=event.ack_at_ms?`<div class="note-box"><strong>${esc(event.ack_by||'操作者')} · ${fmt(event.ack_at_ms,true)} 已确认</strong>${esc(event.ack_note||'未填写备注')}</div>${readOnly?'':sosResendBlock(event,active)}`:readOnly?'':`<form class="form mt-20" id="ack-form"><div class="field"><label for="ack-note">确认备注 <span class="muted" style="font-weight:400">（选填）</span></label><textarea id="ack-note" name="note" maxlength="512" placeholder="记录处理情况，方便之后回看" ${manage()?'':'disabled'}></textarea></div>${errorSlot}<div class="form-actions"><span class="muted" style="font-size:.75rem;margin-right:auto">${manage()?'确认不会改变事件的发生状态。':'当前设备仅有查看权限。'}</span><button type="submit" class="btn primary" ${manage()?'':'disabled'}>${icon('check',15)}确认事件</button></div></form>`;
  showModal('事件详情',`<div class="inline">${badge(severityNames[event.severity]||'提示',event.severity)}${badge(active?'持续中':'已结束',active?'warn':'neutral')}<span class="spacer"></span><small class="muted">${esc(state.device?.bed_name)}</small></div><h3 style="font-size:1.25rem;font-weight:550;margin-top:18px">${esc(event.title||event.label||kindNames[event.kind])}</h3><dl class="modal-meta"><div><dt>发生时间</dt><dd>${fmt(event.t_start_ms,true)}</dd></div><div><dt>触发心率</dt><dd>${val(event.hr_trigger)} bpm</dd></div><div><dt>持续时长</dt><dd>${val(event.duration_s,1)} 秒</dd></div><div><dt>事件来源</dt><dd>${sourceName(event.source)}</dd></div><div><dt>确认状态</dt><dd>${event.ack_at_ms?'已确认':'待确认'}</dd></div><div><dt>结束时间</dt><dd>${event.t_end_ms?fmt(event.t_end_ms):'尚未结束'}</dd></div></dl><div id="event-sensor-meta">${eventSensorMetaHtml(event,event.meta)}</div><div style="border-top:1px solid var(--line);padding-top:20px"><h3 style="font-size:.9375rem;font-weight:550">事件波形片段</h3><div id="event-replay">${empty('正在载入波形','请稍候…','','pulse',true)}</div><div id="event-acc-replay"></div></div>${ackSection}${readOnlyNote}`,'wide',()=>{
    if(readOnly)return;
    bindForm('#ack-form',async data=>{const formElement=$('#ack-form');const result=await state.client.ackEvent(event.id,{note:data.note.trim()});if(!formElement?.isConnected)return;mergeEvent(result.event);closeModal();renderPage();toast(result.cmd?.status==='pending'?'事件已确认，SOS 安抚指令等待设备应答。':'事件已确认。');});
  });
  const target=$('#event-replay'), accTarget=$('#event-acc-replay'), metaTarget=$('#event-sensor-meta');
  try{const replay=readOnly?await state.client.getPublicShareReplay(state.shareToken,event.id):await state.client.getReplay(event.id);if(!target.isConnected)return;
    if(metaTarget&&replay.meta&&Object.keys(replay.meta).length){setHTML(metaTarget,eventSensorMetaHtml(event,{...(event.meta||{}),...replay.meta}));}
    if(accTarget&&replay.acc_mag_g?.length){
      const accFs=Number(replay.acc_fs)>0?Number(replay.acc_fs):8;
      const accSec=Math.max(0,(replay.acc_mag_g.length-1)/accFs);
      accTarget.innerHTML=`<div class="acc-envelope"><div class="acc-head"><h3>冲击加速度包络</h3><span>${val(accFs)} Hz · ${val(accSec,1)} 秒 · 虚线为 1.0 g 静息基准</span></div><div class="acc-wrap">${accEnvelopeChart(replay.acc_mag_g,{fs:accFs})}</div></div>`;
    }
    if(!replay.samples?.length){target.innerHTML=empty('暂无可回放片段',event.has_wave?'波形尚未就绪，可稍后重新打开。':'该事件未保存心电波形片段。','','pulse',true);return;}
    target.innerHTML=`<div class="wave-wrap"><canvas id="replay-canvas" role="img" aria-label="事件波形片段，采集电压，单位伏"></canvas></div><div class="wave-footer"><span>${val(replay.fs)} Hz · ${val(replay.samples.length/replay.fs,1)} 秒片段</span><span>电压 V · 相对时间轴</span></div>`;
    state.modalChart=new ECGChart($('#replay-canvas'),{live:false});state.modalChart.setReplay(replay);
  }catch(e){if(target.isConnected)target.innerHTML=empty('波形载入失败',errorText(e),'','alert',true);}
}
async function resendSosAck(button) {
  const event=state.events.find(e=>e.id===Number(button.dataset.id));
  const deviceId=event?.device_id||state.device?.device_id;
  if(!event||!deviceId)return;
  if(event.state!=='on'||event.t_end_ms){toast('事件已结束，无需重新下发 SOS 响应。');return;}
  if(!manage()){toast('当前设备仅有查看权限，无法重新下发 SOS 响应。',true);return;}
  if(!state.device?.online){toast('设备离线，无法重新下发 SOS 响应。请在设备重新连接后再试。',true);return;}
  if(button.getAttribute('aria-busy')==='true')return;
  button.setAttribute('aria-busy','true');button.disabled=true;const label=button.innerHTML;button.textContent='正在下发…';
  try{
    const cmd=await state.client.command(deviceId,'sos_ack',{ack_by:event.ack_by||state.user?.display_name||'值班人员',note:event.ack_note||'医护已响应'});
    const failed=['failed','offline','timeout'].includes(cmd.status);
    toast(failed?`SOS 响应重新下发失败：${commandStates[cmd.status]||'指令未下发'}。`:'SOS 响应已重新下发，等待设备应答。',failed);
  }catch(e){toast(errorText(e),true);}
  finally{if(button.isConnected){button.disabled=false;button.innerHTML=label;button.removeAttribute('aria-busy');}}
}
async function openRulePresets() {
  showModal('选择通知推送预设',`<p class="modal-description">预设只决定“收到哪些设备事件、离线多久时对外推送”，不会修改设备端判定阈值。规则仅对当前设备生效。</p><div id="preset-list">${empty('正在加载预设','请稍候…','','settings',true)}</div>`,'wide');
  const target=$('#preset-list');try{const result=await state.client.getPresets();if(!target.isConnected)return;state.presets=result.presets||[];target.innerHTML=`<div class="preset-grid">${state.presets.map((p,i)=>`<div class="preset-option"><div><h3>${esc(p.name)}</h3><p>${esc(p.description||describeRule(p))}</p></div><button class="btn small" data-action="use-preset" data-index="${i}">使用预设</button></div>`).join('')}</div>`;}catch(e){if(target.isConnected)target.innerHTML=empty('预设加载失败',errorText(e),'','alert',true);}
}
function openRuleEditor(rule) { return notifications.openRuleEditor(rule); }
async function toggleRule(id, checkbox) {
  const rule=state.rules.find(r=>r.id===Number(id));if(!rule||!manage()||ruleBusy(rule))return;
  const next=checkbox.checked,client=state.client,idAtStart=state.device.device_id,key=ruleWriteKey(rule.id,idAtStart);
  const write={client,enabled:next};ruleWrites.set(key,write);++ruleRevision;
  const current=()=>state.client===client&&state.device?.device_id===idAtStart;
  state.rules=state.rules.map(r=>r.id===rule.id?{...r,enabled:next}:r);checkbox.disabled=true;
  if(state.route==='events'&&state.eventsTab==='rules')renderPage();
  try{const result=await client.saveRule(idAtStart,{...rule,enabled:next});if(!current())return;++ruleRevision;state.rules=state.rules.map(r=>r.id===rule.id?result:r);toast(next?'规则已启用。':'规则已暂停。');}
  catch(e){if(!current()||e.code==='CANCELLED')return;++ruleRevision;state.rules=state.rules.map(r=>r.id===rule.id?rule:r);toast(errorText(e),true);}
  finally{
    if(ruleWrites.get(key)===write)ruleWrites.delete(key);
    if(current()&&state.route==='events'&&state.eventsTab==='rules')await loadRouteData();
  }
}
function confirmAction(title, description, label, handler) {showModal(title,`<p class="modal-description">${esc(description)}</p><form class="form" id="confirm-form">${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn danger">${esc(label)}</button></div></form>`,'',()=>bindForm('#confirm-form',handler));}
function pairCodeField() {
  return `<div class="field"><label for="pair-code">设备配对码</label><input id="pair-code" name="pair_code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required placeholder="000000" style="font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:1.5rem;letter-spacing:.35em;text-align:center;font-variant-numeric:tabular-nums"><small>设备屏幕显示的 6 位数字，配对码 5 分钟内有效。</small></div>`;
}
function iotdaFormValues() {
  return {
    iotda_host: ($('#iotda-host')?.value || '').trim(),
    iotda_port: Number($('#iotda-port')?.value || 1883),
    iotda_device_id: ($('#iotda-device-id')?.value || '').trim(),
    iotda_secret: ($('#iotda-secret')?.value || '').trim(),
  };
}
function validateIotda(values) {
  const host=String(values.iotda_host||'').trim(),deviceId=String(values.iotda_device_id||'').trim(),secret=String(values.iotda_secret||'').trim();
  const port=Number(values.iotda_port===''||values.iotda_port==null?0:values.iotda_port);
  if(!Number.isInteger(port)||port<0||port>65535)throw new Error('IoTDA 端口必须为 1..65535。');
  const enabled=Boolean(host||deviceId||secret)||![0,1883].includes(port);
  if(!enabled)return {iotda_host:'',iotda_port:1883,iotda_device_id:'',iotda_secret:''};
  if(!host||!deviceId||!secret)throw new Error('启用华为云时，IoTDA 域名、设备 ID 和设备密钥必须全部填写。');
  if(port<1)throw new Error('IoTDA 端口必须为 1..65535。');
  return {iotda_host:host,iotda_port:port,iotda_device_id:deviceId,iotda_secret:secret};
}
function openAddDevice() {
  if(!state.authenticated)return openConnect();
  showModal('添加设备',`<p class="modal-description">让新设备通电（若已配对过，开机时同时按住 KEY1 + KEY2 重置），设备屏幕会显示 6 位配对码。输入配对码后，云端会把设备配置写入板子并自动重启上线。</p><form id="device-create-form" class="form">${pairCodeField()}<div class="field"><label for="new-bed-name">设备名称</label><input id="new-bed-name" name="bed_name" maxlength="128" placeholder="例如：1 号监测设备" required></div><div class="field"><label for="new-device-id">设备 ID <span class="muted">（选填）</span></label><input id="new-device-id" name="device_id" maxlength="32" placeholder="留空自动生成，例如 ecg-01"><small>支持字母、数字、点、下划线及连字符，最多 32 字节。</small></div><div class="field"><label for="patient-note">设备备注 <span class="muted">（选填）</span></label><input id="patient-note" name="patient_note" maxlength="512" placeholder="例如：父亲卧室"></div><details><summary style="cursor:pointer;font-size:.875rem;color:var(--body)">华为云 IoTDA 配置（选填）</summary><div class="form-grid mt-20"><div class="field"><label for="iotda-host">IoTDA 域名 / IP</label><input id="iotda-host" name="iotda_host" maxlength="120" placeholder="例如：xxxx.iotda-device.cn-north-4.myhuaweicloud.com"></div><div class="field"><label for="iotda-port">MQTT 端口</label><input id="iotda-port" name="iotda_port" type="number" min="1" max="65535" value="1883"></div><div class="field"><label for="iotda-device-id">IoTDA 设备 ID</label><input id="iotda-device-id" name="iotda_device_id" maxlength="64" placeholder="华为云设备标识码"></div><div class="field"><label for="iotda-secret">IoTDA 设备密钥</label><input id="iotda-secret" name="iotda_secret" type="password" maxlength="32" autocomplete="off" placeholder="留空则不启用华为云"></div></div><small class="muted" style="display:block;margin-top:10px;line-height:1.7">全部留空表示不启用华为云；填写任意一项时，域名、设备 ID 和密钥必须齐全。</small></details>${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary">配对并添加设备</button></div></form>`,'',()=>bindForm('#device-create-form',async data=>{
    const formElement=$('#device-create-form');
    const code=(data.pair_code||'').trim();
    if(!/^\d{6}$/.test(code))throw new Error('请输入设备屏幕上的 6 位配对码。');
    const body={bed_name:(data.bed_name||'').trim(),patient_note:(data.patient_note||'').trim(),pair_code:code,...validateIotda(data)};
    const id=(data.device_id||'').trim();
    if(id){if(!/^[A-Za-z0-9_.-]{1,64}$/.test(id))throw new Error('设备 ID 只支持字母、数字、点、下划线和连字符。');body.device_id=id;}
    await state.client.createDevice(body);
    if(!formElement?.isConnected)return;
    closeModal();await loadDevices();toast('设备配对成功，正在自动重启上线。');
  },'正在下发配置到设备…'));
}
function configFields(config) {
  return `<div class="form-grid"><div class="field"><label for="thr-low">心率下限 <span class="muted">bpm</span></label><input type="number" name="thr_low" id="thr-low" min="20" max="220" value="${val(config.thr_low)}" required></div><div class="field"><label for="thr-high">心率上限 <span class="muted">bpm</span></label><input type="number" name="thr_high" id="thr-high" min="30" max="250" value="${val(config.thr_high)}" required></div><div class="field"><label for="cfg-fs">采样率 <span class="muted">Hz</span></label><input type="number" name="fs" id="cfg-fs" min="100" max="1000" value="${val(config.fs)}" required></div><div class="field"><label for="fall-sens">跌倒检测灵敏度</label><select name="fall_sens" id="fall-sens">${[['low','低'],['medium','中'],['high','高']].map(([k,v])=>`<option value="${k}" ${k===config.fall_sens?'selected':''}>${v}</option>`).join('')}</select></div></div><label class="switch"><input type="checkbox" name="notch_50hz" ${config.notch_50hz?'checked':''}><span class="switch-track"></span>50 Hz 工频陷波</label><details><summary style="cursor:pointer;font-size:.875rem;color:var(--body)">环境阈值</summary><div class="form-grid mt-20"><div class="field"><label for="temp-low">温度下限 °C</label><input type="number" step=".1" min="-20" max="60" name="temp_low" id="temp-low" value="${val(config.temp_low,1)}" required></div><div class="field"><label for="temp-high">温度上限 °C</label><input type="number" step=".1" min="-20" max="60" name="temp_high" id="temp-high" value="${val(config.temp_high,1)}" required></div><div class="field"><label for="humi-high">湿度上限 %</label><input type="number" step=".1" min="0" max="100" name="humi_high" id="humi-high" value="${val(config.humi_high,1)}" required></div></div></details>`;
}
async function openDeviceManager(id, tab='basic', shareToken='') {
  const device=state.devices.find(d=>d.device_id===id);if(!device)return;state.managedId=id;state.managedTab=tab;
  const editable=manage(device),isOwner=owner(device);
  if(tab==='pairing'&&!isOwner)tab='basic';
  if(tab==='sharing'&&!editable)tab='basic';
  if(tab==='sharing'){if(state.managedShareId!==id)state.managedShareToken='';state.managedShareId=id;if(shareToken)state.managedShareToken=shareToken;}
  const tabItems=[['basic','基本信息'],['config','采集配置'],['commands','远程控制']];
  if(editable)tabItems.push(['sharing','共享与分享']);
  if(isOwner)tabItems.push(['pairing','配对与云端']);
  const tabs=`<div class="tabs">${tabItems.map(([k,v])=>`<button class="tab ${tab===k?'active':''}" data-action="device-manager-tab" data-id="${esc(id)}" data-tab="${k}">${v}</button>`).join('')}</div>`;
  let body='';
  if(tab==='basic')body=`<form id="device-edit-form" class="form"><div class="inline">${badge(device.online?'在线':'离线',device.online?'':'neutral')}${badge(roleNames[device.my_role]||'查看','neutral')}<span class="muted" style="font-size:.8125rem">${esc(id)}</span></div><div class="field"><label for="edit-bed">设备名称</label><input id="edit-bed" name="bed_name" maxlength="128" value="${esc(device.bed_name)}" required ${editable?'':'disabled'}></div><div class="field"><label for="edit-note">设备备注</label><textarea id="edit-note" name="patient_note" maxlength="512" ${editable?'':'disabled'}>${esc(device.patient_note)}</textarea></div><div class="form-info">固件版本：${esc(device.fw||'尚未上报')}<br>设备拥有者：${esc(device.owner_username||'—')}<br>华为云 IoTDA：${device.iotda_configured?'已配置':'未启用'}</div>${errorSlot}<div class="form-actions"><button type="submit" class="btn primary" ${editable?'':'disabled'}>保存信息</button></div></form>${isOwner?`<div class="setting-row mt-20"><div><h3>删除设备</h3><p>断开连接并移除设备归属、成员与分享链接。</p></div><button class="btn small danger" data-action="delete-device" data-id="${esc(id)}">删除设备</button></div>`:''}${!isOwner&&state.user?.id!=null?`<div class="setting-row mt-20"><div><h3>退出共享设备</h3><p>退出后，该设备将从你的设备列表中移除，你将无法继续查看其监测数据。</p></div><button class="btn small danger" data-action="leave-device" data-id="${esc(id)}">退出共享</button></div>`:''}`;
  else body=`<div id="device-manager-body">${empty('正在读取设备信息','请稍候…','','settings',true)}</div>`;
  showModal(device.bed_name||id,tabs+body,'wide',()=>{
    if(tab==='basic')bindForm('#device-edit-form',async data=>{const formElement=$('#device-edit-form');await state.client.updateDevice(id,{bed_name:data.bed_name.trim(),patient_note:data.patient_note.trim()});if(!formElement?.isConnected)return;closeModal();await loadDevices();toast('设备信息已保存。');});
  });
  if(tab==='basic')return;
  const target=$('#device-manager-body');
  if(id!==state.device?.device_id){state.modalCleanup=state.client.subscribe(id,{onMessage:message=>{if(!target.isConnected)return;if(message.type==='cmd_update'&&message.cmd)updateCommandStatus(message.cmd);if(message.type==='telemetry')updateManagedMuteStatus(message.device);if(message.type==='config_shadow'){state.managedConfig=message.config_shadow;updateConfigSync();}}});}
  try{
    if(tab==='sharing'){
      const [members,shares]=await Promise.all([state.client.getMembers(id),state.client.getShares(id)]);
      if(!target.isConnected)return;
      const socketCleanup=state.modalCleanup;
      target.innerHTML=renderSharingTab({device,members,shares,currentUserId:state.user?.id??null,isOwner,isDemo:demo(),lastCreatedToken:state.managedShareToken,now:Date.now()});
      const sharingCleanup=mountSharingTab(target,{
        device,client:state.client,isOwner,isDemo:demo(),currentUserId:state.user?.id??null,toast,confirmAction,
        onRefresh:async createdToken=>{state.managedShareToken=createdToken||'';await openDeviceManager(id,'sharing');}
      });
      state.modalCleanup=()=>{sharingCleanup?.();socketCleanup?.();};
      return;
    }
    if(tab==='config'){
      const shadow=await state.client.getConfig(id);if(!target.isConnected)return;state.managedConfig=shadow;
      target.innerHTML=`<div class="inline mb-20"><span id="config-sync">${syncBadge(shadow.sync_state)}</span><span class="muted" style="font-size:.8125rem">${device.online?'设备在线，保存后下发配置。':'设备离线，配置将在重连后同步。'}</span></div><form id="config-form" class="form">${configFields(shadow.desired||{})}${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">关闭</button><button type="submit" class="btn primary" ${editable?'':'disabled'}>保存并同步</button></div></form>`;
      if(!editable)$$('input,select',$('#config-form')).forEach(el=>el.disabled=true);
      bindForm('#config-form',async data=>{
        const patch={};for(const key of ['thr_low','thr_high','fs','temp_low','temp_high','humi_high'])patch[key]=Number(data[key]);patch.fall_sens=data.fall_sens;patch.notch_50hz=data.notch_50hz==='on';
        if(patch.thr_low>=patch.thr_high)throw new Error('心率下限必须小于上限。');if(patch.temp_low>=patch.temp_high)throw new Error('温度下限必须小于上限。');
        const result=await state.client.updateConfig(id,patch);if(!target.isConnected)return;state.managedConfig=result.config_shadow;if(state.device?.device_id===id)state.device.config_shadow=result.config_shadow;updateConfigSync();toast(result.config_shadow.sync_state==='synced'?'配置已同步。':device.online?'配置已保存，等待设备确认。':'配置已保存，设备重连后自动同步。');
        setTimeout(async()=>{if(!target.isConnected)return;try{const fresh=await state.client.getConfig(id);if(!target.isConnected)return;state.managedConfig=fresh;if(state.device?.device_id===id)state.device.config_shadow=fresh;updateConfigSync();}catch{}},1600);
      });
    }else if(tab==='pairing'){
      const creds=await state.client.getCredentials(id);if(!target.isConnected)return;
      const configured=Boolean(creds.iotda_configured);
      target.innerHTML=`<div class="inline mb-20" id="iotda-status">${badge(configured?'已配置华为云 IoTDA':'未启用华为云 IoTDA',configured?'':'neutral')}<span class="muted" style="font-size:.8125rem">接入凭据仅设备拥有者可见</span></div>${errorSlot}<div class="form-section-title">华为云 IoTDA 配置（选填）</div><form id="iotda-save-form" class="form mt-20"><div class="form-grid"><div class="field"><label for="iotda-host">IoTDA 域名 / IP</label><input id="iotda-host" name="iotda_host" maxlength="120" value="${esc(creds.iotda_host)}" placeholder="例如：xxxx.iotda-device.cn-north-4.myhuaweicloud.com"></div><div class="field"><label for="iotda-port">MQTT 端口</label><input id="iotda-port" name="iotda_port" type="number" min="1" max="65535" value="${val(creds.iotda_port||1883)}"></div><div class="field"><label for="iotda-device-id">IoTDA 设备 ID</label><input id="iotda-device-id" name="iotda_device_id" maxlength="64" value="${esc(creds.iotda_device_id)}" placeholder="华为云设备标识码"></div><div class="field"><label for="iotda-secret">IoTDA 设备密钥</label><input id="iotda-secret" name="iotda_secret" type="password" maxlength="32" autocomplete="off" value="${esc(creds.iotda_secret)}" placeholder="留空则关闭华为云"></div></div><div class="form-info">仅保存配置不会改动板端；保存后需让设备进入配对模式并重新下发，才会在板端生效。</div><div class="form-actions"><button type="submit" class="btn">仅保存配置</button></div></form><hr class="divider"><div class="form-section-title">向设备下发配置（重新配对）</div><p class="modal-description mt-20">如需将当前凭据和华为云配置写入板子，请在板子开机时同时按住 KEY1 + KEY2 进入配对模式，输入屏幕上的 6 位配对码。</p><form id="device-pair-form" class="form">${pairCodeField()}<label class="switch"><input type="checkbox" name="rotate_token"><span class="switch-track"></span>同时轮换设备接入密钥（Token）</label><div class="form-actions"><button type="submit" class="btn primary">下发配置到设备</button></div></form><details class="mt-20"><summary style="cursor:pointer;font-size:.875rem;color:var(--body)">查看原始接入凭证（调试用）</summary><div class="form mt-20"><div class="field"><label>设备 ID</label><div class="credentials">${esc(creds.device_id)}</div></div><div class="field"><label>接入密钥</label><div class="credentials">${esc(creds.device_token||'—')}</div></div><div class="form-info">TCP 网关端口：${val(creds.tcp_port||9000)}${demo()?'<br>以上为演示凭证，不能用于真实设备连接。':''}</div></div></details>`;
      bindForm('#iotda-save-form',async data=>{
        const updated=await state.client.updateDevice(id,validateIotda(data));
        if(!target.isConnected)return;
        state.devices=state.devices.map(item=>item.device_id===id?{...item,...updated}:item);
        if(state.device?.device_id===id)state.device={...state.device,...updated};
        const status=$('#iotda-status');if(status)status.innerHTML=`${badge(updated.iotda_configured?'已配置华为云 IoTDA':'未启用华为云 IoTDA',updated.iotda_configured?'':'neutral')}<span class="muted" style="font-size:.8125rem">接入凭据仅设备拥有者可见</span>`;
        toast('华为云配置已保存。设备需重新配对后才会在板端生效。');
      },'正在保存配置…');
      bindForm('#device-pair-form',async data=>{
        const code=(data.pair_code||'').trim();
        if(!/^\d{6}$/.test(code))throw new Error('请输入设备屏幕上的 6 位配对码。');
        await state.client.pairDevice(id,{pair_code:code,...validateIotda(iotdaFormValues()),rotate_token:data.rotate_token==='on'});
        if(!target.isConnected)return;
        closeModal();await loadDevices();toast('配置已下发到设备，设备正在自动重启上线。');
      },'正在下发配置到设备…');
      return;
    }else{
      const commands=await state.client.getCommands(id,{limit:20});if(!target.isConnected)return;state.managedCommands=commands;
      const canSend=editable&&device.online;
      const fieldState=editable?'':'disabled';
      target.innerHTML=`<p class="modal-description">向设备发送提示、静音或 DAC 控制。静音与取消静音只下发，实际状态以设备上报为准。</p>${!device.online?'<div class="form-info mb-20">设备当前离线。重新连接后才能发送远程指令。</div>':''}<div class="form-section-title">设备当前状态</div><div id="managed-mute-state" class="inline mt-20 mb-20">${muteStateHtml(device)}</div><div class="form-section-title">远程提示音</div><div class="form-grid mt-20"><div class="field"><label for="command-beep-pattern">提示音类型</label><select id="command-beep-pattern" ${fieldState}>${[['short','短提示'],['alert','提醒'],['page','呼叫']].map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></div><div class="field"><label for="command-beep-duration">持续时间 <span class="muted">ms</span></label><input type="number" id="command-beep-duration" min="0" max="60000" step="100" value="1000" ${fieldState}></div><div class="field full"><label for="command-beep-tts">TTS 语音 <span class="muted">（选填）</span></label><input id="command-beep-tts" maxlength="200" placeholder="例如：请按时服药" ${fieldState}><small>设备支持 TTS 时随提示音播报；留空则不播报。</small></div></div><div class="inline mt-20"><button class="btn primary" data-action="send-command" data-op="beep" data-id="${esc(id)}" ${canSend?'':'disabled'}>${icon('volume',16)}发送提示音</button></div><hr class="divider"><div class="form-section-title">静音控制</div><div class="form-grid mt-20"><div class="field"><label for="command-mute-duration">静音时长 <span class="muted">秒</span></label><input type="number" id="command-mute-duration" min="0" max="86400" step="1" value="60" ${fieldState}><small>0 表示持续静音，直到下发“取消静音”或设备本地恢复。</small></div></div><div class="inline mt-20"><button class="btn" data-action="send-command" data-op="mute" data-id="${esc(id)}" ${canSend?'':'disabled'}>${icon('bell',16)}下发静音</button><button class="btn" data-action="send-command" data-op="unmute" data-id="${esc(id)}" ${canSend?'':'disabled'}>${icon('volume',16)}取消静音</button>${device.sos_active?`<button class="btn" data-action="send-command" data-op="sos_ack" data-id="${esc(id)}" ${canSend?'':'disabled'}>响应 SOS</button>`:''}</div><details class="mt-20"><summary style="cursor:pointer;font-size:.875rem;color:var(--body)">DAC 输出</summary><div class="inline mt-20"><button class="btn small" data-action="send-command" data-op="set_dac" data-enabled="true" data-id="${esc(id)}" ${canSend?'':'disabled'}>开启输出</button><button class="btn small" data-action="send-command" data-op="set_dac" data-enabled="false" data-id="${esc(id)}" ${canSend?'':'disabled'}>关闭输出</button></div></details><hr class="divider"><div class="inline mb-20"><h3 style="font-size:.9375rem;font-weight:550">最近指令</h3><span class="spacer"></span><button class="text-btn" data-action="device-manager-tab" data-id="${esc(id)}" data-tab="commands">刷新</button></div><div id="commands-list">${commandsHtml(commands)}</div>`;
    }
  }catch(e){if(target.isConnected)target.innerHTML=empty('读取失败',errorText(e),'','alert',true);}
}
function syncBadge(value) {return badge(({synced:'已同步',pending:'等待设备确认',offline:'离线待同步'})[value]||'等待同步',value==='synced'?'':'warn');}
function updateConfigSync() {if($('#config-sync')){const shadow=state.managedId===state.device?.device_id?state.device.config_shadow:state.managedConfig;$('#config-sync').innerHTML=syncBadge(shadow?.sync_state);}}
function muteStateHtml(device) {const detail=device.mute_active&&device.mute_since_ms?muteDetail(device):'静音状态以设备最近一次上报为准';return `${badge(device.mute_active?'已静音':'未静音',device.mute_active?'warn':'neutral')}${device.sos_active?badge('SOS 激活中','critical'):''}<span class="muted" style="font-size:.8125rem">${esc(detail)}</span>`;}
function updateManagedMuteStatus(device) {if(!device||state.managedId!==device.device_id||!$('#managed-mute-state'))return;$('#managed-mute-state').innerHTML=muteStateHtml(device);}
const commandNames={beep:'提示音',mute:'静音',unmute:'取消静音',sos_ack:'SOS 响应',set_dac:'DAC 输出',set_cfg:'配置同步'};
const commandStates={pending:'等待应答',sent:'已下发',acked:'设备已确认',timeout:'应答超时',offline:'设备离线',failed:'下发失败'};
function commandsHtml(commands) {return commands?.length?`<div class="table-scroll"><table style="min-width:420px"><thead><tr><th>指令</th><th>发送时间</th><th>状态</th></tr></thead><tbody>${commands.slice(0,20).map(c=>`<tr><td>${esc(commandNames[c.op]||c.op)}</td><td>${fmt(c.sent_at_ms)}</td><td>${badge(commandStates[c.status]||c.status,c.status==='acked'?'':['pending'].includes(c.status)?'warn':'neutral')}</td></tr>`).join('')}</tbody></table></div>`:empty('还没有指令记录','发送后可在这里查看设备的应答状态。','','file',true);}
function updateCommandStatus(cmd) {if(state.managedId===cmd.device_id&&$('#commands-list')){state.managedCommands=[cmd,...(state.managedCommands||[]).filter(c=>c.cmd_id!==cmd.cmd_id)];$('#commands-list').innerHTML=commandsHtml(state.managedCommands);}}
async function sendCommand(button) {
  const {id,op,enabled}=button.dataset;
  const transient=op==='mute'||op==='unmute';
  let params={};
  if(op==='beep'){
    const pattern=$('#command-beep-pattern')?.value||'short';
    const duration=Number($('#command-beep-duration')?.value||1000);
    const tts=($('#command-beep-tts')?.value||'').trim();
    if(!Number.isFinite(duration)||duration<0||duration>60000){toast('提示音持续时间需为 0–60000 毫秒。',true);return;}
    if(tts.length>200){toast('TTS 语音最多 200 个字符。',true);return;}
    params={pattern,duration_ms:Math.round(duration)};
    if(tts)params.tts=tts;
  }else if(op==='mute'){
    const raw=$('#command-mute-duration')?.value;
    const duration=raw==null||raw===''?60:Number(raw);
    if(!Number.isFinite(duration)||duration<0||duration>86400){toast('静音时长需为 0–86400 秒；0 表示持续静音。',true);return;}
    params={duration_s:Math.round(duration)};
  }else if(op==='set_dac'){
    params={enabled:enabled==='true'};
  }
  button.disabled=true;
  try{
    const cmd=await state.client.command(id,op,params);
    if(!transient)updateCommandStatus(cmd);
    let message=cmd.status==='pending'?'指令已提交，等待设备应答。':commandStates[cmd.status]||'指令已提交。';
    if(transient&&cmd.status==='sent')message=op==='mute'?'静音指令已下发，状态以设备上报为准。':'取消静音指令已下发，状态以设备上报为准。';
    toast(message,['failed','offline','timeout'].includes(cmd.status));
    if(state.device?.device_id!==id){setTimeout(async()=>{if(!$('#commands-list')||state.managedId!==id)return;try{state.managedCommands=await state.client.getCommands(id,{limit:20});$('#commands-list').innerHTML=commandsHtml(state.managedCommands);}catch{}},2000);}
  }catch(e){toast(errorText(e),true);}finally{if(button.isConnected)button.disabled=false;}
}
async function unmuteDevice(button) {
  const device=state.device;
  if(!device?.mute_active)return;
  if(!manage(device)){toast('当前设备仅有查看权限，无法取消静音。',true);return;}
  if(!device.online){toast('设备离线，无法取消静音。请在设备重新连接后再试。',true);return;}
  if(button.getAttribute('aria-busy')==='true')return;
  button.setAttribute('aria-busy','true');
  try{
    const cmd=await state.client.command(device.device_id,'unmute',{});
    const failed=['failed','offline','timeout'].includes(cmd.status);
    toast(failed?`取消静音失败：${commandStates[cmd.status]||'指令未下发'}。`:'取消静音指令已下发，状态以设备上报为准。',failed);
  }catch(e){toast(errorText(e),true);}
  finally{if(button.isConnected)button.removeAttribute('aria-busy');}
}
function openConnect(tab='login',saved=null) {
  const data=saved||{username:''};
  showModal(tab==='register'?'注册 ECG 账户':'登录 ECG 账户',`<p class="modal-description">登录后，查看你的设备、实时心电与采集记录。</p><div class="tabs"><button class="tab ${tab==='login'?'active':''}" data-action="auth-tab" data-tab="login">登录账户</button><button class="tab ${tab==='register'?'active':''}" data-action="auth-tab" data-tab="register">注册账户</button></div><form id="connect-form" class="form"><div class="field"><label for="login-username">用户名</label><input id="login-username" name="username" required pattern="[A-Za-z0-9_]{3,32}" minlength="3" maxlength="32" autocomplete="username" value="${esc(data.username)}" placeholder="3–32 位字母、数字或下划线"></div>${tab==='register'?'<div class="field"><label for="display-name">显示名称 <span class="muted">（选填）</span></label><input name="display_name" id="display-name" maxlength="64" autocomplete="nickname" placeholder="例如：课设演示员"></div>':''}<div class="field"><label for="login-password">密码</label><input type="password" id="login-password" name="password" required minlength="6" autocomplete="${tab==='register'?'new-password':'current-password'}" placeholder="至少 6 位"></div>${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary">${tab==='register'?'注册并登录':'登录账户'}</button></div></form>`,'',()=>bindForm('#connect-form',async form=>{
    const formEl=$('#connect-form');const client=new ApiClient();client.onUnauthorized=()=>{if(state.client===client)handleUnauthorized();};
    try{
      if(tab==='register'){const config=await client.authConfig();if(!formEl.isConnected){client.close();return;}if(!config.allow_register)throw new Error('此服务未开放注册，请联系管理员获取账户。');}
      const result=tab==='register'?await client.register({username:form.username,password:form.password,display_name:form.display_name||form.username}):await client.login({username:form.username,password:form.password});
      if(!formEl.isConnected){client.close();return;}
      storage.write('xinji.session',{token:result.token,user:result.user},true);
      closeModal();await switchClient(client,result.user);toast('已登录，当前显示设备采集数据。');
    }catch(error){if(state.client!==client)client.close();throw error;}
  }));
}
async function switchClient(client,user) {
  notifications.reset();
  ++clientGeneration;++state.deviceEpoch;++state.routeEpoch;state.unsubscribe?.();state.client?.close();state.chart?.destroy();state.chart=null;state.spectrumChart?.destroy();state.spectrumChart=null;
  state.client=client;state.user=user||client.user;state.devices=[];state.device=null;state.events=[];state.history=[];state.historyLoadedRange=null;state.recent=[];state.blocks=[];state.loading=true;state.authenticated=true;state.error='';state.eventError='';state.historyError='';state.paused=false;state.signalAt=0;state.deviceRevision=0;state.pageLoading=false;state.authOpening=false;
  state.route='monitor';history.replaceState(null,'','#/monitor');renderShell();renderPage();await loadDevices({keep:false});
}
function handleUnauthorized() {
  if(!state.authenticated||demo())return;
  closeModal();notifications.reset();++clientGeneration;++state.routeEpoch;++state.deviceEpoch;state.authenticated=false;state.user=null;storage.remove('xinji.session',true);state.client.token='';state.unsubscribe?.();state.client?.close();++state.deviceEpoch;
  state.devices=[];state.device=null;state.blocks=[];state.events=[];state.recent=[];state.history=[];state.signalAt=0;state.error='';state.loading=false;renderShell();renderPage();toast('登录已过期，请重新登录。',true);
}
function logout() {
  ++clientGeneration;++state.routeEpoch;closeModal();notifications.reset();storage.remove('xinji.session',true);state.client.logout();++state.deviceEpoch;state.unsubscribe?.();state.devices=[];state.device=null;state.events=[];state.history=[];state.recent=[];state.blocks=[];state.signalAt=0;state.authenticated=false;state.user=null;state.loading=false;state.error='';renderShell();renderPage();toast('已退出登录。');
}
function changePassword() {
  showModal('修改登录密码',`<form class="form" id="password-form"><div class="field"><label for="old-password">当前密码</label><input type="password" id="old-password" name="old_password" autocomplete="current-password" required></div><div class="field"><label for="new-password">新密码</label><input type="password" id="new-password" name="new_password" autocomplete="new-password" minlength="6" required></div><div class="field"><label for="repeat-password">确认新密码</label><input type="password" id="repeat-password" name="repeat_password" autocomplete="new-password" minlength="6" required></div>${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary">保存密码</button></div></form>`,'',()=>bindForm('#password-form',async data=>{const formElement=$('#password-form');if(data.new_password!==data.repeat_password)throw new Error('两次输入的新密码不一致。');await state.client.changePassword({old_password:data.old_password,new_password:data.new_password});if(!formElement?.isConnected)return;closeModal();toast('登录密码已更新。');}));
}

async function handleAction(event) {
  const target=event.target.closest('[data-action]');if(!target||target.disabled)return;
  const {action}=target.dataset;
  const changeOnly=['device-select','severity','page-size','toggle-rule','preference-seconds','preference-amplitude','preference-fps'];
  if(changeOnly.includes(action)&&event.type!=='change')return;
  if(!changeOnly.includes(action)&&event.type==='change')return;
  if(action==='device-search')return;
  try{
    if(action==='menu'){const open=$('#sidebar').classList.toggle('open');$('#sidebar-overlay').classList.toggle('open',open);target.setAttribute('aria-expanded',String(open));}
    else if(action==='close-menu')closeMobileMenu();
    else if(action==='connect')openConnect();
    else if(action==='close-modal')closeModal();
    else if(action==='device-select')await selectDevice(target.value);
    else if(action==='reload')await loadDevices();
    else if(action==='reload-page')await loadRouteData();
    else if(action==='wave-seconds'){prefs.seconds=Number(target.dataset.value);savePrefs();state.chart?.setSeconds(prefs.seconds);$$('[data-action="wave-seconds"]').forEach(b=>{const active=Number(b.dataset.value)===prefs.seconds;b.classList.toggle('selected',active);b.setAttribute('aria-pressed',String(active));});$('#window-label').textContent=`${prefs.seconds} s`;}
    else if(action==='spectrum-scale'){prefs.spectrumScale=target.dataset.value==='linear'?'linear':'db';savePrefs();state.spectrumChart?.setScale(prefs.spectrumScale);syncSpectrumUi();}
    else if(action==='spectrum-size'){prefs.spectrumSize=Number(target.dataset.value)===1024?1024:512;savePrefs();state.spectrumChart?.setFftSize(prefs.spectrumSize);syncSpectrumUi();}
    else if(action==='toggle-notch')await toggleNotch(target);
    else if(action==='pause'){state.paused=!state.paused;state.chart?.setPaused(state.paused);state.spectrumChart?.setPaused(state.paused);target.innerHTML=`${icon(state.paused?'play':'pause',14)}${state.paused?'继续':'暂停'}`;updateLive();}
    else if(action==='expand-wave')expandWave();
    else if(action==='page'){state.eventPage=Number(target.dataset.page);renderPage();}
    else if(action==='page-size'){prefs.pageSize=Number(target.value);savePrefs();state.eventPage=1;renderPage();}
    else if(action==='events-tab'){state.eventsTab=target.dataset.tab;state.eventPage=1;state.pageLoading=false;renderPage();await loadRouteData();}
    else if(action==='event-filter'){state.eventFilter=target.dataset.filter;state.eventPage=1;renderPage();}
    else if(action==='severity'){state.severity=target.value;state.eventPage=1;renderPage();}
    else if(action==='event-detail')await openEvent(target.dataset.id);
    else if(action==='resend-sos-ack')await resendSosAck(target);
    else if(action==='rule-presets')await openRulePresets();
    else if(action==='use-preset')openRuleEditor(state.presets[Number(target.dataset.index)]);
    else if(action==='edit-rule'){const r=state.rules.find(r=>r.id===Number(target.dataset.id));if(r&&!ruleBusy(r))openRuleEditor(r);}
    else if(action==='toggle-rule')await toggleRule(target.dataset.id,target);
    else if(action==='delete-rule'){const id=Number(target.dataset.id);confirmAction('删除通知推送规则','删除后，这条规则将不再推送通知。','删除规则',async()=>{const formElement=$('#confirm-form');await state.client.deleteRule(state.device.device_id,id);if(!formElement?.isConnected)return;closeModal();await loadRouteData();toast('规则已删除。');});}
    else if(action==='device-filter'){state.deviceFilter=target.dataset.filter;renderPage();}
    else if(action==='add-device')openAddDevice();
    else if(action==='view-device'){await selectDevice(target.dataset.id);location.hash='#/monitor';}
    else if(action==='manage-device')await openDeviceManager(target.dataset.id);
    else if(action==='device-manager-tab')await openDeviceManager(target.dataset.id,target.dataset.tab);
    else if(action==='delete-device'){const id=target.dataset.id;confirmAction('删除设备',`删除 ${id} 后，将断开设备连接并移除设备归属、成员及分享链接。确定继续？`,'删除设备',async()=>{const formElement=$('#confirm-form');await state.client.deleteDevice(id);if(!formElement?.isConnected)return;closeModal();await loadDevices();toast('设备已删除。');});}
    else if(action==='leave-device'){const id=target.dataset.id,userId=state.user?.id;if(userId==null)return;confirmAction('退出共享设备','退出后，该设备将从你的设备列表中移除，你将无法继续查看其监测数据。','退出共享',async()=>{const formElement=$('#confirm-form');await state.client.removeMember(id,userId);if(!formElement?.isConnected)return;closeModal();await loadDevices();toast('已退出该设备共享。');});}
    else if(action==='share-device')await openDeviceManager(target.dataset.id,'sharing');
    else if(action==='share-tab'){if(state.route!=='share'||!state.shareToken)return;const tab=['monitor','history','events'].includes(target.dataset.tab)?target.dataset.tab:'monitor';state.shareTab=tab;state.eventPage=1;history.replaceState(null,'',`#/share/${encodeURIComponent(state.shareToken)}/${tab}`);renderPage();await loadRouteData();}
    else if(action==='share-reload')await enterShareMode(state.shareToken,state.shareTab,{force:true});
    else if(action==='send-command')await sendCommand(target);
    else if(action==='unmute-device')await unmuteDevice(target);
    else if(action==='settings-tab'){state.settingsTab=target.dataset.tab;renderPage();}
    else if(action==='account'){state.settingsTab='account';if(state.route==='settings')renderPage();else location.hash='#/settings';}
    else if(action==='preference-seconds'){prefs.seconds=Number(target.value);savePrefs();toast('波形窗口偏好已保存。');}
    else if(action==='preference-amplitude'){prefs.amplitude=Number(target.value);savePrefs();toast('波形缩放偏好已保存。');}
    else if(action==='preference-fps'){prefs.showFrameRate=target.value==='on';savePrefs();toast(prefs.showFrameRate?'已显示波形绘制帧率。':'已关闭帧率显示。');}
    else if(action==='auth-tab'){if(target.dataset.tab===($('#connect-form [name="display_name"]')?'register':'login'))return;openConnect(target.dataset.tab,{username:$('#login-username')?.value||''});}
    else if(action==='demo-mode'){storage.remove('xinji.session',true);closeModal();await switchClient(new DemoClient());toast('已切换至独立演示数据。');}
    else if(action==='logout')logout();
    else if(action==='change-password')changePassword();
  }catch(e){if(e.code!=='CANCELLED')toast(errorText(e),true);}
}
document.addEventListener('click',handleAction);
document.addEventListener('change',handleAction);
document.addEventListener('input',e=>{if(e.target.matches('#device-search')){state.deviceQuery=e.target.value;const start=e.target.selectionStart;renderPage();const field=$('#device-search');field?.focus();try{field?.setSelectionRange(start,start);}catch{}}});
document.addEventListener('keydown',e=>{
  const modal=$('.modal');if(e.key==='Escape'){if(modal)closeModal();else closeMobileMenu();}
  if(e.key==='Tab'&&modal){const items=$$('button:not(:disabled),[href],input:not(:disabled):not([type=hidden]),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]',modal).filter(el=>el.getClientRects().length);const first=items[0],last=items[items.length-1];if(!first)return;if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}
});
window.addEventListener('hashchange',routeTo);
window.addEventListener('beforeunload',()=>{notifications.destroy();state.pageCleanup?.();clearTimeout(liveUpdateTimer);state.client?.close();state.chart?.destroy();state.spectrumChart?.destroy();state.modalChart?.destroy();clearInterval(refreshTimer);});
let refreshCount=0, refreshing=false;
async function refreshBackground() {
  updateLive();refreshCount++;
  if(state.route==='share'){
    if(refreshing||state.loading||!state.shareToken||state.shareError)return;
    if(state.shareTab==='monitor'&&refreshCount%60===0){
      refreshing=true;
      const generation=clientGeneration,epoch=state.deviceEpoch;
      try{const rows=await state.client.getPublicShareVitals(state.shareToken,{from:Date.now()-3600000,to:Date.now(),limit:3600});if(generation!==clientGeneration||epoch!==state.deviceEpoch||state.route!=='share')return;state.recent=rows;if($('#monitor-trend')){trendObserver?.disconnect();mountTrends();}}
      catch{}
      finally{refreshing=false;}
    }
    return;
  }
  if(refreshCount%15||refreshing||state.loading||!state.authenticated||!state.client)return;
  refreshing=true;const generation=clientGeneration,epoch=state.deviceEpoch,revision=state.deviceRevision;
  try{const devices=await state.client.getDevices();if(generation!==clientGeneration||epoch!==state.deviceEpoch)return;
    const changed=revision!==state.deviceRevision,selected=state.device;
    state.devices=devices.map(device=>changed&&device.device_id===selected?.device_id?{...device,...selected}:device);
    const d=devices.find(device=>device.device_id===selected?.device_id);
    if(changed){if(selected&&!d)state.devices.push(selected);}
    else if(d)setDeviceSnapshot(d,{revision});
    else if(selected){await selectDevice(devices[0]?.device_id);return;}
    updateLive();
    if(state.route==='devices'&&!$('.modal')&&document.activeElement?.id!=='device-search')renderPage();
    if(refreshCount%60===0&&state.device){const rows=await state.client.getVitals(state.device.device_id,{from:Date.now()-3600000,to:Date.now(),limit:3600});if(generation!==clientGeneration||epoch!==state.deviceEpoch)return;state.recent=rows;const trend=$('#monitor-trend');if(trend&&rows.length){trendObserver?.disconnect();mountTrends();}}
  }catch{}finally{refreshing=false;}
}
async function init() {
  const parsed=parseRoute(location.hash);
  refreshTimer=setInterval(refreshBackground,1000);
  if(parsed.route==='share'){await enterShareMode(parsed.shareToken,parsed.shareTab);return;}
  state.route=parsed.route;
  let session=storage.read('xinji.session',true);
  // Older builds allowed another service origin. Never send its saved token to this origin.
  if(session?.baseUrl){storage.remove('xinji.session',true);session=null;}
  storage.remove('xinji.backend');
  if(session?.token){const client=new ApiClient({token:session.token});client.onUnauthorized=()=>{if(state.client===client)handleUnauthorized();};state.client=client;state.user=session.user;}
  else state.client=new DemoClient();
  state.user=state.user||state.client.user;renderShell();renderPage();
  const initialClient=state.client;
  if(session?.token){try{const me=await initialClient.me();if(initialClient!==state.client)return;state.user=me.user;}catch(e){if(initialClient!==state.client||e.code==='CANCELLED')return;if(state.authenticated){state.error=errorText(e);state.loading=false;renderPage();}return;}}
  if(initialClient===state.client)await loadDevices();
}
init().catch(e=>{state.loading=false;state.error=errorText(e);renderPage();toast(errorText(e),true);});
