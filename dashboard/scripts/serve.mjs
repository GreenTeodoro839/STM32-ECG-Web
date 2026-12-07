// Local same-origin preview: static assets, HTTP API, and WebSocket proxy.
// Production deployment uses the Nginx example instead.
import http from 'node:http';
import https from 'node:https';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../dist/', import.meta.url));
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2'
};
const isAPI = pathname => /^\/(api|ws)(\/|$)/.test(pathname);

export function createPreviewServer({ root = defaultRoot, apiOrigin = 'http://127.0.0.1:8010' } = {}) {
  const origin = new URL(apiOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('ECG_API_ORIGIN must be an HTTP(S) origin without credentials or a path.');
  }
  const transport = origin.protocol === 'https:' ? https : http;
  const staticRoot = path.resolve(root);
  function upstream(request) {
    const incoming = new URL(request.url, 'http://localhost');
    const target = new URL(origin);
    target.pathname = incoming.pathname;
    target.search = incoming.search;
    return transport.request(target, {
      method: request.method,
      headers: { ...request.headers, host: origin.host }
    });
  }
  const server = http.createServer(async (req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
    catch { res.writeHead(400).end('Bad request'); return; }
    if (isAPI(pathname)) {
      const proxy = upstream(req);
      proxy.on('response', reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
      proxy.on('error', () => {
        if (res.headersSent) { res.destroy(); return; }
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ detail: '本地 ECG 服务未连接，请启动 8010 端口上的后端服务。' }));
      });
      req.on('aborted', () => proxy.destroy());
      res.on('close', () => { if (!res.writableEnded) proxy.destroy(); });
      req.pipe(proxy);
      return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { allow: 'GET, HEAD' }).end(); return; }
    try {
      const candidate = path.resolve(staticRoot, `.${pathname === '/' ? '/index.html' : pathname}`);
      const [canonicalRoot, canonicalFile] = await Promise.all([realpath(staticRoot), realpath(candidate)]);
      if (!canonicalFile.startsWith(canonicalRoot + path.sep)) { res.writeHead(403).end('Forbidden'); return; }
      const info = await stat(canonicalFile);
      if (!info.isFile()) { res.writeHead(404).end('Not found'); return; }
      res.writeHead(200, { 'content-type': types[path.extname(canonicalFile)] || 'application/octet-stream', 'content-length': info.size, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
      if (req.method === 'HEAD') res.end();
      else createReadStream(canonicalFile).on('error', () => res.destroy()).pipe(res);
    } catch { res.writeHead(404).end('Not found'); }
  });
  server.on('upgrade', (req, socket, head) => {
    if (!/^\/ws\//.test(req.url || '')) { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return; }
    const proxy = upstream(req);
    proxy.on('upgrade', (reply, remote, remoteHead) => {
      const headers = [];
      for (let i = 0; i < reply.rawHeaders.length; i += 2) headers.push(`${reply.rawHeaders[i]}: ${reply.rawHeaders[i + 1]}`);
      socket.write(`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\n${headers.join('\r\n')}\r\n\r\n`);
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      socket.pipe(remote).pipe(socket);
      socket.on('error', () => remote.destroy());
      remote.on('error', () => socket.destroy());
      socket.on('close', () => remote.destroy());
      remote.on('close', () => socket.destroy());
    });
    proxy.on('response', reply => { socket.end(`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); reply.resume(); });
    proxy.on('error', () => { if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); });
    socket.on('error', () => proxy.destroy());
    socket.on('close', () => proxy.destroy());
    proxy.end();
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const portIndex = process.argv.indexOf('--port');
  const port = Number(portIndex >= 0 ? process.argv[portIndex + 1] : process.env.ECG_PORT || 5173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid preview port.');
  const server = createPreviewServer({ apiOrigin: process.env.ECG_API_ORIGIN || 'http://127.0.0.1:8010' });
  server.listen(port, '127.0.0.1', () => console.log(`心迹本地预览：http://127.0.0.1:${port}\nAPI 与 WebSocket 已使用同源代理。`));
  server.on('error', error => { console.error(error.message); process.exitCode = 1; });
}
