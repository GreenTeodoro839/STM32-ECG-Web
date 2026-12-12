/** HTTP and WebSocket adapter for the supplied ECG-IoT API_CONTRACT v2. */
export class ApiError extends Error {
  constructor(message, status = 0, details = null, code = '') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
    this.code = code || (status ? `HTTP_${status}` : 'NETWORK');
  }
}

export function normalizeBaseUrl(value = '') {
  const input = String(value).trim().replace(/\/+$/, '');
  if (!input) return '';
  let url;
  try { url = new URL(input); } catch { throw new ApiError('请输入完整的后端地址，例如 https://ecg.example.com。', 0, null, 'URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ApiError('后端地址只支持 HTTP / HTTPS，不应包含账号、密码、参数或锚点。', 0, null, 'URL');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/api$/, '')}`;
}

const segment = value => encodeURIComponent(String(value));
const notifySettingsKeys = ['enabled', 'event_kinds', 'cooldown_s', 'notify_on_recover'];
const notifyChannelKeys = ['provider', 'name', 'target', 'secret', 'scope', 'enabled'];
const wechatPreferenceKeys = ['scope', 'push_enabled', 'code'];
const configKeys = ['thr_low', 'thr_high', 'notch_50hz', 'fs', 'fall_sens', 'temp_high', 'temp_low', 'humi_high'];
const memberKeys = ['username', 'role'];
const shareKeys = ['label', 'ttl_hours'];
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
function queryString(query = {}) {
  const queryParams = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined && value !== '') queryParams.set(key, String(value));
  }
  return queryParams.size ? `?${queryParams}` : '';
}
function readableDetail(detail, fallback) {
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) return detail.map(item => `${(item.loc || []).filter(part => part !== 'body').join(' · ')}: ${item.msg || '参数不符合要求'}`).join('；');
  return fallback;
}

export class ApiClient {
  constructor({ baseUrl = '', token = '', onUnauthorized = () => {} } = {}) {
    this.mode = 'live';
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = token;
    this.user = null;
    this.onUnauthorized = onUnauthorized;
    this._subscriptions = new Set();
    this._requests = new Set();
    this._requestEpoch = 0;
  }

  async request(path, { method = 'GET', body, auth = true, blob = false, timeout = 15000 } = {}) {
    const controller = new AbortController();
    const epoch = this._requestEpoch;
    const assertActive = () => {
      if (epoch !== this._requestEpoch) throw new ApiError('请求已取消。', 0, null, 'CANCELLED');
    };
    this._requests.add(controller);
    const timer = setTimeout(() => controller.abort(), timeout);
    const headers = { Accept: blob ? 'text/csv' : 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method, headers, signal: controller.signal, credentials: 'omit', cache: 'no-store',
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      assertActive();
      if (!response.ok) {
        let errorBody;
        try { errorBody = await response.json(); } catch { errorBody = {}; }
        assertActive();
        const fallback = ({ 401: '登录已过期，请重新登录。', 403: '当前账号没有此操作权限。', 404: '未找到设备、记录或接口。', 409: '数据已存在或状态冲突，请刷新后重试。', 422: '请求参数不符合接口要求。' })[response.status] || `服务暂时无法完成请求（${response.status}）。`;
        if (response.status === 401 && auth) this.onUnauthorized();
        throw new ApiError(readableDetail(errorBody.detail, fallback), response.status, errorBody.detail);
      }
      if (blob) { const result = await response.blob(); assertActive(); return result; }
      if (response.status === 204) return null;
      let result;
      try { result = await response.json(); } catch (error) {
        if (controller.signal.aborted) throw error;
        throw new ApiError('接口返回了非 JSON 数据，请检查后端地址和反向代理配置。', response.status, null, 'INVALID_RESPONSE');
      }
      assertActive();
      return result;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (epoch !== this._requestEpoch) throw new ApiError('请求已取消。', 0, null, 'CANCELLED');
      if (error.name === 'AbortError') throw new ApiError('请求超时，请检查服务是否在线后重试。', 0, null, 'TIMEOUT');
      throw new ApiError('无法连接后端，请检查服务地址、网络连接和跨域设置。', 0, null, 'NETWORK');
    } finally { clearTimeout(timer); this._requests.delete(controller); }
  }

