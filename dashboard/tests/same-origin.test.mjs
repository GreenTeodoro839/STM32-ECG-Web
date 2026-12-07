import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPreviewServer } from '../scripts/serve.mjs';

async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return `http://127.0.0.1:${server.address().port}`; }
async function close(server) { const done=new Promise(resolve=>server.close(resolve));server.closeAllConnections?.();await done; }

test('same-origin preview serves assets and preserves REST path, auth, body, and status', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'xinji-proxy-'));
  await writeFile(path.join(root, 'index.html'), '<main>ECG</main>');
  const upstream = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ path:req.url, method:req.method, token:req.headers.authorization, body:JSON.parse(body) }));
  });
  const apiOrigin = await listen(upstream);
  const proxy = createPreviewServer({ root, apiOrigin });
  const base = await listen(proxy);
  try {
    const index = await fetch(base); assert.equal(index.status,200); assert.equal(await index.text(),'<main>ECG</main>');
    const response = await fetch(`${base}/api/notify-channels?example=1`, { method:'POST',headers:{'content-type':'application/json',authorization:'Bearer local-test-only'},body:JSON.stringify({name:'课设通知'}) });
    assert.equal(response.status,201);
    assert.deepEqual(await response.json(),{path:'/api/notify-channels?example=1',method:'POST',token:'Bearer local-test-only',body:{name:'课设通知'}});
    assert.equal((await fetch(`${base}/missing.js`)).status,404);
    assert.equal((await fetch(`${base}/`,{method:'POST'})).status,405);
  } finally { await close(proxy); await close(upstream); await rm(root,{recursive:true,force:true}); }
});

test('same-origin WebSocket proxy preserves query and passes upgrade bytes in both directions', async () => {
  const upstream = http.createServer();
  const remotes = new Set(); let requestPath;
  upstream.on('upgrade',(req,socket,head)=>{
    requestPath=req.url;remotes.add(socket);socket.on('close',()=>remotes.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    if(head.length)socket.write(head);
    socket.on('data',chunk=>socket.write(chunk));
  });
  const apiOrigin = await listen(upstream);
  const proxy = createPreviewServer({apiOrigin}); await listen(proxy);
  const socket=net.connect(proxy.address().port,'127.0.0.1');
  try {
    await once(socket,'connect');
    const response = new Promise((resolve,reject)=>{
      let data=Buffer.alloc(0);
      const timeout=setTimeout(()=>reject(new Error('Upgrade byte round-trip timed out')),3000);
      socket.on('data',chunk=>{data=Buffer.concat([data,chunk]);if(data.includes(Buffer.from('masked-frame-fixture'))){clearTimeout(timeout);resolve(data.toString());}});
      socket.on('error',reject);
    });
    socket.write('GET /ws/devices/test-device?token=local-fixture HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nmasked-frame-fixture');
    const data=await response;
    assert.match(data,/101 Switching Protocols/);assert.match(data,/Upgrade: websocket/i);
    assert.equal(requestPath,'/ws/devices/test-device?token=local-fixture');
  } finally { socket.destroy();for(const remote of remotes)remote.destroy();await close(proxy);await close(upstream); }
});
