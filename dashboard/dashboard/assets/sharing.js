/** Family sharing members and temporary read-only share links. */
import { icon } from './icons.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const errorText = error => error?.message || '操作未完成，请稍后重试。';
const roleLabels = { owner: '拥有者', manager: '协作管理', viewer: '只读查看' };
const roleBadges = { owner: '', manager: 'info', viewer: 'neutral' };
const ttlChoices = [
  ['1', '1 小时'],
  ['24', '24 小时'],
  ['168', '7 天'],
  ['720', '30 天'],
  ['', '永久有效'],
];
const dateTime = (time) => {
  const value = Number(time);
  if (!Number.isFinite(value) || value <= 0) return '—';
  return new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
};

/** Public visitor URL for one temporary share token. */
export function buildShareUrl(token, loc = globalThis.location) {
  const path = `#/share/${encodeURIComponent(token)}`;
  if (!loc || !loc.origin) return path;
  return `${loc.origin}${loc.pathname || ''}${path}`;
}

/** Visual status shared by the management list and the public visitor shell. */
export function shareStatusInfo(share, now = Date.now()) {
  if (share?.revoked) return { key: 'revoked', label: '已吊销', badgeType: 'neutral' };
  if (share?.expires_at_ms != null && Number(share.expires_at_ms) <= now) return { key: 'expired', label: '已过期', badgeType: 'warn' };
  return { key: 'active', label: '有效', badgeType: '' };
}

/** Clipboard with a manual fallback for older browsers or insecure origins. */
export async function copyText(text) {
  const value = String(text ?? '');
  const clipboard = globalThis.navigator?.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(value);
      return true;
    } catch { /* Fall through to the textarea fallback. */ }
  }
  const document = globalThis.document;
  if (!document?.body || typeof document.createElement !== 'function') return false;
  const area = document.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  let copied = false;
  try {
    area.select?.();
    copied = Boolean(document.execCommand?.('copy'));
  } catch { copied = false; }
  area.remove?.();
  return copied;
}

function createdBox(share, now) {
  if (!share) return '';
  const status = shareStatusInfo(share, now);
  if (status.key !== 'active') return '';
  const url = buildShareUrl(share.token);
  return `<div class="share-created-box">
    <div class="share-created-copy"><strong>只读链接已生成</strong><code class="share-url-preview">${esc(url)}</code></div>
    <div class="sharing-row-actions"><button type="button" class="btn small" data-share-action="share-copy" data-token="${esc(share.token)}">${icon('copy', 15)}复制链接</button><a class="btn small" href="${esc(url)}" target="_blank" rel="noopener">${icon('external', 15)}打开预览</a></div>
  </div>`;
}

function memberRow(member, isOwner) {
  const role = roleLabels[member.role] ? member.role : 'viewer';
  const ownerRow = role === 'owner';
  const controls = isOwner && !ownerRow ? `<div class="sharing-row-actions"><select class="sharing-role-select" data-share-action="member-role" data-user-id="${esc(member.user_id)}" data-previous="${esc(role)}" aria-label="调整 ${esc(member.display_name || member.username)} 的权限"><option value="viewer"${role === 'viewer' ? ' selected' : ''}>只读查看</option><option value="manager"${role === 'manager' ? ' selected' : ''}>协作管理</option></select><button type="button" class="btn small danger" data-share-action="member-remove" data-user-id="${esc(member.user_id)}" data-username="${esc(member.username)}">移除</button></div>` : '';
  return `<div class="sharing-row">
    <div class="sharing-row-main"><span class="sharing-avatar">${icon(ownerRow ? 'shield' : 'user', 16)}</span><div><strong>${esc(member.display_name || member.username || '成员')}</strong><span class="sharing-username">@${esc(member.username || '')}</span></div></div>
    <div class="sharing-row-meta"><span class="badge ${roleBadges[role]}">${roleLabels[role]}</span><span class="sharing-time">添加于 ${dateTime(member.created_at_ms)}</span></div>
    ${controls}
  </div>`;
}

