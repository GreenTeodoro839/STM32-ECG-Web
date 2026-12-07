import { ApiClient } from './api.js';
import { DemoClient } from './demo.js';
import { ECGChart, sparkline, trendChart } from './charts.js';
import { icon } from './icons.js';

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
const kindNames = {sos:'紧急呼叫',fall:'跌倒告警',tachy:'心动过速',brady:'心动过缓',arrhythmia:'心律不齐',lead_off:'导联脱落',symptom:'症状标记',env_temp:'环境温度异常',env_humi:'环境湿度异常',env_pressure:'气压变化',local_mute:'本地静音',rule:'规则告警'};
const severityNames = {info:'提示',warn:'关注',high:'高',critical:'紧急'};
const roleNames = {owner:'拥有者',manager:'管理员',viewer:'只读查看'};
const postureNames = {unknown:'未知',supine:'平躺',sitting:'静坐',standing:'站立',walking:'活动',fallen:'疑似跌倒'};
const metricNames = {hr:'心率',rr_ms:'R-R 间期',sqi:'信号质量',motion_score:'体动强度',tilt_deg:'倾斜角度',temp_c:'环境温度',humi_pct:'环境湿度',press_hpa:'气压',lux:'光照',offline_s:'离线时长',rhythm_code:'心律编码',posture:'体位',light_state:'光照状态',env_level:'环境状态',event_kind:'事件类型'};
const routes = {monitor:{title:'实时监测',icon:'pulse'},history:{title:'历史数据',icon:'history'},events:{title:'事件中心',icon:'bell'},devices:{title:'设备管理',icon:'device'},settings:{title:'系统设置',icon:'settings'}};
const prefs = {...{seconds:5,amplitude:1,pageSize:8}, ...(storage.read('xinji.preferences') || {})};
if (![5,10].includes(prefs.seconds)) prefs.seconds = 5;
if (![8,15,30].includes(prefs.pageSize)) prefs.pageSize = 8;
const state = {
  client:null, user:null, devices:[], device:null, events:[], history:[], recent:[], rules:[], commands:[],
  route:'monitor', eventsTab:'records', eventFilter:'all', severity:'', historyHours:1, historyRange:null,
  historyPage:1, eventPage:1, deviceFilter:'all', deviceQuery:'', settingsTab:'connection',
  connection:'connecting', loading:true, pageLoading:false, error:'', eventError:'', historyError:'',
  paused:false, signalAt:0, chart:null, modalChart:null, modalCleanup:null, modalInvoker:null,
  unsubscribe:null, deviceEpoch:0, routeEpoch:0, blocks:[], authenticated:true, authOpening:false,
  commandsLoaded:false, config:null
};
let refreshTimer;
let trendObserver;
let trendRaf;
let clientGeneration = 0;
const manage = d => ['owner','manager'].includes((d || state.device)?.my_role);
const owner = d => (d || state.device)?.my_role === 'owner';
const demo = () => state.client?.mode === 'demo';
const hasDevice = () => !!state.device;
const badge = (text, type = '') => `<span class="badge ${esc(type)}">${esc(text)}</span>`;
const offlineText = () => state.device?.online ? '' : '设备离线';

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
        <div class="sidebar-status"><div class="sidebar-status-title">${icon('server',15)}<span id="sidebar-mode">${demo()?'演示工作台':'设备服务'}</span></div><p id="sidebar-mode-desc">${demo()?'使用模拟数据体验完整流程':'已启用真实设备数据连接'}</p><button data-action="connect">${icon('link',13)}${demo()?'连接我的设备':'管理连接'}</button></div>
        <div class="profile"><div class="avatar">${icon('user',18)}</div><div class="profile-text"><strong id="profile-name">${esc(demo()?'演示用户':state.user?.display_name||state.user?.username||'未登录')}</strong><small>${demo()?'课程设计 · 展示模式':'ECG 监测工作台'}</small></div><button class="icon-button" data-action="account" aria-label="账户设置">${icon('settings',16)}</button></div>
      </div>
    </aside><button class="sidebar-overlay" id="sidebar-overlay" data-action="close-menu" aria-label="关闭导航菜单"></button>
    <header class="topbar"><div class="topbar-left"><button class="icon-button mobile-menu" data-action="menu" aria-label="打开导航菜单" aria-expanded="false">${icon('menu')}</button><div class="breadcrumbs"><span>监测工作台</span><span class="separator">/</span><span class="current" id="breadcrumb">${routes[state.route].title}</span></div></div>
      <div class="topbar-right"><span class="date">${dateLabel()}</span><button data-action="connect" class="mode-tag ${demo()?'':'live'}">${icon(demo()?'grid':'link',13)}${demo()?'演示模式':'真实连接'}</button><a href="#/events" class="topbar-bell" aria-label="查看事件中心">${icon('bell',19)}</a></div>
    </header><main class="page" id="page-content" tabindex="-1"></main>
  </div>`;
}
function devicePicker() {
  if (!state.devices.length) return '';
  return `<div class="device-picker">${icon('device',18)}<select data-action="device-select" aria-label="选择监测设备">${state.devices.map(d=>`<option value="${esc(d.device_id)}" ${state.device?.device_id===d.device_id?'selected':''}>${esc(d.bed_name||d.device_id)} · ${d.online?'在线':'离线'}</option>`).join('')}</select></div>`;
}
function heading(title, description, actions = devicePicker()) { return `<div class="page-heading"><div><h1>${title}</h1><p>${description}</p></div><div class="heading-actions">${actions}</div></div>`; }
function footer() { return `<footer class="page-footer"><span>${icon('shield',12)}${demo()?'当前为模拟数据，仅用于课程设计演示':'数据来自已连接设备 · 状态仅反映设备上报结果'}</span><span>心迹 ECG Monitor <span style="color:#bac3bc;margin:0 5px">/</span> 用心记录，每一次心跳</span></footer>`; }
function empty(title, text, button = '', symbol='pulse', small=false) { return `<div class="empty ${small?'small':''}">${icon(symbol,34)}<h3>${esc(title)}</h3><p>${esc(text)}</p>${button}</div>`; }
function noDevices() {
  if (!state.authenticated) return `<div class="panel">${empty('登录后连接设备','登录你的 ECG 服务，查看已绑定设备与采集记录。','<button class="btn primary" data-action="connect">连接并登录</button>','lock')}</div>`;
  if (state.error) return `<div class="panel">${empty('暂时无法载入设备',state.error,'<button class="btn" data-action="reload">重新加载</button>','server')}</div>`;
  return `<div class="panel">${empty('还没有监测设备','添加新设备，或使用设备 ID 和密钥绑定已有设备。','<button class="btn primary" data-action="add-device">添加设备</button>','device')}</div>`;
}
function panelError(message, action='reload-page') { return `<div class="alert-banner error"><div class="alert-copy">${icon('alert',18)}<span>${esc(message)}</span></div><button data-action="${action}">重新加载</button></div>`; }
function monitorPage() {
  let content = heading('实时监测','每一次心跳，都清晰可见。');
  if (state.loading) return content+`<div class="panel">${empty('正在载入监测设备','请稍候…','','pulse')}</div>`;
  if (!hasDevice()) return content+noDevices()+footer();
  const d=state.device, v=d.vitals||{}, env=d.env||{}, link=d.link||{};
  const hrData=state.recent.filter(x=>x.hr!=null).slice(-60).map(x=>x.hr);
  const qs = Array.from({length:10},(_,i)=>`<i class="${i<Math.round((v.sqi||0)/10)?'filled':''}"></i>`).join('');
  content += `<div id="stream-notice"></div><div class="stats-grid">
    <section class="stat-card"><div class="stat-head">当前心率${icon('heart')}</div><div class="stat-value"><span class="stat-number" data-live="hr">${val(positive(v.hr))}</span><span class="stat-unit">bpm</span></div><div class="stat-foot"><span data-live="rhythm" class="positive">${esc(v.rhythm_label||'等待设备上报')}</span>${sparkline(hrData,{width:90,height:26})}</div></section>
    <section class="stat-card"><div class="stat-head">R-R 间期${icon('clock')}</div><div class="stat-value"><span class="stat-number" data-live="rr_ms">${val(positive(v.rr_ms))}</span><span class="stat-unit">ms</span></div><div class="stat-foot"><span>相邻两次心搏间隔</span></div></section>
    <section class="stat-card"><div class="stat-head">信号质量${icon('signal')}</div><div class="stat-value"><span class="stat-number" data-live="sqi">${val(v.sqi)}</span><span class="stat-unit">/ 100</span></div><div class="stat-foot"><span data-live="quality-text">${v.sqi==null?'尚无信号':v.sqi>=80?'信号清晰':v.sqi>=50?'信号一般':'请检查电极'}</span><span class="quality-track" id="quality-track" aria-hidden="true">${qs}</span></div></section>
    <section class="stat-card"><div class="stat-head">设备连接${icon('wifi')}</div><div class="stat-value"><span class="stat-number connection-value" data-live="online">${d.online?'<span class="dot"></span>在线':'<span class="dot offline"></span>离线'}</span><span class="stat-unit">4G</span></div><div class="stat-foot"><span data-live="link">${d.online?`链路延迟 ${val(link.delay_ms)} ms`:'等待设备重新连接'}</span>${badge(roleNames[d.my_role]||'查看','neutral')}</div></section>
  </div>
  <section class="panel wave-panel"><div class="panel-heading wave-heading"><div><div class="panel-title"><h2>实时心电图</h2><span class="live-label" id="wave-live-label"><span class="dot"></span>实时</span></div><p class="panel-subtitle">单导联 · <span data-live="fs">${val(d.fs)}</span> Hz 采样</p></div><div class="panel-tools"><div class="segmented" aria-label="波形时间窗口"><button data-action="wave-seconds" data-value="5" class="${prefs.seconds===5?'selected':''}" aria-pressed="${prefs.seconds===5}">5 秒</button><button data-action="wave-seconds" data-value="10" class="${prefs.seconds===10?'selected':''}" aria-pressed="${prefs.seconds===10}">10 秒</button></div><button class="btn small" data-action="pause" id="pause-btn">${icon(state.paused?'play':'pause',14)}${state.paused?'继续':'暂停'}</button><button class="icon-button" data-action="expand-wave" aria-label="展开波形">${icon('expand',17)}</button></div></div>
    <div class="wave-wrap"><canvas id="live-canvas" role="img" aria-label="实时心电波形，纵轴为原始 ADC 采样值，横轴为秒"></canvas><span class="wave-stamp">${demo()?'DEMO SIGNAL':'ECG SIGNAL'}</span><div id="wave-overlay" class="wave-status hidden"></div></div>
    <div class="wave-footer"><div class="wave-footer-group"><span><i class="dot"></i><b>${demo()?'模拟信号':'原始采样'}</b></span><span>幅值 <b>ADC</b></span><span>时间窗 <b id="window-label">${prefs.seconds} s</b></span></div><div class="wave-footer-group secondary"><span>最近更新 <b data-live="updated">${relative(link.last_frame_ms)}</b></span>${icon('shield',13)}</div></div>
  </section>
  <div class="under-grid"><section class="panel"><div class="panel-heading"><div class="panel-title"><h2>近 1 小时心率</h2></div><a class="text-btn" href="#/history">查看历史</a></div><div class="mini-trend" id="monitor-trend">${state.recent.length?trendChart(state.recent,{width:650,height:155}):empty('暂无历史数据','收到采样后将在这里显示趋势。','','history',true)}</div></section>
    <section class="panel"><div class="panel-heading"><div class="panel-title"><h2>监测详情</h2></div><span class="legend">设备上报</span></div><dl class="details-grid">
      <div class="detail"><span class="detail-icon">${icon('posture',18)}</span><div><dt>当前体位</dt><dd data-live="posture">${esc(d.imu?.posture_label||postureNames[d.imu?.posture]||'未知')}</dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('thermometer',18)}</span><div><dt>环境温度</dt><dd><b data-live="temp" style="font-weight:450">${val(env.temp_c,1)}</b><span>°C</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('drop',18)}</span><div><dt>环境湿度</dt><dd><b data-live="humi" style="font-weight:450">${val(env.humi_pct,0)}</b><span>%</span></dd></div></div>
      <div class="detail"><span class="detail-icon">${icon('sun',18)}</span><div><dt>光照强度</dt><dd><b data-live="lux" style="font-weight:450">${val(env.lux)}</b><span>lux</span></dd></div></div>
    </dl><div class="detail-footer">${icon('info',13)}<span id="detail-info">${d.online?'体位与环境信息由传感器采集':'设备离线，以上为最近一次上报'}</span></div></section></div>`;
  return content+footer();
}
function rangeLabel() { return state.historyRange ? `${fmt(state.historyRange.from,true)} — ${fmt(state.historyRange.to,true)}` : `最近 ${state.historyHours} 小时`; }
function currentRange() { return state.historyRange || {from:Date.now()-state.historyHours*3600000,to:Date.now()}; }
function pagination(total, current, kind) {
  const size=prefs.pageSize, pages=Math.max(1,Math.ceil(total/size)); current=Math.min(pages,Math.max(1,current));
  let numbers=[]; for(let i=1;i<=pages;i++) if(i===1||i===pages||Math.abs(i-current)<=1) numbers.push(i);
  let before=0; const buttons=numbers.map(i=>{const gap=before&&i-before>1?'<span class="page-gap">…</span>':'';before=i;return gap+`<button class="${current===i?'current':''}" data-action="page" data-kind="${kind}" data-page="${i}" aria-label="第 ${i} 页" ${current===i?'aria-current="page"':''}>${i}</button>`;}).join('');
  return `<div class="pagination"><div class="pagination-meta"><span>${total?`第 ${(current-1)*size+1}–${Math.min(total,current*size)} 条，已载入 ${total.toLocaleString()} 条`:'已载入 0 条'}</span><select class="page-size" data-action="page-size" aria-label="每页条数">${[8,15,30].map(n=>`<option value="${n}" ${size===n?'selected':''}>${n} 条 / 页</option>`).join('')}</select></div><div class="page-controls"><button data-action="page" data-kind="${kind}" data-page="${current-1}" ${current<=1?'disabled':''} aria-label="上一页">${icon('chevronLeft',16)}</button>${buttons}<button data-action="page" data-kind="${kind}" data-page="${current+1}" ${current>=pages?'disabled':''} aria-label="下一页">${icon('chevronRight',16)}</button></div></div>`;
}
function historyPage() {
  let content=heading('历史数据','回看心率变化，让记录有迹可循。');
  if(!hasDevice()) return content+noDevices()+footer();
  const rows=state.history, hrs=rows.filter(r=>r.hr!=null&&Number.isFinite(Number(r.hr))).map(r=>Number(r.hr));
  const mean=hrs.length?Math.round(hrs.reduce((a,b)=>a+b,0)/hrs.length):null;
  const min=hrs.length?hrs.reduce((a,b)=>Math.min(a,b),Infinity):null, max=hrs.length?hrs.reduce((a,b)=>Math.max(a,b),-Infinity):null;
  const sorted=[...rows].reverse(), pages=Math.max(1,Math.ceil(rows.length/prefs.pageSize));state.historyPage=Math.min(state.historyPage,pages);
  const shown=sorted.slice((state.historyPage-1)*prefs.pageSize,state.historyPage*prefs.pageSize);
  content+=`<div class="toolbar"><div class="toolbar-main"><div class="segmented" aria-label="历史时间范围">${[1,6,24].map(h=>`<button data-action="history-range" data-hours="${h}" class="${!state.historyRange&&state.historyHours===h?'selected':''}">近 ${h} 小时</button>`).join('')}</div><button class="btn" data-action="custom-range">${icon('calendar',16)}自定义时间</button></div><div class="inline"><button class="icon-button" data-action="reload-page" aria-label="刷新历史数据">${icon('refresh',17)}</button><button class="btn" data-action="export" ${state.pageLoading?'disabled':''}>${icon('download',16)}导出 CSV</button></div></div>`;
  if(state.historyError) content+=panelError(state.historyError);
  content+=`<section class="panel">${state.pageLoading?'<div class="loading-bar"></div>':''}<div class="panel-heading"><div><div class="panel-title"><h2>心率趋势</h2></div><p class="panel-subtitle">${esc(rangeLabel())}</p></div><span class="legend">心率 · bpm</span></div><div class="summary-line"><span class="summary-item">平均心率 <b>${val(mean)}</b><small>bpm</small></span><span class="summary-item">最低 <b>${val(min)}</b><small>bpm</small></span><span class="summary-item">最高 <b>${val(max)}</b><small>bpm</small></span></div><div class="large-trend">${rows.length?trendChart(rows,{width:1100,height:215}):empty(state.pageLoading?'正在查询':'这段时间没有数据',state.pageLoading?'请稍候…':'尝试切换时间范围，或检查设备是否上传数据。','','history',true)}</div></section>
  <section class="panel history-table"><div class="table-heading"><h2>采样记录</h2><small>按时间倒序 · ${demo()?'模拟记录':'设备上报'}</small></div>${shown.length?`<div class="table-scroll"><table><thead><tr><th>采集时间</th><th>心率 <span class="muted">bpm</span></th><th>R-R 间期 <span class="muted">ms</span></th><th>信号质量</th><th>体位</th><th>数据来源</th></tr></thead><tbody>${shown.map(r=>`<tr><td>${fmt(r.t_ms,true)}</td><td class="table-primary">${val(r.hr)}</td><td>${val(r.rr_ms)}</td><td>${val(r.sqi)} <span class="muted">/ 100</span></td><td>${esc(postureNames[r.posture]||'未知')}</td><td>${badge(r.source==='backfill'?'离线补传':'实时采集',r.source==='backfill'?'info':'neutral')}</td></tr>`).join('')}</tbody></table></div>`:empty('暂无采样记录','所选时段内的采样记录会显示在这里。','','file',true)}${pagination(rows.length,state.historyPage,'history')}</section>${rows.length>=100000?'<p class="list-note">已达到单次查询上限，建议缩小时间范围以查看完整记录。</p>':''}`;
  return content+footer();
}
function filteredEvents() { return state.events.filter(e=>(state.eventFilter==='all'||(state.eventFilter==='pending'?!e.ack_at_ms:!!e.ack_at_ms))&&(!state.severity||e.severity===state.severity)); }
function eventsPage() {
  let content=heading('事件中心','关注重要变化，及时查看与确认。');
  if(!hasDevice()) return content+noDevices()+footer();
  content+=`<div class="tabs" role="tablist" aria-label="事件中心页面"><button class="tab ${state.eventsTab==='records'?'active':''}" role="tab" aria-selected="${state.eventsTab==='records'}" data-action="events-tab" data-tab="records">事件记录</button><button class="tab ${state.eventsTab==='rules'?'active':''}" role="tab" aria-selected="${state.eventsTab==='rules'}" data-action="events-tab" data-tab="rules">报警规则</button></div>`;
  if(state.eventsTab==='rules') return content+rulesPage()+footer();
  const rows=filteredEvents();state.eventPage=Math.min(state.eventPage,Math.max(1,Math.ceil(rows.length/prefs.pageSize)));
  const shown=rows.slice((state.eventPage-1)*prefs.pageSize,state.eventPage*prefs.pageSize);
  content+=`<div class="toolbar"><div class="toolbar-main"><div class="segmented">${[['all','全部事件'],['pending','未确认'],['acked','已确认']].map(([key,label])=>`<button data-action="event-filter" data-filter="${key}" class="${state.eventFilter===key?'selected':''}">${label}</button>`).join('')}</div><select data-action="severity" aria-label="按事件等级筛选"><option value="">全部等级</option>${Object.entries(severityNames).map(([k,v])=>`<option value="${k}" ${state.severity===k?'selected':''}>${v}</option>`).join('')}</select></div><button class="btn" data-action="reload-page">${icon('refresh',15)}刷新记录</button></div>`;
  if(state.eventError)content+=panelError(state.eventError);
  content+=`<section class="panel">${state.pageLoading?'<div class="loading-bar"></div>':''}<div class="table-heading"><h2>最近 24 小时</h2><div class="event-summary"><span>未确认<b>${state.events.filter(e=>!e.ack_at_ms).length}</b></span><span>已载入<b>${state.events.length}</b></span></div></div>${shown.length?`<div class="table-scroll"><table class="event-table"><thead><tr><th>事件</th><th>发生时间</th><th>等级</th><th>事件状态</th><th>确认状态</th><th>操作</th></tr></thead><tbody>${shown.map(e=>`<tr><td><div class="event-title"><span class="event-symbol ${esc(e.severity)}">${icon(['sos','fall'].includes(e.kind)?'alert':e.kind==='lead_off'?'link':'pulse',16)}</span><span class="table-primary">${esc(e.title||e.label||kindNames[e.kind]||e.kind)}<small class="table-secondary">${esc(e.source==='rule'?'规则引擎':'设备上报')}</small></span></div></td><td class="nowrap">${fmt(e.t_start_ms,true)}</td><td>${badge(severityNames[e.severity]||'提示',e.severity)}</td><td>${badge(e.state==='on'&&!e.t_end_ms?'持续中':'已结束',e.state==='on'&&!e.t_end_ms?'warn':'neutral')}</td><td>${e.ack_at_ms?'<span class="muted">已确认</span>':'<span style="color:var(--amber)">未确认</span>'}</td><td><button class="text-btn" data-action="event-detail" data-id="${e.id}">查看详情</button></td></tr>`).join('')}</tbody></table></div>`:empty(state.pageLoading?'正在加载事件':'没有符合条件的事件',state.pageLoading?'请稍候…':'可切换筛选条件，或等待设备上报。','','checkCircle',true)}${pagination(rows.length,state.eventPage,'events')}</section><p class="list-note">事件的结束状态与人工确认分别记录。${state.events.length>=1000?' 已载入最近 1,000 条事件，已达到本次查询上限。':''}</p>`;
  return content+footer();
}
function conditionText(rule) {
  return (rule.conditions||[]).map(c=>`${metricNames[c.metric]||c.metric} ${c.op==='in'?'包含':c.op} ${Array.isArray(c.value)?c.value.map(v=>kindNames[v]||postureNames[v]||v).join(' / '):kindNames[c.value]||postureNames[c.value]||c.value}${c.metric==='hr'?' bpm':c.metric==='offline_s'?' 秒':''}`).join(rule.logic==='OR'?'，或 ':'，且 ');
}
function rulesPage() {
  let content=`<div class="toolbar"><p class="muted" style="font-size:.875rem">为当前设备设置需要关注的变化。</p><button class="btn primary" data-action="rule-presets" ${manage()?'':'disabled'}>${icon('plus',16)}添加预设规则</button></div>`;
  if(state.eventError)content+=panelError(state.eventError);
  if(state.pageLoading) return content+`<div class="panel">${empty('正在载入规则','请稍候…','','settings')}</div>`;
  if(!state.rules.length)return content+`<div class="panel">${empty('还没有报警规则','从常用预设开始，再根据课设需要调整。',manage()?'<button class="btn" data-action="rule-presets">选择预设规则</button>':'','bell')}</div>`;
  content+=`<div class="rule-grid">${state.rules.map(r=>`<section class="panel rule-card"><div class="rule-top"><h3>${esc(r.name)}</h3><label class="switch"><input type="checkbox" data-action="toggle-rule" data-id="${r.id}" ${r.enabled?'checked':''} ${manage()?'':'disabled'} aria-label="${esc(r.name)} 启用"><span class="switch-track"></span></label></div><p class="rule-description">${esc(conditionText(r))}</p><div class="rule-footer"><div class="inline">${badge(severityNames[r.severity]||'关注',r.severity)}<small>持续 ${val(r.duration_s)} 秒</small></div><button class="text-btn" data-action="edit-rule" data-id="${r.id}">${manage()?'编辑规则':'查看规则'}</button></div></section>`).join('')}</div><p class="list-note">规则在后端持续评估；前端关闭后仍会按配置运行。</p>`;
  return content;
}
function devicesPage() {
  let content=heading('设备管理','连接你的设备，有序管理每一次采集。',`<button class="btn" data-action="bind-device">${icon('link',16)}绑定已有设备</button><button class="btn primary" data-action="add-device">${icon('plus',17)}添加设备</button>`);
  if(!state.authenticated)return content+noDevices()+footer();
  const rows=state.devices.filter(d=>(state.deviceFilter==='all'||(state.deviceFilter==='online'?d.online:!d.online))&&`${d.bed_name} ${d.device_id} ${d.patient_note}`.toLowerCase().includes(state.deviceQuery.toLowerCase()));
  content+=`<div class="toolbar"><div class="toolbar-main"><div class="segmented">${[['all','全部设备'],['online','在线'],['offline','离线']].map(([key,label])=>`<button data-action="device-filter" data-filter="${key}" class="${state.deviceFilter===key?'selected':''}">${label}${key==='all'?` · ${state.devices.length}`:''}</button>`).join('')}</div><input type="search" id="device-search" data-action="device-search" aria-label="搜索设备" placeholder="搜索名称或设备 ID" value="${esc(state.deviceQuery)}" style="font-size:.8125rem;max-width:240px;padding:10px 12px"></div><button class="icon-button" data-action="reload" aria-label="刷新设备列表">${icon('refresh',18)}</button></div>`;
  if(state.error)content+=panelError(state.error,'reload');
  content+=rows.length?`<div class="device-grid">${rows.map(d=>`<section class="panel device-card ${d.online?'':'offline'}"><div class="device-card-head"><span class="device-symbol">${icon('device',27)}</span>${badge(d.online?'在线':'离线',d.online?'':'neutral')}</div><h2>${esc(d.bed_name||d.device_id)}</h2><p class="device-id">${esc(d.device_id)}</p><dl class="device-info"><div><dt>设备备注</dt><dd>${esc(d.patient_note||'未填写')}</dd></div><div><dt>传输方式</dt><dd>4G 蜂窝网络</dd></div><div><dt>采样率</dt><dd>${val(d.fs)} Hz</dd></div><div><dt>我的权限</dt><dd>${esc(roleNames[d.my_role]||'查看')}</dd></div><div><dt>最近上报</dt><dd>${esc(relative(d.link?.last_frame_ms))}</dd></div></dl><div class="device-card-actions"><button class="btn ${d.online?'primary':''}" data-action="view-device" data-id="${esc(d.device_id)}">查看监测</button><button class="btn" data-action="manage-device" data-id="${esc(d.device_id)}">${icon('settings',15)}管理</button></div></section>`).join('')}</div>`:`<div class="panel">${empty('没有匹配的设备',state.devices.length?'尝试其他关键词或筛选条件。':'添加或绑定后，设备会显示在这里。',state.devices.length?'':'<button class="btn primary" data-action="add-device">添加设备</button>','device')}</div>`;
  content+=`<div class="device-bottom-note">${icon('info',17)}<span>新增设备后，将设备 ID 与接入密钥写入单片机配置。设备连入服务后，在线状态会自动更新。</span></div>`;
  return content+footer();
}
function settingsPage() {
  let content=heading('系统设置','让工作台适合你的使用习惯。','');
  content+=`<div class="settings-layout"><nav class="settings-nav" aria-label="设置分类">${[['connection','server','数据连接'],['display','grid','显示偏好'],['account','user','账户安全'],['about','info','关于项目']].map(([k,i,n])=>`<button data-action="settings-tab" data-tab="${k}" class="${state.settingsTab===k?'active':''}">${icon(i,17)}${n}</button>`).join('')}</nav><section class="panel settings-panel">`;
  if(state.settingsTab==='connection') content+=`<h2>数据连接</h2><p class="settings-intro">演示模式可用于体验页面与答辩展示。连接后端后，工作台会切换为你的设备数据。</p><div class="connection-card">${icon(demo()?'grid':'server',24)}<div><h3>${demo()?'当前使用演示数据':'已配置后端服务'}</h3><p>${demo()?'模拟设备、采样与事件，不来自真实采集。':esc(state.client.baseUrl||'当前站点（同源 /api 与 /ws）')}</p></div>${badge(demo()?'演示模式':state.authenticated?'已登录':'需要登录',demo()?'neutral':'')}</div><div class="setting-row"><div><h3>${demo()?'接入 ECG 服务':'管理服务连接'}</h3><p>使用后端账号登录，读取设备、波形与历史记录。</p></div><button class="btn primary" data-action="connect">${demo()?'连接后端':'重新连接'}</button></div>${!demo()?'<div class="setting-row"><div><h3>切换到演示模式</h3><p>使用独立模拟数据，便于演示页面功能。</p></div><button class="btn" data-action="demo-mode">进入演示</button></div>':''}<div class="setting-row"><div><h3>连接方式</h3><p>支持同源部署，也支持指定后端地址。推荐将前端和后端放在同一域名下。</p></div></div>`;
  if(state.settingsTab==='display')content+=`<h2>显示偏好</h2><p class="settings-intro">偏好保存在当前浏览器，下次打开时自动恢复。</p><div class="setting-row"><div><h3>默认波形窗口</h3><p>每屏显示的心电信号时长。</p></div><select data-action="preference-seconds" aria-label="默认波形窗口"><option value="5" ${prefs.seconds===5?'selected':''}>5 秒</option><option value="10" ${prefs.seconds===10?'selected':''}>10 秒</option></select></div><div class="setting-row"><div><h3>波形纵向缩放</h3><p>仅影响显示，原始采样值保持不变。</p></div><select data-action="preference-amplitude" aria-label="波形纵向缩放">${[.5,1,2].map(v=>`<option value="${v}" ${prefs.amplitude===v?'selected':''}>${v} ×</option>`).join('')}</select></div><div class="setting-row"><div><h3>列表每页条数</h3><p>应用于历史数据与事件记录。</p></div><select data-action="page-size" aria-label="列表每页条数">${[8,15,30].map(n=>`<option value="${n}" ${prefs.pageSize===n?'selected':''}>${n} 条</option>`).join('')}</select></div>`;
  if(state.settingsTab==='account')content+=`<h2>账户安全</h2><p class="settings-intro">${demo()?'演示模式无需登录。接入后端后，可以在这里管理账户。':'登录信息仅保存在当前标签页会话中，关闭标签页后清除。'}</p><div class="connection-card">${icon('user',24)}<div><h3>${esc(demo()?'演示用户':state.user?.display_name||state.user?.username||'未登录')}</h3><p>${esc(demo()?'用于课程设计体验':state.user?.username||'请连接后端并登录')}</p></div></div>${demo()?'<button class="btn primary" data-action="connect">连接并登录</button>':'<div class="setting-row"><div><h3>登录密码</h3><p>修改当前账户的登录密码。</p></div><button class="btn" data-action="change-password">修改密码</button></div><div class="setting-row"><div><h3>退出登录</h3><p>清除当前会话并断开实时数据连接。</p></div><button class="btn" data-action="logout">退出登录</button></div>'}`;
  if(state.settingsTab==='about')content+=`<div class="about-mark"><span class="brand-symbol">${icon('pulse',34)}</span><div><h2>心迹 · ECG Monitor</h2><p>STM32 心电监测课程设计</p></div></div><p class="about-copy">从单片机到浏览器，让每一次采集清晰可见。心迹以实时心电为核心，将历史记录、事件与设备管理组织在各自的页面中。</p><div class="about-grid">${[['pulse','实时监测','原始 ECG 波形与关键指标'],['history','历史回看','心率趋势、分页与 CSV 导出'],['bell','事件记录','波形片段回放与人工确认'],['device','设备管理','设备接入、配置与指令记录']].map(([i,t,d])=>`<div class="about-feature">${icon(i,21)}<h3>${t}</h3><p>${d}</p></div>`).join('')}</div><p class="about-copy">版本 1.0 · 本项目用于课程设计与功能展示。波形显示原始 ADC 计数，设备状态与心律文字来自上报数据。</p>`;
  return content+'</section></div>'+footer();
}
function renderPage() {
  trendObserver?.disconnect();cancelAnimationFrame(trendRaf);
  state.chart?.destroy();state.chart=null;
  if(!$('#page-content'))return;
  $('#page-content').innerHTML = ({monitor:monitorPage,history:historyPage,events:eventsPage,devices:devicesPage,settings:settingsPage}[state.route])();
  $('#breadcrumb').textContent=routes[state.route].title;
  $$('.nav-link').forEach(a=>{const active=a.hash===`#/${state.route}`;a.classList.toggle('active',active);if(active)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});
  document.title=`${routes[state.route].title} · 心迹 ECG`;
  if($('#live-canvas')){state.chart=new ECGChart($('#live-canvas'),{seconds:prefs.seconds});state.chart.setAmplitude(prefs.amplitude);state.blocks.forEach(b=>state.chart.push(b));state.chart.setPaused(state.paused);}
  mountTrends();updateLive();
}
function mountTrends(){
  const containers=$$('#monitor-trend, .large-trend');
  const draw=()=>{for(const el of containers){if(!el.isConnected)continue;const rows=el.id==='monitor-trend'?state.recent:state.history;if(!rows.length)continue;const css=getComputedStyle(el);const width=el.clientWidth-parseFloat(css.paddingLeft)-parseFloat(css.paddingRight);const height=el.clientHeight-parseFloat(css.paddingTop)-parseFloat(css.paddingBottom);el.innerHTML=trendChart(rows,{width:Math.max(240,width),height:Math.max(130,height)});}};
  draw();trendObserver=new ResizeObserver(()=>{cancelAnimationFrame(trendRaf);trendRaf=requestAnimationFrame(draw);});containers.forEach(el=>trendObserver.observe(el));
}
function updateLive() {
  const pending=state.events.filter(e=>!e.ack_at_ms).length;
  const nb=$('#nav-event-count');if(nb){nb.textContent=pending;nb.classList.toggle('hidden',!pending);}
  if(state.route!=='monitor'||!state.device)return;
  const d=state.device,v=d.vitals||{},link=d.link||{},env=d.env||{};
  const stale=!state.signalAt||!d.online||(!demo()&&state.connection!=='connected')||(state.signalAt&&Date.now()-state.signalAt>6000);
  const values={hr:val(positive(v.hr)),rr_ms:val(positive(v.rr_ms)),sqi:val(v.sqi),rhythm:v.rhythm_label||'等待设备上报','quality-text':!d.online?'离线待采集':v.sqi==null?'尚无信号':v.sqi>=80?'信号清晰':v.sqi>=50?'信号一般':'请检查电极',link:d.online?`链路延迟 ${val(link.delay_ms)} ms`:'等待设备重新连接',fs:val(d.fs),updated:relative(link.last_frame_ms),posture:d.imu?.posture_label||postureNames[d.imu?.posture]||'未知',temp:val(env.temp_c,1),humi:val(env.humi_pct),lux:val(env.lux)};
  for(const [k,vv]of Object.entries(values))$$(`[data-live="${k}"]`).forEach(el=>el.textContent=vv);
  $$('[data-live="online"]').forEach(el=>el.innerHTML=d.online?'<span class="dot"></span>在线':'<span class="dot offline"></span>离线');
  $$('#quality-track i').forEach((el,i)=>el.classList.toggle('filled',i<Math.round((v.sqi||0)/10)));
  const label=$('#wave-live-label');if(label){label.innerHTML=state.paused?`${icon('pause',12)}已暂停`:stale?`<span class="dot offline"></span>${d.online?'等待数据':'离线'}`:'<span class="dot"></span>实时';}
  const overlay=$('#wave-overlay');if(overlay){const text=!d.online?(state.blocks.length?'设备离线 · 保留最近一次波形':'设备离线 · 暂无波形数据'):state.connection==='unauthorized'?'登录已过期，请重新登录':state.connection==='forbidden'?'设备访问权限已变更':!demo()&&state.connection!=='connected'?'实时连接中断，正在重连…':!state.signalAt?'等待首个心电采样包':Date.now()-state.signalAt>6000?'暂未收到新采样 · 显示最近波形':state.paused?'波形已暂停 · 后台仍在接收':'';overlay.textContent=text;overlay.classList.toggle('hidden',!text);const expanded=$('#expanded-status');if(expanded){expanded.textContent=text;expanded.classList.toggle('hidden',!text);}}
  const detail=$('#detail-info');if(detail)detail.textContent=d.online?'体位与环境信息由传感器采集':'设备离线，以上为最近一次上报';
  const notice=$('#stream-notice');if(notice){let text='',type='';if(state.error){text=state.error;type='error';}else if(!d.online)text='设备当前离线。指标保留最后一次上报值，重新连接后自动更新。';else if(d.sos_active){text='设备发出了 SOS 紧急呼叫，请查看事件并及时响应。';type='error';}else if(d.imu?.motion_artifact)text='检测到较强体动，当前心电信号可能受到影响。';else if(d.sdram?.syncing)text=`正在补传离线数据 · ${val(d.sdram.sync_pct)}%`;notice.innerHTML=text?`<div class="alert-banner ${type}"><div class="alert-copy">${icon('info',17)}<span>${esc(text)}</span></div>${d.sos_active?'<a href="#/events">查看事件</a>':''}</div>`:'';}
}
function setDeviceSnapshot(d) {
  if(!d)return;
  const old=state.device;
  if(old&&old.device_id===d.device_id&&old.boot_id!=null&&d.boot_id!=null&&old.boot_id!==d.boot_id){state.blocks=[];state.chart?.reset();if($('#expanded-canvas'))state.modalChart?.reset();state.signalAt=0;}
  const merged={...old,...d,my_role:d.my_role||old?.my_role};state.device=merged;
  state.devices=state.devices.map(x=>x.device_id===d.device_id?{...x,...merged}:x);
}
function onMessage(message, epoch) {
  if(epoch!==state.deviceEpoch)return;
  if(message.type==='snapshot'){
    state.blocks=[];state.chart?.reset();if($('#expanded-canvas'))state.modalChart?.reset();setDeviceSnapshot(message.device);
    for(const b of message.backlog||[])addBlock(b);
    for(const ev of message.active_events||[])mergeEvent(ev);
  }else if(message.type==='ecg'){
    if(message.device_id&&message.device_id!==state.device?.device_id)return;
    addBlock(message);state.signalAt=Date.now();
    if(state.device){state.device.vitals={...state.device.vitals,...(message.rhythm_code!==undefined?{rhythm_label:rhythmLabels[message.rhythm_code]||'未知'}:{}),...Object.fromEntries(['hr','rr_ms','beat_count','sqi','rhythm_code','ecg_flags'].filter(k=>message[k]!==undefined).map(k=>[k,message[k]]))};}
  }else if(message.type==='telemetry'){setDeviceSnapshot(message.device);for(const ev of message.active_events||[])mergeEvent(ev);}
  else if(message.type==='event')mergeEvent(message.event);
  else if(message.type==='config_shadow'){if(state.device)state.device.config_shadow=message.config_shadow;state.config=message.config_shadow;updateConfigSync();}
  else if(message.type==='backfill_progress'){if(state.device)state.device.sdram={...state.device.sdram,...message,syncing:Boolean(message.syncing&&!message.done)};}
  else if(message.type==='cmd_update'){const cmd=message.cmd;if(cmd){state.commands=[cmd,...state.commands.filter(c=>c.cmd_id!==cmd.cmd_id)];updateCommandStatus(cmd);}}
  updateLive();
}
function addBlock(block) { if(!Array.isArray(block.samples)||!block.samples.length)return;state.blocks.push(block);const end=Number(block.t0)+block.samples.length/(block.fs||250);state.blocks=state.blocks.filter(b=>Number(b.t0)+b.samples.length/(b.fs||250)>end-12);state.chart?.push(block);if(state.modalChart&&$('#expanded-canvas'))state.modalChart.push(block);state.signalAt=Date.now(); }
function mergeEvent(event) { if(!event||event.device_id!==state.device?.device_id)return;const old=state.events.find(e=>e.id===event.id);state.events=[event,...state.events.filter(e=>e.id!==event.id)].sort((a,b)=>b.t_start_ms-a.t_start_ms).slice(0,1000);if(state.route==='events'&&state.eventsTab==='records'&&!$('#modal-root').children.length)renderPage(); }
async function selectDevice(id, {render=true}={}) {
  const epoch=++state.deviceEpoch;state.unsubscribe?.();state.unsubscribe=null;state.blocks=[];state.signalAt=0;state.paused=false;state.chart?.reset();
  state.device=state.devices.find(d=>d.device_id===id)||state.devices[0]||null;state.recent=[];state.events=[];state.history=[];state.rules=[];state.commands=[];state.error='';state.eventError='';state.historyError='';state.config=null;state.historyPage=state.eventPage=1;
  if(!state.device){if(render)renderPage();return;}
  const deviceId=state.device.device_id;storage.write(`xinji.selected.${state.client.mode}`,deviceId);state.connection='connecting';
  state.unsubscribe=state.client.subscribe(deviceId,{onMessage:m=>onMessage(m,epoch),onState:(s)=>{if(epoch!==state.deviceEpoch)return;state.connection=s;updateLive();}});
  if(render)renderPage();
  const results=await Promise.allSettled([state.client.getDevice(deviceId),state.client.getVitals(deviceId,{from:Date.now()-3600000,to:Date.now(),limit:3600}),state.client.getEvents(deviceId,{from:Date.now()-86400000,to:Date.now(),limit:1000})]);
  if(epoch!==state.deviceEpoch)return;
  if(results[0].status==='fulfilled')setDeviceSnapshot(results[0].value);else state.error=errorText(results[0].reason);
  if(results[1].status==='fulfilled')state.recent=results[1].value;
  if(results[2].status==='fulfilled')state.events=results[2].value;
  state.loading=false;renderPage();await loadRouteData();
}
async function loadDevices({keep=true}={}) {
  const generation=clientGeneration;state.loading=true;state.error='';
  try{const devices=await state.client.getDevices();if(generation!==clientGeneration)return;state.devices=devices;state.loading=false;const preferred=keep?state.device?.device_id||storage.read(`xinji.selected.${state.client.mode}`):null;await selectDevice(preferred||devices[0]?.device_id);}
  catch(e){if(generation!==clientGeneration)return;state.error=errorText(e);state.loading=false;renderPage();}
}
async function loadRouteData() {
  if(!state.device)return;
  const route=state.route,epoch=++state.routeEpoch,deviceEpoch=state.deviceEpoch,id=state.device.device_id;
  if(!['history','events'].includes(route))return;
  state.pageLoading=true;renderPage();
  try{
    if(route==='history'){state.historyError='';const rows=await state.client.getVitals(id,{...currentRange(),limit:100000});if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch)state.history=rows;}
    else if(state.eventsTab==='rules'){state.eventError='';const rules=await state.client.getRules(id);if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch)state.rules=rules;}
    else{state.eventError='';const events=await state.client.getEvents(id,{from:Date.now()-86400000,to:Date.now(),limit:1000});if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch)state.events=events;}
  }catch(e){if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch){if(route==='history')state.historyError=errorText(e);else state.eventError=errorText(e);}}
  finally{if(epoch===state.routeEpoch&&deviceEpoch===state.deviceEpoch){state.pageLoading=false;if(state.route===route)renderPage();}}
}
function routeTo() {
  const name=location.hash.replace(/^#\/?/,'').split('?')[0];state.route=routes[name]?name:'monitor';
  ++state.routeEpoch;state.pageLoading=false;closeMobileMenu();closeModal();renderPage();loadRouteData();window.scrollTo({top:0});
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
async function withForm(form, callback) { const submit=$('button[type=submit]',form);if(submit?.disabled)return;const label=submit?.innerHTML;if(submit){submit.disabled=true;submit.textContent='处理中…';}const error=$('#modal-error');if(error)error.textContent='';try{await callback(formObject(form));}catch(e){if(form.isConnected&&e.code!=='CANCELLED')modalError(errorText(e));}finally{if(submit?.isConnected){submit.disabled=false;submit.innerHTML=label;}} }
function bindForm(selector, fn) { $(selector)?.addEventListener('submit',e=>{e.preventDefault();withForm(e.currentTarget,fn);}); }
const errorSlot='<div class="form-error" id="modal-error" role="alert"></div>';
function timeInput(ms) { const d=new Date(ms);return new Date(ms-d.getTimezoneOffset()*60000).toISOString().slice(0,16); }
function openCustomRange() {
  const range=currentRange();showModal('选择时间范围',`<p class="modal-description">一次查询最长 24 小时。范围内的数据将按页显示。</p><form id="range-form" class="form"><div class="field"><label for="range-from">开始时间</label><input type="datetime-local" id="range-from" name="from" value="${timeInput(range.from)}" required></div><div class="field"><label for="range-to">结束时间</label><input type="datetime-local" id="range-to" name="to" value="${timeInput(range.to)}" required></div>${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary">查询数据</button></div></form>`, '',()=>bindForm('#range-form',async data=>{const from=new Date(data.from).getTime(),to=new Date(data.to).getTime();if(!Number.isFinite(from)||!Number.isFinite(to)||from>=to)throw new Error('结束时间必须晚于开始时间。');if(to-from>86400000)throw new Error('请将时间范围控制在 24 小时以内。');state.historyRange={from,to};state.historyPage=1;closeModal();await loadRouteData();}));
}
async function exportHistory(button) {
  if(!state.device)return;button.disabled=true;
  try{const blob=await state.client.exportCsv(state.device.device_id,currentRange());const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`${demo()?'demo-':''}ecg-${state.device.device_id}-${new Date().toISOString().slice(0,10)}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);toast('CSV 已导出，可使用 Excel 打开。');}catch(e){toast(errorText(e),true);}finally{if(button.isConnected)button.disabled=false;}
}
function expandWave() {
  showModal('实时心电波形',`<div class="inline"><span class="badge ${demo()?'neutral':''}">${demo()?'模拟信号':'真实设备'}</span><span class="muted" style="font-size:.8125rem">${esc(state.device?.bed_name)} · ${val(state.device?.fs)} Hz</span></div><div class="wave-wrap" style="height:min(48vh,400px)"><canvas id="expanded-canvas" aria-label="展开的原始 ADC 心电波形"></canvas><div id="expanded-status" class="wave-status hidden"></div></div><div class="wave-footer"><span>纵轴为原始 ADC 计数 · 时间窗口 ${prefs.seconds} 秒</span><span>${state.paused?'当前波形已暂停':''}</span></div>`,'xwide',()=>{state.modalChart=new ECGChart($('#expanded-canvas'),{seconds:prefs.seconds});state.modalChart.setAmplitude(prefs.amplitude);state.blocks.forEach(b=>state.modalChart.push(b));state.modalChart.setPaused(state.paused);});
}

async function openEvent(id) {
  const event=state.events.find(e=>e.id===Number(id));if(!event)return;
  const active=event.state==='on'&&!event.t_end_ms;
  showModal('事件详情',`<div class="inline">${badge(severityNames[event.severity]||'提示',event.severity)}${badge(active?'持续中':'已结束',active?'warn':'neutral')}<span class="spacer"></span><small class="muted">${esc(state.device?.bed_name)}</small></div><h3 style="font-size:1.25rem;font-weight:550;margin-top:18px">${esc(event.title||event.label||kindNames[event.kind])}</h3><dl class="modal-meta"><div><dt>发生时间</dt><dd>${fmt(event.t_start_ms,true)}</dd></div><div><dt>触发心率</dt><dd>${val(event.hr_trigger)} bpm</dd></div><div><dt>持续时长</dt><dd>${val(event.duration_s,1)} 秒</dd></div><div><dt>事件来源</dt><dd>${event.source==='rule'?'规则引擎':'设备上报'}</dd></div><div><dt>确认状态</dt><dd>${event.ack_at_ms?'已确认':'待确认'}</dd></div><div><dt>结束时间</dt><dd>${event.t_end_ms?fmt(event.t_end_ms):'尚未结束'}</dd></div></dl><div style="border-top:1px solid var(--line);padding-top:20px"><h3 style="font-size:.9375rem;font-weight:550">事件波形片段</h3><div id="event-replay">${empty('正在载入波形','请稍候…','','pulse',true)}</div></div>${event.ack_at_ms?`<div class="note-box"><strong>${esc(event.ack_by||'操作者')} · ${fmt(event.ack_at_ms,true)} 已确认</strong>${esc(event.ack_note||'未填写备注')}</div>`:`<form class="form mt-20" id="ack-form"><div class="field"><label for="ack-note">确认备注 <span class="muted" style="font-weight:400">（选填）</span></label><textarea id="ack-note" name="note" maxlength="512" placeholder="记录处理情况，方便之后回看" ${manage()?'':'disabled'}></textarea></div>${errorSlot}<div class="form-actions"><span class="muted" style="font-size:.75rem;margin-right:auto">${manage()?'确认不会改变事件的发生状态。':'当前设备仅有查看权限。'}</span><button type="submit" class="btn primary" ${manage()?'':'disabled'}>${icon('check',15)}确认事件</button></div></form>`}`,'wide',()=>{
    bindForm('#ack-form',async data=>{const formElement=$('#ack-form');const result=await state.client.ackEvent(event.id,{note:data.note.trim()});if(!formElement?.isConnected)return;mergeEvent(result.event);closeModal();renderPage();toast(result.cmd?.status==='pending'?'事件已确认，SOS 安抚指令等待设备应答。':'事件已确认。');});
  });
  const target=$('#event-replay');
  try{const replay=await state.client.getReplay(event.id);if(!target.isConnected)return;
    if(!replay.samples?.length){target.innerHTML=empty('暂无可回放片段',event.has_wave?'波形尚未就绪，可稍后重新打开。':'该事件未保存心电波形片段。','','pulse',true);return;}
    target.innerHTML=`<div class="wave-wrap"><canvas id="replay-canvas" role="img" aria-label="事件波形片段，ADC 原始采样值"></canvas></div><div class="wave-footer"><span>${val(replay.fs)} Hz · ${val(replay.samples.length/replay.fs,1)} 秒片段</span><span>原始 ADC · 相对时间轴</span></div>`;
    state.modalChart=new ECGChart($('#replay-canvas'),{live:false});state.modalChart.setReplay(replay);
  }catch(e){if(target.isConnected)target.innerHTML=empty('波形载入失败',errorText(e),'','alert',true);}
}
async function openRulePresets() {
  showModal('选择报警规则预设',`<p class="modal-description">先选择一个预设，再调整触发条件。规则仅对当前设备生效。</p><div id="preset-list">${empty('正在加载预设','请稍候…','','settings',true)}</div>`,'wide');
  const target=$('#preset-list');try{const result=await state.client.getPresets();if(!target.isConnected)return;state.presets=result.presets||[];target.innerHTML=`<div class="preset-grid">${state.presets.map((p,i)=>`<div class="preset-option"><div><h3>${esc(p.name)}</h3><p>${esc(p.description||conditionText(p))}</p></div><button class="btn small" data-action="use-preset" data-index="${i}">使用预设</button></div>`).join('')}</div>`;}catch(e){if(target.isConnected)target.innerHTML=empty('预设加载失败',errorText(e),'','alert',true);}
}
const numericMetrics=['hr','rr_ms','sqi','motion_score','tilt_deg','temp_c','humi_pct','press_hpa','lux','offline_s'];
function conditionRow(c={metric:'hr',op:'>',value:120}) {
  return `<div class="condition-row" style="display:grid;grid-template-columns:minmax(110px,1fr) 85px minmax(80px,1.15fr) 28px;gap:9px;align-items:center"><select class="condition-metric" aria-label="条件指标" ${manage()?'':'disabled'}>${Object.entries(metricNames).map(([k,v])=>`<option value="${k}" ${k===c.metric?'selected':''}>${v}</option>`).join('')}</select><select class="condition-op" aria-label="比较方式" ${manage()?'':'disabled'}>${['>','>=','<','<=','==','!=','in'].map(v=>`<option value="${v}" ${v===c.op?'selected':''}>${esc(v==='in'?'包含':v)}</option>`).join('')}</select><input class="condition-value" aria-label="触发值" required value="${esc(Array.isArray(c.value)?c.value.join(', '):c.value)}" ${manage()?'':'disabled'}><button type="button" class="icon-button" data-action="remove-condition" aria-label="移除条件" ${manage()?'':'disabled'}>${icon('close',15)}</button></div>`;
}
function openRuleEditor(rule) {
  state.ruleDraft=structuredClone(rule);const editable=manage();
  showModal(rule.id?'编辑报警规则':'添加报警规则',`<form class="form" id="rule-form"><div class="field"><label for="rule-name">规则名称</label><input id="rule-name" name="name" maxlength="128" required value="${esc(rule.name||'')}"></div><div class="form-grid"><div class="field"><label for="rule-severity">事件等级</label><select id="rule-severity" name="severity">${Object.entries(severityNames).map(([k,v])=>`<option value="${k}" ${rule.severity===k?'selected':''}>${v}</option>`).join('')}</select></div><div class="field"><label for="rule-logic">满足方式</label><select id="rule-logic" name="logic"><option value="AND" ${rule.logic!=='OR'?'selected':''}>满足全部条件</option><option value="OR" ${rule.logic==='OR'?'selected':''}>满足任一条件</option></select></div></div><div class="field"><label>触发条件</label><div class="stack" id="condition-list">${(rule.conditions?.length?rule.conditions:[{metric:'hr',op:'>',value:120}]).map(conditionRow).join('')}</div><div><button type="button" class="text-btn" data-action="add-condition" ${editable?'':'disabled'}>${icon('plus',14)}添加条件</button></div><small>多选值用英文逗号分隔；体位、事件等字段使用后端枚举值。</small></div><div class="form-grid"><div class="field"><label for="rule-duration">连续满足 <span class="muted">（秒）</span></label><input type="number" id="rule-duration" name="duration_s" min="0" max="86400" value="${val(rule.duration_s||0)}" required></div><div class="field"><label for="rule-cooldown">再次提醒间隔 <span class="muted">（秒）</span></label><input type="number" id="rule-cooldown" name="cooldown_s" min="0" max="604800" value="${val(rule.cooldown_s??60)}" required></div></div><label class="switch"><input type="checkbox" name="enabled" ${rule.enabled!==false?'checked':''}><span class="switch-track"></span>启用这条规则</label><label class="inline" style="font-size:.8125rem;color:var(--body)"><input type="checkbox" name="ignore_motion_artifact" ${rule.ignore_motion_artifact?'checked':''}>忽略体动干扰期间的信号</label>${errorSlot}<div class="form-actions">${rule.id&&editable?`<button type="button" class="btn danger" data-action="delete-rule" data-id="${rule.id}" style="margin-right:auto">删除规则</button>`:''}<button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary" ${editable?'':'disabled'}>保存规则</button></div></form>`,'wide',()=>{
    if(!editable)$$('input,select',$('#rule-form')).forEach(el=>el.disabled=true);
    bindForm('#rule-form',async data=>{
      const formElement=$('#rule-form');const conditions=$$('.condition-row').map(row=>{const metric=$('.condition-metric',row).value,op=$('.condition-op',row).value,raw=$('.condition-value',row).value.trim();if(!raw)throw new Error('请填写每个条件的触发值。');let value=raw;
        if(numericMetrics.includes(metric)){if(op==='in')throw new Error('数值指标请使用大小比较，不支持“包含”。');value=Number(raw);if(!Number.isFinite(value))throw new Error(`${metricNames[metric]} 需要数值。`);}else{if(!['==','!=','in'].includes(op))throw new Error('体位、事件、心律等枚举指标请使用 ==、!= 或包含。');if(op==='in')value=raw.split(',').map(v=>v.trim()).filter(Boolean);if(Array.isArray(value)&&!value.length)throw new Error('请填写至少一个触发值。');const allowed={posture:['supine','sitting','standing','walking','fallen'],light_state:['day','dim','night'],env_level:['comfort','warn','danger'],event_kind:Object.keys(kindNames).filter(k=>k!=='rule')};if(allowed[metric]&&(Array.isArray(value)?value:[value]).some(v=>!allowed[metric].includes(v)))throw new Error(`${metricNames[metric]} 的可用值：${allowed[metric].join(', ')}`);if(metric==='rhythm_code'){value=Array.isArray(value)?value.map(Number):Number(value);const values=Array.isArray(value)?value:[value];if(values.some(n=>!Number.isInteger(n)||n<1||n>5))throw new Error('心律编码须为 1 至 5。');}}
        return {metric,op,value};});if(!conditions.length)throw new Error('请至少保留一个触发条件。');
      const body={...state.ruleDraft,name:data.name.trim(),severity:data.severity,logic:data.logic,conditions,duration_s:Number(data.duration_s),cooldown_s:Number(data.cooldown_s),enabled:data.enabled==='on',ignore_motion_artifact:data.ignore_motion_artifact==='on'};
      await state.client.saveRule(state.device.device_id,body);if(!formElement?.isConnected)return;closeModal();toast('报警规则已保存。');await loadRouteData();
    });
  });
}
async function toggleRule(id, checkbox) {const rule=state.rules.find(r=>r.id===Number(id));if(!rule)return;const next=checkbox.checked;checkbox.disabled=true;try{const result=await state.client.saveRule(state.device.device_id,{...rule,enabled:next});state.rules=state.rules.map(r=>r.id===rule.id?result:r);toast(next?'规则已启用。':'规则已暂停。');}catch(e){checkbox.checked=!next;toast(errorText(e),true);}finally{checkbox.disabled=!manage();}}
function confirmAction(title, description, label, handler) {showModal(title,`<p class="modal-description">${esc(description)}</p><form class="form" id="confirm-form">${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn danger">${esc(label)}</button></div></form>`,'',()=>bindForm('#confirm-form',handler));}
function openAddDevice(bind=false) {
  if(!state.authenticated)return openConnect();
  showModal(bind?'绑定已有设备':'添加设备',`<p class="modal-description">${bind?'使用设备的 ID 与接入密钥，将尚未认领的设备绑定到你的账户。':'为新设备建立记录。添加完成后，可获取单片机连接所需的接入凭证。'}</p><form id="device-create-form" class="form"><div class="field"><label for="new-bed-name">设备名称</label><input id="new-bed-name" name="bed_name" maxlength="64" placeholder="例如：1 号监测设备" required></div><div class="field"><label for="new-device-id">设备 ID <span class="muted">${bind?'':'（选填）'}</span></label><input id="new-device-id" name="device_id" maxlength="64" placeholder="${bind?'请输入已有设备 ID':'留空自动生成，例如 ecg-01'}" ${bind?'required':''} ><small>支持字母、数字、点、下划线及连字符，需与单片机配置一致。</small></div>${bind?'<div class="field"><label for="device-token">接入密钥</label><input type="password" id="device-token" name="device_token" required autocomplete="off" placeholder="设备配置中的接入密钥"></div>':'<div class="field"><label for="patient-note">设备备注 <span class="muted">（选填）</span></label><input id="patient-note" name="patient_note" maxlength="255" placeholder="例如：课设演示设备"></div>'}${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary">${bind?'绑定设备':'添加设备'}</button></div></form>`,'',()=>bindForm('#device-create-form',async data=>{const formElement=$('#device-create-form');const body={...data,bed_name:data.bed_name.trim()};if(!body.device_id?.trim())delete body.device_id;else body.device_id=body.device_id.trim();if(body.device_id&&!/^[A-Za-z0-9_.-]{1,64}$/.test(body.device_id))throw new Error('设备 ID 只支持字母、数字、点、下划线和连字符。');const result=bind?await state.client.bindDevice(body):await state.client.createDevice(body);if(!formElement?.isConnected)return;closeModal();await loadDevices();if(result.device_token)openCredentials(result.device.device_id,result.device_token);else toast('设备已绑定。');}));
}
async function openCredentials(id, givenToken) {
  showModal('设备接入凭证',`<p class="modal-description">将下方信息写入单片机配置，设备通过 TCP 网关连接。请妥善保存接入密钥。</p><div id="credentials-body">${empty('正在读取','请稍候…','','key',true)}</div>`);
  const target=$('#credentials-body');try{const creds=givenToken?{device_id:id,device_token:givenToken,tcp_port:9000}:await state.client.getCredentials(id);if(!target.isConnected)return;target.innerHTML=`<div class="form"><div class="field"><label>设备 ID</label><div class="credentials">${esc(creds.device_id)}</div></div><div class="field"><label>接入密钥</label><div class="credentials">${esc(creds.device_token)}</div></div><div class="form-info">TCP 网关端口：${val(creds.tcp_port||9000)}<br>服务器地址请使用实际部署后端的主机地址。${demo()?'<br>以上为演示凭证，不能用于真实设备连接。':''}</div><div class="form-actions"><button class="btn primary" data-action="close-modal">已记录</button></div></div>`;}catch(e){if(target.isConnected)target.innerHTML=empty('读取失败',errorText(e),'','alert',true);}
}
function configFields(config) {
  return `<div class="form-grid"><div class="field"><label for="thr-low">心率下限 <span class="muted">bpm</span></label><input type="number" name="thr_low" id="thr-low" min="20" max="220" value="${val(config.thr_low)}" required></div><div class="field"><label for="thr-high">心率上限 <span class="muted">bpm</span></label><input type="number" name="thr_high" id="thr-high" min="30" max="250" value="${val(config.thr_high)}" required></div><div class="field"><label for="cfg-fs">采样率 <span class="muted">Hz</span></label><input type="number" name="fs" id="cfg-fs" min="100" max="1000" value="${val(config.fs)}" required></div><div class="field"><label for="fall-sens">跌倒检测灵敏度</label><select name="fall_sens" id="fall-sens">${[['low','低'],['medium','中'],['high','高']].map(([k,v])=>`<option value="${k}" ${k===config.fall_sens?'selected':''}>${v}</option>`).join('')}</select></div></div><label class="switch"><input type="checkbox" name="notch_50hz" ${config.notch_50hz?'checked':''}><span class="switch-track"></span>50 Hz 工频陷波</label><details><summary style="cursor:pointer;font-size:.875rem;color:var(--body)">环境阈值</summary><div class="form-grid mt-20"><div class="field"><label for="temp-low">温度下限 °C</label><input type="number" step=".1" min="-20" max="60" name="temp_low" id="temp-low" value="${val(config.temp_low,1)}" required></div><div class="field"><label for="temp-high">温度上限 °C</label><input type="number" step=".1" min="-20" max="60" name="temp_high" id="temp-high" value="${val(config.temp_high,1)}" required></div><div class="field"><label for="humi-high">湿度上限 %</label><input type="number" step=".1" min="0" max="100" name="humi_high" id="humi-high" value="${val(config.humi_high,1)}" required></div></div></details>`;
}
async function openDeviceManager(id, tab='basic') {
  const device=state.devices.find(d=>d.device_id===id);if(!device)return;state.managedId=id;state.managedTab=tab;
  const editable=manage(device),isOwner=owner(device);
  const tabs=`<div class="tabs">${[['basic','基本信息'],['config','采集配置'],['commands','远程控制']].map(([k,v])=>`<button class="tab ${tab===k?'active':''}" data-action="device-manager-tab" data-id="${esc(id)}" data-tab="${k}">${v}</button>`).join('')}</div>`;
  let body='';
  if(tab==='basic')body=`<form id="device-edit-form" class="form"><div class="inline">${badge(device.online?'在线':'离线',device.online?'':'neutral')}${badge(roleNames[device.my_role]||'查看','neutral')}<span class="muted" style="font-size:.8125rem">${esc(id)}</span></div><div class="field"><label for="edit-bed">设备名称</label><input id="edit-bed" name="bed_name" maxlength="64" value="${esc(device.bed_name)}" required ${editable?'':'disabled'}></div><div class="field"><label for="edit-note">设备备注</label><textarea id="edit-note" name="patient_note" maxlength="255" ${editable?'':'disabled'}>${esc(device.patient_note)}</textarea></div><div class="form-info">固件版本：${esc(device.fw||'尚未上报')}<br>设备拥有者：${esc(device.owner_username||'—')}</div>${errorSlot}<div class="form-actions">${isOwner?`<button type="button" class="btn quiet" data-action="credentials" data-id="${esc(id)}" style="margin-right:auto">${icon('key',15)}接入凭证</button>`:''}<button type="submit" class="btn primary" ${editable?'':'disabled'}>保存信息</button></div></form>${isOwner?`<div class="setting-row mt-20"><div><h3>删除设备</h3><p>断开连接并移除设备归属、成员与分享链接。</p></div><button class="btn small danger" data-action="delete-device" data-id="${esc(id)}">删除设备</button></div>`:''}`;
  else body=`<div id="device-manager-body">${empty('正在读取设备信息','请稍候…','','settings',true)}</div>`;
  showModal(device.bed_name||id,tabs+body,'wide',()=>{
    if(tab==='basic')bindForm('#device-edit-form',async data=>{const formElement=$('#device-edit-form');await state.client.updateDevice(id,{bed_name:data.bed_name.trim(),patient_note:data.patient_note.trim()});if(!formElement?.isConnected)return;closeModal();await loadDevices();toast('设备信息已保存。');});
  });
  if(tab==='basic')return;
  const target=$('#device-manager-body');
  if(id!==state.device?.device_id){state.modalCleanup=state.client.subscribe(id,{onMessage:message=>{if(!target.isConnected)return;if(message.type==='cmd_update'&&message.cmd)updateCommandStatus(message.cmd);if(message.type==='config_shadow'){state.managedConfig=message.config_shadow;updateConfigSync();}}});}
  try{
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
    }else{
      const commands=await state.client.getCommands(id,{limit:20});if(!target.isConnected)return;state.managedCommands=commands;
      target.innerHTML=`<p class="modal-description">向设备发送提示或控制指令，下方会显示设备应答状态。</p>${!device.online?'<div class="form-info mb-20">设备当前离线。重新连接后才能发送远程指令。</div>':''}<div class="inline"><button class="btn" data-action="send-command" data-op="beep" data-id="${esc(id)}" ${editable&&device.online?'':'disabled'}>${icon('volume',16)}提示音</button><button class="btn" data-action="send-command" data-op="mute" data-id="${esc(id)}" ${editable&&device.online?'':'disabled'}>${icon('bell',16)}静音 60 秒</button>${device.sos_active?`<button class="btn" data-action="send-command" data-op="sos_ack" data-id="${esc(id)}" ${editable&&device.online?'':'disabled'}>响应 SOS</button>`:''}</div><details class="mt-20"><summary style="cursor:pointer;font-size:.875rem;color:var(--body)">DAC 输出</summary><div class="inline mt-20"><button class="btn small" data-action="send-command" data-op="set_dac" data-enabled="true" data-id="${esc(id)}" ${editable&&device.online?'':'disabled'}>开启输出</button><button class="btn small" data-action="send-command" data-op="set_dac" data-enabled="false" data-id="${esc(id)}" ${editable&&device.online?'':'disabled'}>关闭输出</button></div></details><hr class="divider"><div class="inline mb-20"><h3 style="font-size:.9375rem;font-weight:550">最近指令</h3><span class="spacer"></span><button class="text-btn" data-action="device-manager-tab" data-id="${esc(id)}" data-tab="commands">刷新</button></div><div id="commands-list">${commandsHtml(commands)}</div>`;
    }
  }catch(e){if(target.isConnected)target.innerHTML=empty('读取失败',errorText(e),'','alert',true);}
}
function syncBadge(value) {return badge(({synced:'已同步',pending:'等待设备确认',offline:'离线待同步'})[value]||'等待同步',value==='synced'?'':'warn');}
function updateConfigSync() {if($('#config-sync')){const shadow=state.managedId===state.device?.device_id?state.device.config_shadow:state.managedConfig;$('#config-sync').innerHTML=syncBadge(shadow?.sync_state);}}
const commandNames={beep:'提示音',mute:'静音',sos_ack:'SOS 响应',set_dac:'DAC 输出',set_cfg:'配置同步'};
const commandStates={pending:'等待应答',acked:'设备已确认',timeout:'应答超时',offline:'设备离线',failed:'下发失败'};
function commandsHtml(commands) {return commands?.length?`<div class="table-scroll"><table style="min-width:420px"><thead><tr><th>指令</th><th>发送时间</th><th>状态</th></tr></thead><tbody>${commands.slice(0,20).map(c=>`<tr><td>${esc(commandNames[c.op]||c.op)}</td><td>${fmt(c.sent_at_ms)}</td><td>${badge(commandStates[c.status]||c.status,c.status==='acked'?'':['pending'].includes(c.status)?'warn':'neutral')}</td></tr>`).join('')}</tbody></table></div>`:empty('还没有指令记录','发送后可在这里查看设备的应答状态。','','file',true);}
function updateCommandStatus(cmd) {if(state.managedId===cmd.device_id&&$('#commands-list')){state.managedCommands=[cmd,...(state.managedCommands||[]).filter(c=>c.cmd_id!==cmd.cmd_id)];$('#commands-list').innerHTML=commandsHtml(state.managedCommands);}}
async function sendCommand(button) {
  const {id,op,enabled}=button.dataset;const params=op==='beep'?{pattern:'short'}:op==='mute'?{duration_s:60}:op==='set_dac'?{enabled:enabled==='true'}:{};button.disabled=true;
  try{const cmd=await state.client.command(id,op,params);updateCommandStatus(cmd);toast(cmd.status==='pending'?'指令已提交，等待设备应答。':commandStates[cmd.status]||'指令已提交。',['failed','offline','timeout'].includes(cmd.status));
    if(state.device?.device_id!==id){setTimeout(async()=>{if(!$('#commands-list')||state.managedId!==id)return;try{state.managedCommands=await state.client.getCommands(id,{limit:20});$('#commands-list').innerHTML=commandsHtml(state.managedCommands);}catch{}},2000);}
  }catch(e){toast(errorText(e),true);}finally{if(button.isConnected)button.disabled=false;}
}
function openConnect(tab='login',saved=null) {
  const data=saved||{baseUrl:state.client?.baseUrl||storage.read('xinji.backend')||'',username:''};
  showModal(tab==='register'?'注册 ECG 账户':'连接你的 ECG 服务',`<p class="modal-description">填写后端服务地址并登录。连接成功后，将显示你账户下的真实设备。</p><div class="tabs"><button class="tab ${tab==='login'?'active':''}" data-action="auth-tab" data-tab="login">登录账户</button><button class="tab ${tab==='register'?'active':''}" data-action="auth-tab" data-tab="register">注册账户</button></div><form id="connect-form" class="form"><div class="field"><label for="backend-url">后端地址</label><input type="url" id="backend-url" name="baseUrl" placeholder="https://ecg.example.com" value="${esc(data.baseUrl)}"><small>填写根地址，不含 /api；同源部署可留空。</small><div class="inline"><button type="button" class="text-btn" data-action="test-connection">${icon('link',14)}测试连接</button><small id="connection-test-result" role="status"></small></div></div><div class="field"><label for="login-username">用户名</label><input id="login-username" name="username" required pattern="[A-Za-z0-9_]{3,32}" minlength="3" maxlength="32" autocomplete="username" value="${esc(data.username)}" placeholder="3–32 位字母、数字或下划线"></div>${tab==='register'?'<div class="field"><label for="display-name">显示名称 <span class="muted">（选填）</span></label><input name="display_name" id="display-name" maxlength="64" autocomplete="nickname" placeholder="例如：课设演示员"></div>':''}<div class="field"><label for="login-password">密码</label><input type="password" id="login-password" name="password" required minlength="6" autocomplete="${tab==='register'?'new-password':'current-password'}" placeholder="至少 6 位"></div>${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary">${tab==='register'?'注册并连接':'登录并连接'}</button></div></form>`,'',()=>bindForm('#connect-form',async form=>{
    const formEl=$('#connect-form');const client=new ApiClient({baseUrl:form.baseUrl});client.onUnauthorized=()=>{if(state.client===client)handleUnauthorized();};
    if(location.protocol==='https:'&&client.baseUrl.startsWith('http:'))throw new Error('当前页面使用 HTTPS。请提供 HTTPS 后端地址，或在本地同源 HTTP 部署后连接。');
    if(tab==='register'){const config=await client.authConfig();if(!config.allow_register)throw new Error('此服务未开放注册，请联系管理员获取账户。');}
    const result=tab==='register'?await client.register({username:form.username,password:form.password,display_name:form.display_name||form.username}):await client.login({username:form.username,password:form.password});
    if(!formEl.isConnected){client.close();return;}
    storage.write('xinji.backend',client.baseUrl);storage.write('xinji.session',{baseUrl:client.baseUrl,token:result.token,user:result.user},true);
    closeModal();await switchClient(client,result.user);toast('已连接后端，当前显示真实设备数据。');
  }));
}
async function testConnection(button) {
  const result=$('#connection-test-result');button.disabled=true;if(result)result.textContent='正在连接…';
  try{const client=new ApiClient({baseUrl:$('#backend-url').value});if(location.protocol==='https:'&&client.baseUrl.startsWith('http:'))throw new Error('HTTPS 页面需连接 HTTPS 后端。');const status=await client.health();if(!status.ok)throw new Error('服务未就绪。');if(result?.isConnected){result.textContent='连接正常';result.style.color='var(--green)';}}catch(e){if(result?.isConnected){result.textContent=errorText(e);result.style.color='var(--red)';}}finally{if(button.isConnected)button.disabled=false;}
}
async function switchClient(client,user) {
  ++clientGeneration;++state.deviceEpoch;++state.routeEpoch;state.unsubscribe?.();state.client?.close();state.chart?.destroy();state.chart=null;
  state.client=client;state.user=user||client.user;state.devices=[];state.device=null;state.events=[];state.history=[];state.recent=[];state.blocks=[];state.loading=true;state.authenticated=true;state.error='';state.eventError='';state.historyError='';state.paused=false;state.signalAt=0;state.pageLoading=false;state.authOpening=false;
  state.route='monitor';history.replaceState(null,'','#/monitor');renderShell();renderPage();await loadDevices({keep:false});
}
function handleUnauthorized() {
  if(!state.authenticated||demo())return;
  closeModal();++clientGeneration;++state.routeEpoch;++state.deviceEpoch;state.authenticated=false;state.user=null;storage.remove('xinji.session',true);state.client.token='';state.unsubscribe?.();state.client?.close();++state.deviceEpoch;
  state.devices=[];state.device=null;state.blocks=[];state.events=[];state.recent=[];state.history=[];state.error='';state.loading=false;renderShell();renderPage();toast('登录已过期，请重新连接。',true);
}
function logout() {
  ++clientGeneration;++state.routeEpoch;closeModal();storage.remove('xinji.session',true);state.client.logout();++state.deviceEpoch;state.unsubscribe?.();state.devices=[];state.device=null;state.events=[];state.history=[];state.recent=[];state.blocks=[];state.authenticated=false;state.user=null;state.loading=false;state.error='';renderShell();renderPage();toast('已退出登录。');
}
function changePassword() {
  showModal('修改登录密码',`<form class="form" id="password-form"><div class="field"><label for="old-password">当前密码</label><input type="password" id="old-password" name="old_password" autocomplete="current-password" required></div><div class="field"><label for="new-password">新密码</label><input type="password" id="new-password" name="new_password" autocomplete="new-password" minlength="6" required></div><div class="field"><label for="repeat-password">确认新密码</label><input type="password" id="repeat-password" name="repeat_password" autocomplete="new-password" minlength="6" required></div>${errorSlot}<div class="form-actions"><button type="button" class="btn" data-action="close-modal">取消</button><button type="submit" class="btn primary">保存密码</button></div></form>`,'',()=>bindForm('#password-form',async data=>{const formElement=$('#password-form');if(data.new_password!==data.repeat_password)throw new Error('两次输入的新密码不一致。');await state.client.changePassword({old_password:data.old_password,new_password:data.new_password});if(!formElement?.isConnected)return;closeModal();toast('登录密码已更新。');}));
}

