#!/usr/bin/env python3
"""Real HTTP/TCP/WebSocket smoke test against an isolated copy of the supplied backend.

Usage:
  python tests/backend-smoke.py --backend /path/to/STM32-ECG-IoT-Web/server \
    --api-module dashboard/assets/api.js

Requires the backend runtime dependencies, httpx and websockets; does not need pytest
or MariaDB. Only loopback listeners and a temporary SQLite database are used. Random
credentials stay in memory. Disabled notification channels are created only in the
throwaway database; no notification test/send endpoint or external request is used.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import sys
import tempfile
import time

import httpx
import websockets


CHECKS = 0


def check(condition: bool, description: str) -> None:
    global CHECKS
    if not condition:
        raise AssertionError(description)
    CHECKS += 1
    print(f"PASS {description}", flush=True)


def unused_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class LoopbackDevice:
    def __init__(self, protocol, reader, writer):
        self.protocol, self.reader, self.writer = protocol, reader, writer
        self.parser = protocol.FrameParser()
        self.frames = []
        self.seq = 0
        self.start = time.monotonic()

    @property
    def tick(self):
        return 100_000 + int((time.monotonic() - self.start) * 1000)

    async def send(self, frame_type, value):
        payload = value if isinstance(value, bytes) else self.protocol.build_json_payload(value)
        self.writer.write(self.protocol.build_frame(frame_type, payload, seq=self.seq, tick_ms=self.tick))
        self.seq += 1
        await self.writer.drain()

    async def receive(self, frame_type, timeout=4.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            while self.frames:
                frame = self.frames.pop(0)
                if frame.type == frame_type:
                    return frame
            data = await asyncio.wait_for(self.reader.read(8192), deadline - time.monotonic())
            if not data:
                raise AssertionError("Local simulator TCP connection unexpectedly closed")
            self.frames.extend(self.parser.feed(data))
        raise AssertionError("Local simulator did not receive the expected protocol frame")

    async def live(self, index, count=50):
        p = self.protocol
        await self.send(p.ECG_LIVE, p.encode_ecg_live(
            block_seq=index, hr=74, rhythm_code=1, sqi=96, ecg_flags=4,
            rr_ms=811, beat_count=index + 10,
            samples=[2048 + (sample * 7 % 90) - 45 for sample in range(count)],
        ))

    async def close(self):
        self.writer.close()
        with contextlib.suppress(Exception):
            await self.writer.wait_closed()


NODE_SMOKE = r"""
import { pathToFileURL } from 'node:url';
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const cfg = JSON.parse(raw);
const { ApiClient, ApiError } = await import(pathToFileURL(cfg.module).href);
let count = 0;
function check(value, label) {
  if (!value) throw new Error(label);
  count++; console.log('PASS Node ApiClient: ' + label);
}
const api = new ApiClient({baseUrl: cfg.url + '/api/'});
check((await api.health()).ok, 'base URL normalization and health');
check((await api.authConfig()).allow_register, 'registration configuration');
const session = await api.login({username: cfg.username, password: cfg.password});
check(!!session.token && !!api.token, 'login and token assignment');
check((await api.me()).authenticated, 'authenticated user');
check((await api.getDevices()).some(d => d.device_id === cfg.device), 'unwrapped device list');
check((await api.getDevice(cfg.device)).my_role === 'owner', 'device permission shape');
const created = await api.createDevice({device_id:'node-smoke',bed_name:'Node测试'});
check(!!created.device_token, 'device creation');
check((await api.updateDevice('node-smoke',{bed_name:'Node已更新'})).bed_name === 'Node已更新', 'device rename');
const config = await api.updateConfig('node-smoke', {thr_high:137,cfg_ver:999,unexpected:true});
check(config.config_shadow.desired.thr_high === 137 && config.config_shadow.desired.cfg_ver !== 999, 'config field whitelist');
check((await api.getConfig('node-smoke')).sync_state === 'offline', 'config shadow');
check((await api.command('node-smoke','mute',{duration_s:60})).status === 'offline', 'offline command state');
check(Array.isArray(await api.getCommands('node-smoke')), 'command audit array');
check(Array.isArray(await api.getLinks('node-smoke')), 'link audit array');
check(typeof api.getPresets === 'undefined' && typeof api.getNotifyPresets === 'undefined' && typeof api.getRules === 'undefined' && typeof api.saveRule === 'undefined' && typeof api.deleteRule === 'undefined', 'legacy rule and preset APIs removed');
const defaultSettings = await api.getNotifySettings('node-smoke');
check(defaultSettings.device_id === 'node-smoke' && defaultSettings.enabled === true && defaultSettings.event_kinds.length === 11 && defaultSettings.cooldown_s === 300 && defaultSettings.notify_on_recover === false && defaultSettings.offline_threshold_s > 0, 'default personal notification settings');
const savedSettings = await api.saveNotifySettings('node-smoke', {enabled:true,event_kinds:['sos','fall','tachy'],cooldown_s:60,notify_on_recover:true,ignored:true});
check(savedSettings.event_kinds.length === 3 && savedSettings.cooldown_s === 60 && savedSettings.notify_on_recover === true, 'personal notification settings update');
let invalidSettings = false;
try { await api.saveNotifySettings('node-smoke', {...savedSettings, cooldown_s:120}); }
catch(e) { invalidSettings = e instanceof ApiError && e.status === 422; }
check(invalidSettings, 'invalid cooldown rejected');
const account = await api.getChannels();
check(!!account.wechat && Array.isArray(account.channels), 'notification account wrapper includes wechat status');
check(account.wechat.configured === false && account.wechat.bound === false, 'unconfigured wechat status');
const channel = await api.saveChannel({provider:'feishu',name:'Disabled local contract fixture',target:'https://example.com/ecg-contract-fixture',secret:'',scope:'urgent',enabled:false});
check(channel.enabled === false && channel.provider === 'feishu' && channel.scope === 'urgent' && channel.has_secret === false, 'disabled notification channel creation');
const editedChannel = await api.saveChannel({...channel,name:'Updated contract fixture',scope:'all'});
check(editedChannel.name === 'Updated contract fixture' && editedChannel.scope === 'all' && editedChannel.enabled === false, 'notification channel update');
check((await api.getChannels()).channels.some(c=>c.id===channel.id), 'account notification channel list');
check(Array.isArray(await api.getNotifyLogs({channel_id:channel.id,limit:10})), 'notification log filter and wrapper');
check(Array.isArray(await api.getNotifyLogs({channel_id:0,limit:10})), 'wechat log filter accepts channel_id=0');
let wechatTestUnconfigured = false;
try { await api.testWeChat(); }
catch(e) { wechatTestUnconfigured = e instanceof ApiError && e.status === 503; }
check(wechatTestUnconfigured, 'wechat test reports unconfigured push');
let preferencesUnbound = false;
try { await api.updateWeChatPreferences({scope:'all'}); }
catch(e) { preferencesUnbound = e instanceof ApiError && e.status === 404; }
check(preferencesUnbound, 'wechat preferences require a binding');
check((await api.deleteChannel(channel.id)).ok && !(await api.getChannels()).channels.some(c=>c.id===channel.id), 'notification channel deletion');
const vitals = await api.getVitals(cfg.device,{from:cfg.from,to:cfg.to,limit:100});
check(vitals.length > 0 && vitals[0].hr === 74, 'real TCP sample history');
const events = await api.getEvents(cfg.device,{from:cfg.from,to:cfg.to,limit:100});
check(events.some(e=>e.id===cfg.event), 'real event query');
check((await api.getReplay(cfg.event)).samples.length > 0, 'persisted event replay');
check(!!(await api.ackEvent(cfg.event,{note:'Node确认'})).event.ack_at_ms, 'event acknowledgment');
const csv = await api.exportCsv(cfg.device,{from:cfg.from,to:cfg.to});
check((await csv.text()).includes('hr_bpm'), 'authenticated CSV Blob download');
let rejected = false;
try { await api.updateConfig('node-smoke',{thr_low:150,thr_high:100}); }
catch(e) { rejected = e instanceof ApiError && e.status === 422; }
check(rejected, 'validation error propagation');
if (typeof WebSocket === 'function') {
  await new Promise((resolve,reject) => {
    const timer = setTimeout(()=>{api.close();reject(new Error('WebSocket snapshot timeout'));},5000);
    api.subscribe(cfg.device,{onMessage:m=>{if(m.type==='snapshot'){clearTimeout(timer);api.close();resolve();}}});
  });
  check(true, 'native WebSocket subscription and cleanup');
} else console.log('SKIP Node WebSocket: this Node runtime has no global WebSocket');
check((await api.deleteDevice('node-smoke')).ok, 'device deletion');
api.logout();
check(api.token === '' && api.user === null, 'logout cleanup');
console.log('Node ApiClient checks: ' + count);
"""


async def run(args):
    backend = Path(args.backend).resolve()
    if not (backend / "app/api.py").is_file() and (backend / "server/app/api.py").is_file():
        backend = backend / "server"
    if not (backend / "app/api.py").is_file():
        raise SystemExit("--backend must point to the supplied backend server directory")
    sys.path.insert(0, str(backend))
    protocol = importlib.import_module("app.protocol")
    http_port, tcp_port = unused_port(), unused_port()
    while tcp_port == http_port:
        tcp_port = unused_port()
    base = f"http://127.0.0.1:{http_port}"
    process = None
    device = None
    with tempfile.TemporaryDirectory(prefix="ecg-contract-smoke-") as temporary:
        env = dict(os.environ)
        env.update({
            "ECG_DB_URL": f"sqlite:///{Path(temporary) / 'smoke.db'}",
            "ECG_TCP_HOST": "127.0.0.1", "ECG_TCP_PORT": str(tcp_port),
            "ECG_HTTP_HOST": "127.0.0.1", "ECG_HTTP_PORT": str(http_port),
            "ECG_JWT_SECRET": secrets.token_urlsafe(36),
            "ECG_ALLOW_REGISTER": "true", "ECG_DEVICES": "",
            "ECG_ADMIN_USER": "", "ECG_ADMIN_PASS": "",
            "ECG_WEBHOOK_ALLOW_PRIVATE": "false",
            # Shortened capture only in this disposable test process.
            "ECG_WAVE_HALF_WINDOW_S": "0.2", "ECG_WAVE_FINALIZE_GRACE_MS": "0",
            "ECG_OFFLINE_AFTER_S": "30", "ECG_CMD_TIMEOUT_S": "3",
            "PYTHONUNBUFFERED": "1",
        })
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1",
            "--port", str(http_port), "--no-access-log", "--log-level", "error",
            cwd=str(backend), env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        try:
            async with httpx.AsyncClient(base_url=base, timeout=5, trust_env=False) as http:
                ready = False
                for _ in range(100):
                    if process.returncode is not None:
                        raise AssertionError("Disposable backend failed to start")
                    try:
                        ready = (await http.get("/api/health")).status_code == 200
                    except httpx.HTTPError:
                        pass
                    if ready:
                        break
                    await asyncio.sleep(0.1)
                check(ready, "isolated loopback backend starts")
                headers = {}

                async def request(method, path, body=None, *, expected=200, auth=True, query=None):
                    response = await http.request(method, path, json=body, headers=headers if auth else {}, params=query)
                    if response.status_code != expected:
                        raise AssertionError(f"{method} {path}: expected HTTP {expected}, got {response.status_code}")
                    return response

                async def data(method, path, body=None, **kwargs):
                    return (await request(method, path, body, **kwargs)).json()

                check((await data("GET", "/api/auth/config", auth=False))["allow_register"], "registration config")
                await request("GET", "/api/devices", expected=401, auth=False)
                check(True, "anonymous business requests rejected")
                username, password = "smoke_" + secrets.token_hex(5), secrets.token_urlsafe(24)
                registered = await data("POST", "/api/auth/register", {"username": username, "password": password, "display_name": "接口烟测"}, auth=False)
                check(bool(registered["token"] and registered["expires_at_ms"]), "registration token response")
                logged_in = await data("POST", "/api/auth/login", {"username": username, "password": password}, auth=False)
                headers = {"Authorization": "Bearer " + logged_in["token"]}
                check((await data("GET", "/api/auth/me"))["authenticated"], "login and authenticated user")
                check((await data("GET", "/api/devices"))["devices"] == [], "new account has no invented device")
                created = await data("POST", "/api/devices", {"device_id": "smoke-ecg", "bed_name": "临时验证", "patient_note": "本地合成数据"}, expected=201)
                device_id, device_token = created["device"]["device_id"], created["device_token"]
                prefix = f"/api/devices/{device_id}"
                snapshot = await data("GET", prefix)
                check(snapshot["my_role"] == "owner" and not snapshot["online"], "created device permissions and offline state")
                check(all(key in snapshot for key in ("vitals", "imu", "env", "link", "sdram", "config_shadow", "active_events")), "device snapshot nested fields")
                original_config = await data("GET", prefix + "/config")
                config = await data("PUT", prefix + "/config", {"thr_high": 135, "notch_50hz": False})
                check(config["cmd"] is None and config["config_shadow"]["sync_state"] == "offline", "offline desired config is saved without command")
                check(config["config_shadow"]["desired"]["cfg_ver"] > original_config["desired"]["cfg_ver"], "server assigns config version")
                await request("PUT", prefix + "/config", {"cfg_ver": 99}, expected=422)
                await request("PUT", prefix + "/config", {"thr_low": 150, "thr_high": 100}, expected=422)
                check(True, "invalid config fields and threshold order rejected")
                offline_cmd = await data("POST", prefix + "/cmd", {"op": "beep", "params": {"pattern": "short"}})
                check(offline_cmd["status"] == "offline", "offline command is not claimed as executed")
                check(isinstance(await data("GET", prefix + "/vitals"), list) and isinstance(await data("GET", prefix + "/events"), list), "history endpoints return arrays")
                await request("GET", "/api/alarm-presets", expected=404)
                await request("GET", "/api/notify-presets", expected=404)
                await request("GET", prefix + "/rules", expected=404)
                check(True, "removed alarm preset and rule endpoints return 404")
                default_settings = await data("GET", prefix + "/notify-settings")
                check(
                    default_settings["enabled"] is True
                    and len(default_settings["event_kinds"]) == 11
                    and set(default_settings["event_kinds"]) == {
                        "sos", "fall", "tachy", "brady", "arrhythmia", "lead_off",
                        "offline", "symptom", "env_temp", "env_humi", "env_pressure",
                    }
                    and default_settings["cooldown_s"] == 300
                    and default_settings["notify_on_recover"] is False
                    and default_settings["offline_threshold_s"] >= 1,
                    "default personal notification settings",
                )
                saved_settings = await data("PUT", prefix + "/notify-settings", {
                    "enabled": True, "event_kinds": ["sos", "fall", "tachy"],
                    "cooldown_s": 60, "notify_on_recover": True,
                })
                check(
                    saved_settings["event_kinds"] == ["sos", "fall", "tachy"]
                    and saved_settings["cooldown_s"] == 60
                    and saved_settings["notify_on_recover"] is True,
                    "personal notification settings update",
                )
                await request("PUT", prefix + "/notify-settings", {"enabled": True, "event_kinds": ["sos"], "cooldown_s": 120}, expected=422)
                await request("PUT", prefix + "/notify-settings", {"enabled": True, "event_kinds": ["bogus"], "cooldown_s": 300}, expected=422)
                check(True, "invalid subscription values rejected")
                account = await data("GET", "/api/notify-channels")
                check(
                    "wechat" in account and account["channels"] == []
                    and account["wechat"]["configured"] is False
                    and account["wechat"]["bound"] is False,
                    "notification account wrapper and disabled wechat status",
                )
                channel = await data("POST", "/api/notify-channels", {
                    "provider": "feishu", "name": "隔离测试推送",
                    "target": "https://example.com/ecg-contract-fixture",
                    "secret": "", "scope": "urgent", "enabled": False,
                }, expected=201)
                check(
                    channel["enabled"] is False and channel["provider"] == "feishu"
                    and channel["scope"] == "urgent" and channel["has_secret"] is False,
                    "disabled notification channel creation",
                )
                updated_channel = await data("PUT", f"/api/notify-channels/{channel['id']}", {
                    "provider": "feishu", "name": "已更新推送",
                    "target": "https://example.com/ecg-contract-fixture",
                    "secret": "", "scope": "all", "enabled": False,
                })
                check(
                    updated_channel["name"] == "已更新推送" and updated_channel["scope"] == "all",
                    "notification channel update",
                )
                listed_channels = (await data("GET", "/api/notify-channels"))["channels"]
                check(any(item["id"] == channel["id"] for item in listed_channels), "account notification channel list")
                check(
                    (await data("GET", "/api/notify-logs", query={"channel_id": 0, "limit": 10}))["logs"] == [],
                    "wechat-only log filter accepts channel_id=0",
                )
                viewer_name = "viewer_" + secrets.token_hex(4)
                viewer_password = secrets.token_urlsafe(24)
                viewer_registered = await data("POST", "/api/auth/register", {
                    "username": viewer_name, "password": viewer_password, "display_name": "只读家人",
                }, auth=False)
                await data("POST", prefix + "/members", {"username": viewer_name, "role": "viewer"}, expected=201)
                viewer_headers = {"Authorization": "Bearer " + viewer_registered["token"]}
                viewer_settings = await http.get(prefix + "/notify-settings", headers=viewer_headers)
                check(
                    viewer_settings.status_code == 200 and len(viewer_settings.json()["event_kinds"]) == 11,
                    "viewer reads own notification settings",
                )
                viewer_update = await http.put(prefix + "/notify-settings", headers=viewer_headers, json={
                    "enabled": False, "event_kinds": ["sos"], "cooldown_s": 900, "notify_on_recover": False,
                })
                check(
                    viewer_update.status_code == 200
                    and viewer_update.json()["event_kinds"] == ["sos"]
                    and viewer_update.json()["cooldown_s"] == 900,
                    "viewer can update own notification settings",
                )
                await data("DELETE", f"/api/notify-channels/{channel['id']}")
                check(
                    not any(item["id"] == channel["id"] for item in (await data("GET", "/api/notify-channels"))["channels"]),
                    "notification channel deletion",
                )
                reader, writer = await asyncio.open_connection("127.0.0.1", tcp_port)
                device = LoopbackDevice(protocol, reader, writer)
                await device.send(protocol.HELLO, {"id": device_id, "token": device_token, "boot_id": "smoke-boot", "net": "4g", "fs": 250, "n": 50, "fw": "smoke", "cfg_ver": config["config_shadow"]["desired"]["cfg_ver"], "cap": list(protocol.CAPABILITIES)})
                check((await device.receive(protocol.HELLO_ACK)).json.get("ok") is True, "local simulated TCP device authenticates")
                start_ms = int(time.time() * 1000) - 5000
                ws_url = f"ws://127.0.0.1:{http_port}/ws/devices/{device_id}?token={logged_in['token']}"
                async with websockets.connect(ws_url) as ws:
                    first = json.loads(await asyncio.wait_for(ws.recv(), 3))
                    check(first["type"] == "snapshot" and first["device"]["online"], "WebSocket initial online snapshot")
                    await device.send(protocol.TELEMETRY, {"posture": "supine", "tilt_deg": 3, "motion_score": 4, "temp_c": 25.6, "humi_pct": 50, "press_hpa": 1012, "lux": 200, "net": "4g", "csq": 23})
                    await device.live(0)
                    received = {}
                    for _ in range(20):
                        msg = json.loads(await asyncio.wait_for(ws.recv(), 3))
                        received[msg["type"]] = msg
                        if "ecg" in received and "telemetry" in received:
                            break
                    check(received["ecg"]["fs"] == 250 and len(received["ecg"]["samples"]) == 50, "WebSocket raw ECG sample block")
                    check(received["telemetry"]["device"]["env"]["temp_c"] == 25.6, "WebSocket environmental telemetry")
                    # Anchor the event on a block boundary and use slightly
                    # overlapping 220 ms blocks around it, so the ±0.2 s replay
                    # window is fully covered even with scheduling jitter.
                    await device.live(5, 55)
                    await device.send(protocol.EVENT, {"event_uid": "smoke-symptom", "kind": "symptom", "state": "on", "severity": "info", "orig_tick_ms": device.tick, "hr": 74, "title": "本地模拟事件", "meta": {"test": True}})
                    for index in range(6, 9):
                        await asyncio.sleep(0.2)
                        await device.live(index, 55)
                    events = await data("GET", prefix + "/events", query={"from": start_ms, "to": int(time.time() * 1000) + 5000})
                    event = next(item for item in events if item["event_uid"] == "smoke-symptom")
                    check(event["kind"] == "symptom", "TCP event persists into HTTP events")
                    for _ in range(30):
                        replay = await data("GET", f"/api/events/{event['id']}/replay")
                        if replay["samples"]:
                            break
                        await asyncio.sleep(0.1)
                    check(replay["fs"] == 250 and len(replay["samples"]) > 0, "HTTP replay contains persisted raw samples")
                    ack = await data("POST", f"/api/events/{event['id']}/ack", {"note": "本地验证确认"})
                    check(ack["event"]["ack_at_ms"] is not None and ack["event"]["state"] == event["state"], "acknowledgment preserves lifecycle state")
                    command = await data("POST", prefix + "/cmd", {"op": "beep", "params": {"pattern": "short"}})
                    check(command["status"] == "pending", "online command returns pending")
                    for _ in range(5):
                        command_frame = await device.receive(protocol.CMD)
                        payload = command_frame.json
                        await device.send(protocol.CMD_ACK, {"cmd_id": payload["cmd_id"], "ok": True, "cfg_ver": config["config_shadow"]["desired"]["cfg_ver"], "saved_eeprom": False, "message": "local simulator acknowledged"})
                        if payload["cmd_id"] == command["cmd_id"]:
                            break
                    for _ in range(30):
                        commands = await data("GET", prefix + "/cmds")
                        actual = next(item for item in commands if item["cmd_id"] == command["cmd_id"])
                        if actual["status"] == "acked":
                            break
                        await asyncio.sleep(0.1)
                    check(actual["status"] == "acked", "simulated hardware ACK persists to command audit")
                end_ms = int(time.time() * 1000) + 5000
                history_query = {"from": start_ms, "to": end_ms, "limit": 100}
                vitals = await data("GET", prefix + "/vitals", query=history_query)
                check(len(vitals) > 0 and all(item["hr"] == 74 for item in vitals), "TCP samples populate history vitals")
                check([item["t_ms"] for item in vitals] == sorted(item["t_ms"] for item in vitals), "history is returned in ascending time")
                csv = await request("GET", prefix + "/export.csv", query={"from": start_ms, "to": end_ms})
                check(csv.content.startswith(b"\xef\xbb\xbf") and "hr_bpm" in csv.text, "authenticated CSV with UTF-8 BOM")
                if args.api_module:
                    module = Path(args.api_module).resolve()
                    if not module.is_file():
                        raise AssertionError("Requested ApiClient module does not exist")
                    node = os.environ.get("CODEX_PRIMARY_RUNTIME_NODE") or shutil.which("node")
                    if not node:
                        raise AssertionError("Node runtime required for ApiClient smoke checks")
                    node_process = await asyncio.create_subprocess_exec(node, "--input-type=module", "-e", NODE_SMOKE, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
                    config_input = json.dumps({"module": str(module), "url": base, "username": username, "password": password, "device": device_id, "event": event["id"], "from": start_ms, "to": end_ms}).encode()
                    stdout, stderr = await asyncio.wait_for(node_process.communicate(config_input), 30)
                    print(stdout.decode(), end="", flush=True)
                    if node_process.returncode:
                        # Do not dump request objects, credentials or the generated token.
                        raise AssertionError("Node ApiClient smoke failed: " + stderr.decode().splitlines()[0][:240])
                    check(True, "frontend ApiClient passes real backend requests")
                await device.close()
                device = None
                for _ in range(30):
                    final_snapshot = await data("GET", prefix)
                    if not final_snapshot["online"]:
                        break
                    await asyncio.sleep(0.1)
                check(not final_snapshot["online"], "device disconnect becomes offline")
        finally:
            if device is not None:
                await device.close()
            if process is not None and process.returncode is None:
                process.terminate()
                try:
                    await asyncio.wait_for(process.communicate(), 8)
                except asyncio.TimeoutError:
                    process.kill()
                    await process.communicate()
    print(f"Python integration checks: {CHECKS}; temporary database and server removed.", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--backend",
        default=str(Path(__file__).resolve().parents[2] / "server"),
        help="supplied backend server directory (defaults to the sibling Web/server)",
    )
    parser.add_argument(
        "--api-module",
        default=str(Path(__file__).resolve().parents[1] / "dashboard" / "assets" / "api.js"),
        help="frontend ApiClient module (defaults to this dashboard build)",
    )
    options = parser.parse_args()
    try:
        asyncio.run(run(options))
    except Exception as error:
        print(f"FAIL {type(error).__name__}: {error}", file=sys.stderr)
        sys.exit(1)