function shareRow(share, now) {
  const status = shareStatusInfo(share, now);
  const active = status.key === 'active';
  const expiry = share.expires_at_ms == null ? '永久有效' : `有效期至 ${dateTime(share.expires_at_ms)}`;
  const views = Number(share.view_count) > 0
    ? `已访问 ${Number(share.view_count).toLocaleString('zh-CN')} 次${share.last_viewed_at_ms ? ` · 最近 ${dateTime(share.last_viewed_at_ms)}` : ''}`
    : '尚未访问';
  const url = active ? buildShareUrl(share.token) : '';
  const actions = active
    ? `<div class="sharing-row-actions"><button type="button" class="btn small" data-share-action="share-copy" data-token="${esc(share.token)}">${icon('copy', 14)}复制链接</button><a class="btn small" href="${esc(url)}" target="_blank" rel="noopener">${icon('external', 14)}预览</a><button type="button" class="btn small danger" data-share-action="share-revoke" data-share-id="${esc(share.id)}" data-label="${esc(share.label || '')}">吊销</button></div>`
    : status.key === 'expired'
      ? `<div class="sharing-row-actions"><button type="button" class="btn small danger" data-share-action="share-revoke" data-share-id="${esc(share.id)}" data-label="${esc(share.label || '')}">吊销</button></div>`
      : '';
  return `<div class="sharing-row sharing-share-row ${status.key}">
    <div class="sharing-row-main"><div><strong>${esc(share.label || '未命名分享')}</strong><span class="sharing-username">由 ${esc(share.created_by || '—')} 创建 · ${esc(views)}</span></div></div>
    <div class="sharing-row-meta"><span class="badge ${status.badgeType}">${status.label}</span><span class="sharing-time">${esc(expiry)}</span></div>
    ${url ? `<code class="share-url-preview" title="${esc(url)}">${esc(url)}</code>` : ''}
    ${actions}
  </div>`;
}

/** Renders the "共享与分享" tab inside the device manager modal. */
export function renderSharingTab({ device, members = [], shares = [], currentUserId = null, isOwner = false, isDemo = false, lastCreatedToken = '', now = Date.now() } = {}) {
  const list = Array.isArray(members) ? members : [];
  const links = [...(Array.isArray(shares) ? shares : [])].sort((a, b) => Number(b.id) - Number(a.id));
  const created = links.find(share => share.token === lastCreatedToken);
  const addForm = isOwner ? `<form id="member-add-form" class="sharing-inline-form">
    <div class="field"><label for="member-username">共享账号</label><input id="member-username" name="username" required pattern="[A-Za-z0-9_]{3,32}" minlength="3" maxlength="32" autocomplete="off" placeholder="输入已注册用户名"></div>
    <div class="field"><label for="member-role">成员权限</label><select id="member-role" name="role"><option value="viewer">只读查看</option><option value="manager">协作管理</option></select></div>
    <button type="submit" class="btn primary">添加成员</button>
  </form>` : '';
  return `<div class="sharing-tab">
    <section class="sharing-section">
      <div class="sharing-section-head"><h3>${icon('users', 18)}家人权限共享（成员）</h3><p><b>只读查看</b>可访问实时 / 历史 / 回放 / CSV；<b>协作管理</b>还可调整阈值配置、确认报警、远程控制与临时分享管理。</p></div>
      ${addForm}
      <div class="sharing-list">${list.length ? list.map(member => memberRow(member, isOwner)).join('') : `<div class="sharing-empty">${icon('users', 22)}<span>还没有共享成员</span></div>`}</div>
      ${!isOwner ? `<p class="form-info">只有设备拥有者可以添加或调整成员权限；如需退出，可在「基本信息」中退出该设备共享。</p>` : ''}
    </section>
    <hr class="divider">
    <section class="sharing-section">
      <div class="sharing-section-head"><h3>${icon('share', 18)}临时只读分享链接</h3><p>生成免登录的单床只读访问链接，适合发给医生或亲友临时查看实时波形、历史趋势与事件回放。</p></div>
      ${isDemo ? '<p class="form-info">演示模式：生成的链接仅在当前浏览器中有效，用于体验只读分享流程。</p>' : ''}
      ${createdBox(created, now)}
      <form id="share-create-form" class="sharing-inline-form">
        <div class="field"><label for="share-label">备注 <span class="muted">（选填）</span></label><input id="share-label" name="label" maxlength="128" placeholder="备注（选填），例如：王医生复诊"></div>
        <div class="field"><label for="share-ttl">有效期</label><select id="share-ttl" name="ttl_hours">${ttlChoices.map(([value, label]) => `<option value="${value}"${value === '24' ? ' selected' : ''}>${label}</option>`).join('')}</select></div>
        <button type="submit" class="btn primary">生成只读链接</button>
      </form>
      <div class="sharing-list">${links.length ? links.map(share => shareRow(share, now)).join('') : `<div class="sharing-empty">${icon('share', 22)}<span>还没有临时分享链接</span></div>`}</div>
    </section>
    <p class="list-note">设备拥有者：${esc(device?.owner_username || '—')}。临时链接仅支持只读查看，不会暴露设备密钥或配置下发能力。</p>
  </div>`;
}

