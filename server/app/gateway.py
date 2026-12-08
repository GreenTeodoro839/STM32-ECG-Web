"""Asyncio TCP gateway for the device binary protocol (default :9000)."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import socket
import time
from typing import Any

from . import protocol
from .config import Settings
from .session import SessionManager

logger = logging.getLogger(__name__)


class DeviceConnection:
    """One TCP transport.  Session state deliberately lives outside this class."""

    def __init__(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        gateway: "GatewayServer",
    ) -> None:
        self.reader = reader
        self.writer = writer
        self.gateway = gateway
        self.parser = protocol.FrameParser()
        self.session: Any = None
        self.device_id: str | None = None
        self.authed = False
        self.pairing = False
        self.pair_code: str | None = None
        self.pair_deadline: float | None = None
        self.closed = False
        self.peer = writer.get_extra_info("peername")
        self._send_lock = asyncio.Lock()
        self._seq = 0
        self._started = time.monotonic()

    # ------------------------------------------------------------------ #
    def _server_tick_ms(self) -> int:
        return int((time.monotonic() - self._started) * 1000) & 0xFFFFFFFF

    def _next_seq(self) -> int:
        value = self._seq
        self._seq = (self._seq + 1) & 0xFFFFFFFF
        return value

    async def _write(self, data: bytes) -> None:
        if self.closed or self.writer.is_closing():
            raise ConnectionError("connection is closed")
        self.writer.write(data)
        await self.writer.drain()

    async def send_bytes(self, data: bytes) -> None:
        async with self._send_lock:
            await self._write(data)

    async def send_frame(
        self,
        frame_type: int,
        payload: bytes = b"",
        *,
        seq: int | None = None,
        tick_ms: int | None = None,
    ) -> None:
        # Allocate the transport sequence number while holding the write lock,
        # so cloud -> device sequence numbers stay in wire order under
        # concurrent PING replies / API commands.
        async with self._send_lock:
            data = protocol.build_frame(
                frame_type,
                payload,
                seq=self._next_seq() if seq is None else seq,
                tick_ms=self._server_tick_ms() if tick_ms is None else tick_ms,
            )
            await self._write(data)

    async def send_json(self, frame_type: int, obj: dict[str, Any]) -> None:
        await self.send_frame(frame_type, protocol.build_json_payload(obj))

    async def send_pong(self, seq: int, tick_ms: int) -> None:
        await self.send_bytes(protocol.build_pong(seq=seq, tick_ms=tick_ms))

    async def close(self, reason: str = "closed") -> None:
        if self.closed:
            return
        self.closed = True
        with contextlib.suppress(Exception):
            self.writer.close()
            await asyncio.wait_for(self.writer.wait_closed(), timeout=2.0)
        logger.debug("connection %s closed: %s", self.peer, reason)


class GatewayServer:
    def __init__(self, settings: Settings, manager: SessionManager) -> None:
        self.settings = settings
        self.manager = manager
        self._server: asyncio.base_events.Server | None = None
        self._connections: set[DeviceConnection] = set()
        self.port: int = settings.tcp_port

    # ------------------------------------------------------------------ #
    async def start(self) -> None:
        self._server = await asyncio.start_server(
            self._handle_client,
            host=self.settings.tcp_host,
            port=self.settings.tcp_port,
        )
        sockets = self._server.sockets or ()
        if sockets:
            self.port = int(sockets[0].getsockname()[1])
        logger.info(
            "TCP gateway listening on %s:%s",
            self.settings.tcp_host,
            self.port,
        )

    async def stop(self) -> None:
        if self._server is not None:
            self._server.close()
            connections = list(self._connections)
            self._connections.clear()
            if connections:
                await asyncio.gather(
                    *(conn.close(reason="gateway shutdown") for conn in connections),
                    return_exceptions=True,
                )
            with contextlib.suppress(Exception):
                await self._server.wait_closed()
            self._server = None
        else:
            connections = list(self._connections)
            self._connections.clear()
            for conn in connections:
                await conn.close(reason="gateway shutdown")

    # ------------------------------------------------------------------ #
    def _apply_keepalive(self, writer: asyncio.StreamWriter) -> None:
        sock = writer.get_extra_info("socket")
        if sock is None:
            return
        with contextlib.suppress(OSError):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        for option, value in (
            ("TCP_KEEPIDLE", 30),
            ("TCP_KEEPINTVL", 10),
            ("TCP_KEEPCNT", 3),
        ):
            if hasattr(socket, option):
                with contextlib.suppress(OSError):
                    sock.setsockopt(socket.IPPROTO_TCP, getattr(socket, option), value)

    async def _handle_client(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        conn = DeviceConnection(reader, writer, self)
        self._connections.add(conn)
        self._apply_keepalive(writer)
        logger.info("device TCP connected from %s", conn.peer)
        loop = asyncio.get_running_loop()
        hello_deadline = loop.time() + self.settings.hello_timeout_s
        try:
            while True:
                timeout: float | None = None
                if conn.pairing:
                    timeout = (conn.pair_deadline or 0.0) - loop.time()
                    if timeout <= 0:
                        logger.warning("pairing window expired from %s", conn.peer)
                        break
                elif not conn.authed:
                    timeout = hello_deadline - loop.time()
                    if timeout <= 0:
                        logger.warning("HELLO timeout from %s", conn.peer)
                        break
                try:
                    if timeout is None:
                        data = await reader.read(4096)
                    else:
                        data = await asyncio.wait_for(reader.read(4096), timeout)
                except asyncio.TimeoutError:
                    if conn.pairing:
                        logger.warning(
                            "pairing window expired from %s", conn.peer
                        )
                    else:
                        logger.warning("HELLO timeout from %s", conn.peer)
                    break
                if not data:
                    break
                frames = conn.parser.feed(data)
                stop_connection = False
                for frame in frames:
                    if frame.flags != 0:
                        logger.warning("unsupported transport flags from %s", conn.peer)
                        stop_connection = True
                        break
                    if conn.pairing:
                        if frame.type == protocol.PING:
                            await conn.send_pong(frame.seq, frame.tick_ms)
                        elif frame.type == protocol.PAIR_ACK:
                            try:
                                await self.manager.handle_pair_ack(conn, frame.json)
                            except protocol.ProtocolError:
                                logger.warning(
                                    "invalid PAIR_ACK payload from %s", conn.peer
                                )
                        continue
                    if not conn.authed:
                        if frame.type == protocol.PAIR_REQ:
                            if not await self._handle_pair_req(conn, frame):
                                stop_connection = True
                                break
                            continue
                        if frame.type != protocol.HELLO:
                            continue
                        if not await self._handle_hello(conn, frame):
                            stop_connection = True
                            break
                        continue
                    await self._dispatch(conn, frame)
                if stop_connection:
                    break
        except (ConnectionError, TimeoutError, OSError) as exc:
            logger.debug("connection %s error: %s", conn.peer, exc)
        except asyncio.CancelledError:
            raise
        except Exception:  # pragma: no cover - defensive
            logger.exception("unexpected gateway error for %s", conn.peer)
        finally:
            self._connections.discard(conn)
            await self.manager.cleanup_pairing(conn)
            await self.manager.detach(conn)
            await conn.close(reason="handler exit")
            logger.info("device TCP disconnected: %s", conn.peer)

    # ------------------------------------------------------------------ #
    async def _handle_pair_req(
        self, conn: DeviceConnection, frame: protocol.Frame
    ) -> bool:
        try:
            payload = frame.json
        except protocol.ProtocolError:
            logger.warning("invalid PAIR_REQ JSON from %s", conn.peer)
            return False
        result = self.manager.start_pairing(conn, payload)
        conn.pairing = True
        conn.pair_code = str(result["code"])
        conn.pair_deadline = (
            asyncio.get_running_loop().time() + int(result["expires_s"])
        )
        try:
            await conn.send_json(protocol.PAIR_CODE, result)
        except (ConnectionError, OSError):
            return False
        logger.info("device %s entered pairing mode", conn.peer)
        return True

    # ------------------------------------------------------------------ #
    async def _handle_hello(
        self, conn: DeviceConnection, frame: protocol.Frame
    ) -> bool:
        try:
            hello = frame.json
        except protocol.ProtocolError:
            logger.warning("invalid HELLO JSON from %s", conn.peer)
            return False
        device_id = hello.get("id")
        token = hello.get("token")
        if not isinstance(device_id, str) or not isinstance(token, str):
            logger.warning("HELLO missing id/token from %s", conn.peer)
            return False
        if not await self.manager.validate(device_id, token):
            logger.warning(
                "HELLO authentication failed for %r from %s", device_id, conn.peer
            )
            return False
        if self.manager.get(device_id) is None:
            # A device row created outside the REST flow can still connect
            # without restarting the service.
            with contextlib.suppress(KeyError):
                await self.manager.register_device(device_id, token)
        try:
            ack = await self.manager.attach(conn, hello, frame.tick_ms)
        except Exception:
            logger.exception("HELLO attach failed for %s", device_id)
            return False
        session = ack.pop("_session", None)
        if session is None:
            session = self.manager.get(device_id)
        conn.session = session
        conn.device_id = device_id
        conn.authed = True
        try:
            await conn.send_json(protocol.HELLO_ACK, ack)
        except (ConnectionError, OSError):
            return False
        logger.info(
            "device %s authenticated boot_id=%s",
            device_id,
            hello.get("boot_id"),
        )
        if session is not None:
            await self.manager.post_hello(session)
        return True

    # ------------------------------------------------------------------ #
    async def _dispatch(self, conn: DeviceConnection, frame: protocol.Frame) -> None:
        session = conn.session
        if session is None:
            return
        if session.conn is not conn:
            # A hot takeover already replaced this transport; stale frames must
            # never mutate the live session.
            await conn.close(reason="replaced")
            return
        now = self.manager.now_ms()
        session.note_frame(frame.seq, now)
        try:
            if frame.type == protocol.PING:
                await conn.send_pong(frame.seq, frame.tick_ms)
                return
            if frame.type == protocol.ECG_LIVE:
                data = protocol.decode_ecg_live(frame.payload)
                await self.manager.handle_live(session, data, frame)
                return
            if frame.type == protocol.ECG_BACKFILL:
                batch_id = None
                try:
                    data = protocol.decode_ecg_backfill(frame.payload)
                    batch_id = int(data.get("batch_id") or 0)
                    # handle_backfill commits ecg_blocks + vitals before
                    # returning; only then may the device release SDRAM.
                    await self.manager.handle_backfill(session, data, frame)
                    await conn.send_json(
                        protocol.BACKFILL_ACK, {"batch_id": batch_id, "ok": True}
                    )
                except protocol.ProtocolError:
                    logger.warning(
                        "invalid ECG_BACKFILL payload from %s", session.device_id
                    )
                    if batch_id is not None:
                        await conn.send_json(
                            protocol.BACKFILL_ACK, {"batch_id": batch_id, "ok": False}
                        )
                return
            if frame.type == protocol.TELEMETRY:
                await self.manager.handle_telemetry(session, frame.json, frame)
                return
            if frame.type == protocol.EVENT:
                await self.manager.handle_event(session, frame.json, frame)
                return
            if frame.type == protocol.CMD_ACK:
                await self.manager.handle_cmd_ack(session, frame.json)
                return
            if frame.type == protocol.HELLO:
                # Re-HELLO on the same connection: refresh session state.
                hello = frame.json
                if hello.get("id") != session.device_id:
                    await conn.close(reason="HELLO device changed")
                    return
                ack = await self.manager.attach(conn, hello, frame.tick_ms)
                ack.pop("_session", None)
                await conn.send_json(protocol.HELLO_ACK, ack)
                await self.manager.post_hello(session)
                return
            # Cloud-only frame types received from a device: ignore.
        except protocol.ProtocolError as exc:
            logger.warning("protocol error from %s: %s", session.device_id, exc)
        except (ConnectionError, OSError):
            raise
        except Exception:  # pragma: no cover - a bad frame must not kill the link
            logger.exception("failed to handle %s from %s", frame.type_name, session.device_id)