  health() { return this.request('/api/health', { auth: false }); }
  authConfig() { return this.request('/api/auth/config', { auth: false }); }
  async login(body) {
    const result = await this.request('/api/auth/login', { method: 'POST', body, auth: false });
    this.token = result.token; this.user = result.user; return result;
  }
  async register(body) {
    const result = await this.request('/api/auth/register', { method: 'POST', body, auth: false });
    this.token = result.token; this.user = result.user; return result;
  }
  async me() {
    const result = await this.request('/api/auth/me');
    this.user = result.user; return result;
  }
  changePassword(body) { return this.request('/api/auth/change-password', { method: 'POST', body }); }
  async getDevices() { return (await this.request('/api/devices')).devices || []; }
  getDevice(id) { return this.request(`/api/devices/${segment(id)}`); }
  getVitals(id, query = {}) { return this.request(`/api/devices/${segment(id)}/vitals${queryString(query)}`); }
  getEvents(id = null, query = {}) {
    return this.request(`${id ? `/api/devices/${segment(id)}/events` : '/api/events'}${queryString(query)}`);
  }
  ackEvent(id, body = {}) { return this.request(`/api/events/${segment(id)}/ack`, { method: 'POST', body }); }
  getReplay(id) { return this.request(`/api/events/${segment(id)}/replay`); }
  getConfig(id) { return this.request(`/api/devices/${segment(id)}/config`); }
  updateConfig(id, patch) { return this.request(`/api/devices/${segment(id)}/config`, { method: 'PUT', body: pick(patch, configKeys) }); }
  getCommands(id, query = {}) { return this.request(`/api/devices/${segment(id)}/cmds${queryString(query)}`); }
  command(id, op, params = {}) { return this.request(`/api/devices/${segment(id)}/cmd`, { method: 'POST', body: { op, params } }); }
  getLinks(id, query = {}) { return this.request(`/api/devices/${segment(id)}/links${queryString(query)}`); }
  getNotifySettings(deviceId) { return this.request(`/api/devices/${segment(deviceId)}/notify-settings`); }
  saveNotifySettings(deviceId, settings) {
    return this.request(`/api/devices/${segment(deviceId)}/notify-settings`, {
      method: 'PUT', body: pick(settings, notifySettingsKeys),
    });
  }
  async getChannels() {
    const result = await this.request('/api/notify-channels');
    return { ...result, channels: Array.isArray(result.channels) ? result.channels : [] };
  }
  saveChannel(channel) {
    return this.request(`/api/notify-channels${channel.id != null ? `/${segment(channel.id)}` : ''}`, {
      method: channel.id != null ? 'PUT' : 'POST', body: pick(channel, notifyChannelKeys),
    });
  }
  deleteChannel(id) { return this.request(`/api/notify-channels/${segment(id)}`, { method: 'DELETE' }); }
  testChannel(id, { device_id } = {}) {
    return this.request(`/api/notify-channels/${segment(id)}/test`, { method: 'POST', body: device_id ? { device_id } : {}, timeout: 45000 });
  }
  updateWeChatPreferences(body = {}) {
    return this.request('/api/auth/wechat/preferences', { method: 'PATCH', body: pick(body, wechatPreferenceKeys) });
  }
  testWeChat({ device_id } = {}) {
    return this.request('/api/auth/wechat/test', { method: 'POST', body: device_id ? { device_id } : {}, timeout: 45000 });
  }
  async getNotifyLogs(query = {}) { return (await this.request(`/api/notify-logs${queryString(query)}`)).logs || []; }
  createDevice(body) { return this.request('/api/devices', { method: 'POST', body }); }
  pairDevice(id, body) { return this.request(`/api/devices/${segment(id)}/pair`, { method: 'POST', body }); }
  updateDevice(id, body) { return this.request(`/api/devices/${segment(id)}`, { method: 'PATCH', body: pick(body, ['bed_name', 'patient_note', 'iotda_host', 'iotda_port', 'iotda_device_id', 'iotda_secret']) }); }
  deleteDevice(id) { return this.request(`/api/devices/${segment(id)}`, { method: 'DELETE' }); }
  getCredentials(id) { return this.request(`/api/devices/${segment(id)}/credentials`); }
  exportCsv(id, query = {}) { return this.request(`/api/devices/${segment(id)}/export.csv${queryString(query)}`, { blob: true, timeout: 45000 }); }
  async getMembers(id) { return (await this.request(`/api/devices/${segment(id)}/members`)).members || []; }
  addMember(id, body) { return this.request(`/api/devices/${segment(id)}/members`, { method: 'POST', body: pick(body, memberKeys) }); }
  updateMember(id, userId, body) { return this.request(`/api/devices/${segment(id)}/members/${segment(userId)}`, { method: 'PATCH', body: pick(body, ['role']) }); }
  removeMember(id, userId) { return this.request(`/api/devices/${segment(id)}/members/${segment(userId)}`, { method: 'DELETE' }); }
  async getShares(id) { return (await this.request(`/api/devices/${segment(id)}/shares`)).shares || []; }
  createShare(id, body = {}) { return this.request(`/api/devices/${segment(id)}/shares`, { method: 'POST', body: pick(body, shareKeys) }); }
  revokeShare(id, shareId) { return this.request(`/api/devices/${segment(id)}/shares/${segment(shareId)}`, { method: 'DELETE' }); }
  getPublicShare(token) { return this.request(`/api/share/${segment(token)}`, { auth: false }); }
  getPublicShareVitals(token, query = {}) { return this.request(`/api/share/${segment(token)}/vitals${queryString(query)}`, { auth: false }); }
  getPublicShareEvents(token, query = {}) { return this.request(`/api/share/${segment(token)}/events${queryString(query)}`, { auth: false }); }
  getPublicShareReplay(token, eventId) { return this.request(`/api/share/${segment(token)}/events/${segment(eventId)}/replay`, { auth: false }); }