/**
 * Binds module-owned controls with an AbortController. Row-level destructive
 * actions use inline two-step confirmation so the device manager modal never
 * closes or flickers while confirming.
 */
export function mountSharingTab(container, { device, client, isOwner, isDemo, currentUserId, toast = () => {}, confirmAction, onRefresh } = {}) {
  if (!container) return () => {};
  const controller = new AbortController();
  const { signal } = controller;
  let armed = null;
  let armedTimer = null;
  const resetArmed = () => {
    clearTimeout(armedTimer);
    armedTimer = null;
    if (!armed) return;
    const { button, label } = armed;
    armed = null;
    if (button.isConnected) {
      button.classList.remove('armed');
      button.innerHTML = label;
    }
  };
  const arm = (button) => {
    resetArmed();
    const label = button.innerHTML;
    button.classList.add('armed');
    button.textContent = button.dataset.shareAction === 'member-remove' ? '确认移除' : '确认吊销';
    armed = { button, label };
    armedTimer = setTimeout(resetArmed, 4000);
  };

  const click = async (event) => {
    const button = event.target.closest?.('[data-share-action]');
    if (!button || !container.contains(button) || button.disabled) return;
    const action = button.dataset.shareAction;
    if (action === 'member-remove' || action === 'share-revoke') {
      if (armed?.button !== button) { arm(button); return; }
      resetArmed();
      button.disabled = true;
      try {
        if (action === 'member-remove') {
          await client.removeMember(device.device_id, button.dataset.userId);
          toast(`已移除成员${button.dataset.username ? ` @${button.dataset.username}` : ''}。`);
        } else {
          await client.revokeShare(device.device_id, button.dataset.shareId);
          toast('分享链接已吊销。');
        }
        await onRefresh?.();
      } catch (error) {
        toast(errorText(error), true);
        button.disabled = false;
      }
      return;
    }
    if (action === 'share-copy') {
      const copied = await copyText(buildShareUrl(button.dataset.token));
      toast(copied ? '分享链接已复制。' : '复制失败，请手动选择链接复制。', !copied);
    }
  };

  const change = async (event) => {
    const select = event.target.closest?.('[data-share-action="member-role"]');
    if (!select || !container.contains(select) || select.disabled) return;
    const previous = select.dataset.previous || 'viewer';
    select.disabled = true;
    try {
      await client.updateMember(device.device_id, select.dataset.userId, { role: select.value });
      toast('成员权限已更新。');
      await onRefresh?.();
    } catch (error) {
      select.value = previous;
      select.disabled = false;
      toast(errorText(error), true);
    }
  };

  const submit = async (event) => {
    const form = event.target.closest?.('form');
    if (!form || !container.contains(form)) return;
    if (form.id === 'member-add-form') {
      event.preventDefault();
      const submitButton = form.querySelector('button[type="submit"]');
      const data = new FormData(form);
      const username = String(data.get('username') || '').trim();
      if (!/^[A-Za-z0-9_]{3,32}$/.test(username)) { toast('用户名需为 3–32 位字母、数字或下划线。', true); return; }
      if (submitButton) submitButton.disabled = true;
      try {
        await client.addMember(device.device_id, { username, role: String(data.get('role') || 'viewer') });
        toast(`已添加成员 @${username}。`);
        await onRefresh?.();
      } catch (error) {
        toast(errorText(error), true);
        if (submitButton?.isConnected) submitButton.disabled = false;
      }
      return;
    }
    if (form.id === 'share-create-form') {
      event.preventDefault();
      const submitButton = form.querySelector('button[type="submit"]');
      const data = new FormData(form);
      const rawTtl = String(data.get('ttl_hours') ?? '');
      const ttlHours = rawTtl === '' ? null : Number(rawTtl);
      if (submitButton) submitButton.disabled = true;
      try {
        const created = await client.createShare(device.device_id, { label: String(data.get('label') || '').trim(), ttl_hours: ttlHours });
        toast('只读分享链接已生成。');
        await onRefresh?.(created?.token);
      } catch (error) {
        toast(errorText(error), true);
        if (submitButton?.isConnected) submitButton.disabled = false;
      }
    }
  };

  container.addEventListener('click', click, { signal });
  container.addEventListener('change', change, { signal });
  container.addEventListener('submit', submit, { signal });
  return () => { controller.abort(); clearTimeout(armedTimer); };
}