async function handleAction(event) {
  const target=event.target.closest('[data-action]');if(!target||target.disabled)return;
  const {action}=target.dataset;
  const changeOnly=['device-select','severity','page-size','toggle-rule','preference-seconds','preference-amplitude'];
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
    else if(action==='pause'){state.paused=!state.paused;state.chart?.setPaused(state.paused);target.innerHTML=`${icon(state.paused?'play':'pause',14)}${state.paused?'继续':'暂停'}`;updateLive();}
    else if(action==='expand-wave')expandWave();
    else if(action==='history-range'){state.historyRange=null;state.historyHours=Number(target.dataset.hours);state.historyPage=1;await loadRouteData();}
    else if(action==='custom-range')openCustomRange();
    else if(action==='export')await exportHistory(target);
    else if(action==='page'){if(target.dataset.kind==='history')state.historyPage=Number(target.dataset.page);else state.eventPage=Number(target.dataset.page);renderPage();}
    else if(action==='page-size'){prefs.pageSize=Number(target.value);savePrefs();state.historyPage=state.eventPage=1;renderPage();}
    else if(action==='events-tab'){state.eventsTab=target.dataset.tab;state.eventPage=1;await loadRouteData();}
    else if(action==='event-filter'){state.eventFilter=target.dataset.filter;state.eventPage=1;renderPage();}
    else if(action==='severity'){state.severity=target.value;state.eventPage=1;renderPage();}
    else if(action==='event-detail')await openEvent(target.dataset.id);
    else if(action==='rule-presets')await openRulePresets();
    else if(action==='use-preset')openRuleEditor(state.presets[Number(target.dataset.index)]);
    else if(action==='edit-rule'){const r=state.rules.find(r=>r.id===Number(target.dataset.id));if(r)openRuleEditor(r);}
    else if(action==='toggle-rule')await toggleRule(target.dataset.id,target);
    else if(action==='add-condition')$('#condition-list')?.insertAdjacentHTML('beforeend',conditionRow());
    else if(action==='remove-condition'){if($$('.condition-row').length<=1){toast('请至少保留一个触发条件。',true);return;}target.closest('.condition-row')?.remove();}
    else if(action==='delete-rule'){const id=Number(target.dataset.id);confirmAction('删除报警规则','删除后，这条规则将不再触发新的事件。','删除规则',async()=>{const formElement=$('#confirm-form');await state.client.deleteRule(state.device.device_id,id);if(!formElement?.isConnected)return;closeModal();await loadRouteData();toast('规则已删除。');});}
    else if(action==='device-filter'){state.deviceFilter=target.dataset.filter;renderPage();}
    else if(action==='add-device')openAddDevice();
    else if(action==='bind-device')openAddDevice(true);
    else if(action==='view-device'){await selectDevice(target.dataset.id);location.hash='#/monitor';}
    else if(action==='manage-device')await openDeviceManager(target.dataset.id);
    else if(action==='device-manager-tab')await openDeviceManager(target.dataset.id,target.dataset.tab);
    else if(action==='credentials')await openCredentials(target.dataset.id);
    else if(action==='delete-device'){const id=target.dataset.id;confirmAction('删除设备',`删除 ${id} 后，将断开设备连接并移除设备归属、成员及分享链接。确定继续？`,'删除设备',async()=>{const formElement=$('#confirm-form');await state.client.deleteDevice(id);if(!formElement?.isConnected)return;closeModal();await loadDevices();toast('设备已删除。');});}
    else if(action==='send-command')await sendCommand(target);
    else if(action==='settings-tab'){state.settingsTab=target.dataset.tab;renderPage();}
    else if(action==='account'){state.settingsTab='account';if(state.route==='settings')renderPage();else location.hash='#/settings';}
    else if(action==='preference-seconds'){prefs.seconds=Number(target.value);savePrefs();toast('波形窗口偏好已保存。');}
    else if(action==='preference-amplitude'){prefs.amplitude=Number(target.value);savePrefs();toast('波形缩放偏好已保存。');}
    else if(action==='auth-tab'){if(target.dataset.tab===($('#connect-form [name="display_name"]')?'register':'login'))return;openConnect(target.dataset.tab,{baseUrl:$('#backend-url')?.value||'',username:$('#login-username')?.value||''});}
    else if(action==='test-connection')await testConnection(target);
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
window.addEventListener('beforeunload',()=>{state.client?.close();state.chart?.destroy();state.modalChart?.destroy();clearInterval(refreshTimer);});
let refreshCount=0, refreshing=false;
async function refreshBackground() {
  updateLive();refreshCount++;
  if(refreshCount%15||refreshing||state.loading||!state.authenticated||!state.client)return;
  refreshing=true;const generation=clientGeneration,epoch=state.deviceEpoch;
  try{const devices=await state.client.getDevices();if(generation!==clientGeneration)return;state.devices=devices;const d=devices.find(d=>d.device_id===state.device?.device_id);if(d)setDeviceSnapshot(d);else if(state.device){await selectDevice(devices[0]?.device_id);return;}if(state.route==='devices'&&!$('.modal')&&document.activeElement?.id!=='device-search')renderPage();
    if(refreshCount%60===0&&state.device){const rows=await state.client.getVitals(state.device.device_id,{from:Date.now()-3600000,to:Date.now(),limit:3600});if(generation!==clientGeneration||epoch!==state.deviceEpoch)return;state.recent=rows;const trend=$('#monitor-trend');if(trend&&rows.length){trendObserver?.disconnect();mountTrends();}}
  }catch{}finally{refreshing=false;}
}
async function init() {
  const route=location.hash.replace(/^#\/?/,'').split('?')[0];state.route=routes[route]?route:'monitor';
  const session=storage.read('xinji.session',true);
  if(session?.token){const client=new ApiClient({baseUrl:session.baseUrl,token:session.token});client.onUnauthorized=()=>{if(state.client===client)handleUnauthorized();};state.client=client;state.user=session.user;}
  else state.client=new DemoClient();
  state.user=state.user||state.client.user;renderShell();renderPage();
  const initialClient=state.client;refreshTimer=setInterval(refreshBackground,1000);
  if(session?.token){try{const me=await initialClient.me();if(initialClient!==state.client)return;state.user=me.user;}catch(e){if(initialClient!==state.client||e.code==='CANCELLED')return;if(state.authenticated){state.error=errorText(e);state.loading=false;renderPage();}return;}}
  if(initialClient===state.client)await loadDevices();
}
init().catch(e=>{state.loading=false;state.error=errorText(e);renderPage();toast(errorText(e),true);});