  /** The unsubscribe function cancels both the current socket and all retries. */
  subscribe(id, { onMessage = () => {}, onState = () => {} } = {}) {
    let stopped = false;
    let socket = null;
    let retryTimer = null;
    let openTimer = null;
    let retries = 0;
    let hasConnected = false;
    const connect = () => {
      if (stopped) return;
      onState(hasConnected || retries ? 'reconnecting' : 'connecting');
      let url;
      try {
        url = new URL(`${this.baseUrl}/ws/devices/${segment(id)}`, globalThis.location?.origin || 'http://localhost');
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.searchParams.set('token', this.token);
        socket = new WebSocket(url);
      } catch {
        onState('closed', '无法创建实时连接，请检查服务地址。');
        return;
      }
      const current = socket;
      let received = false;
      openTimer = setTimeout(() => {
        if (!stopped && socket === current && !received) current.close();
      }, 15000);
      current.onmessage = event => {
        if (stopped || socket !== current) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (!received) {
          received = true; retries = 0; hasConnected = true;
          clearTimeout(openTimer); onState('connected');
        }
        onMessage(message);
      };
      current.onerror = () => { /* onclose owns reconnect scheduling. */ };
      current.onclose = event => {
        clearTimeout(openTimer);
        if (stopped || socket !== current) return;
        socket = null;
        if (event.code === 4401) {
          onState('unauthorized', '登录已过期，请重新登录。'); this.onUnauthorized(); return;
        }
        if (event.code === 4403) { onState('forbidden', '无权查看此设备，或设备已移除。'); return; }
        const delay = Math.min(30000, 1000 * 2 ** Math.min(retries++, 5));
        onState('reconnecting', `${Math.round(delay / 1000)} 秒后重新连接`);
        retryTimer = setTimeout(connect, delay);
      };
    };
    const stop = () => {
      if (stopped) return;
      stopped = true; clearTimeout(retryTimer); clearTimeout(openTimer);
      if (socket) {
        socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close(1000, 'Client disconnected'); socket = null;
      }
      this._subscriptions.delete(stop);
    };
    this._subscriptions.add(stop);
    connect();
    return stop;
  }

  /**
   * Public read-only share stream. The share token lives in the path, so no
   * Authorization header or `?token=` query parameter is ever sent.
   * 4404 (missing) and 4410 (revoked/expired) are permanent and never retried.
   */
  subscribeShare(token, { onMessage = () => {}, onState = () => {} } = {}) {
    let stopped = false;
    let socket = null;
    let retryTimer = null;
    let openTimer = null;
    let retries = 0;
    let hasConnected = false;
    const connect = () => {
      if (stopped) return;
      onState(hasConnected || retries ? 'reconnecting' : 'connecting');
      let url;
      try {
        url = new URL(`${this.baseUrl}/ws/share/${segment(token)}`, globalThis.location?.origin || 'http://localhost');
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        socket = new WebSocket(url);
      } catch {
        onState('closed', '无法创建实时连接，请检查服务地址。');
        return;
      }
      const current = socket;
      let received = false;
      openTimer = setTimeout(() => {
        if (!stopped && socket === current && !received) current.close();
      }, 15000);
      current.onmessage = event => {
        if (stopped || socket !== current) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (!received) {
          received = true; retries = 0; hasConnected = true;
          clearTimeout(openTimer); onState('connected');
        }
        onMessage(message);
      };
      current.onerror = () => { /* onclose owns reconnect scheduling. */ };
      current.onclose = event => {
        clearTimeout(openTimer);
        if (stopped || socket !== current) return;
        socket = null;
        if (event.code === 4404) {
          onState('not_found', '分享链接不存在，或对应设备已移除。');
          return;
        }
        if (event.code === 4410) {
          onState('expired', '分享链接已过期或已被吊销。');
          return;
        }
        const delay = Math.min(30000, 1000 * 2 ** Math.min(retries++, 5));
        onState('reconnecting', `${Math.round(delay / 1000)} 秒后重新连接`);
        retryTimer = setTimeout(connect, delay);
      };
    };
    const stop = () => {
      if (stopped) return;
      stopped = true; clearTimeout(retryTimer); clearTimeout(openTimer);
      if (socket) {
        socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close(1000, 'Client disconnected'); socket = null;
      }
      this._subscriptions.delete(stop);
    };
    this._subscriptions.add(stop);
    connect();
    return stop;
  }
  close() {
    this._requestEpoch++;
    for (const controller of this._requests) controller.abort();
    for (const stop of [...this._subscriptions]) stop();
  }
  logout() { this.close(); this.token = ''; this.user = null; }
}
