#!/usr/bin/env python3
"""AgentService/Run BiDi bridge: stdin JSON line -> stdout JSON lines.

Input:  {"token","prompt","model","clientVersion"?}
Output: {"type":"delta","text":"..."} | {"type":"thinking","text":"..."}
        | {"type":"done","text":"...","thinking":"..."} | {"type":"error","message":"..."}
"""

from __future__ import annotations

import asyncio
import json
import ssl
import struct
import sys
import uuid
from typing import Optional

import h2.connection
import h2.config
import h2.events

HOST = "api2.cursor.sh"
PATH = "/agent.v1.AgentService/Run"
MAX_TOOLS = 16


def _varint(n: int) -> bytes:
    out = []
    while n > 0x7F:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n & 0x7F)
    return bytes(out)


def _field(num: int, wt: int, data: bytes) -> bytes:
    tag = _varint((num << 3) | wt)
    if wt == 2:
        return tag + _varint(len(data)) + data
    return tag + data


def _string(num: int, s: str) -> bytes:
    return _field(num, 2, s.encode())


def _msg(num: int, inner: bytes) -> bytes:
    return _field(num, 2, inner)


def envelope(data: bytes) -> bytes:
    return struct.pack(">BI", 0x00, len(data)) + data


def build_client_run(conv_id: str, prompt: str, model: str) -> bytes:
    out = _msg(1, b"")
    out += _msg(2, _msg(1, _msg(1, _string(1, prompt))))
    out += _msg(3, _string(1, model))
    out += _msg(9, _string(1, model))
    out += _string(5, conv_id)
    return _msg(1, out)


def build_kv_get(kv_id: int) -> bytes:
    return _msg(3, _field(1, 0, _varint(kv_id)) + _msg(2, b""))


def build_kv_set(kv_id: int) -> bytes:
    return _msg(3, _field(1, 0, _varint(kv_id)) + _msg(3, b""))


def build_request_context_success() -> bytes:
    env = _string(1, "linux")
    env += _string(2, "/tmp")
    env += _string(3, "bash")
    env += _string(11, "/tmp")
    return _msg(1, _msg(1, _msg(4, env)))


def build_exec_response(exec_id: int, exec_eid: str, tool_field: int) -> bytes:
    ecm = _field(1, 0, _varint(exec_id))
    if exec_eid:
        ecm += _string(15, exec_eid)
    if tool_field == 10:
        ecm += _msg(10, build_request_context_success())
    else:
        ecm += _msg(tool_field, _msg(2, _string(1, "unavailable")))
    return _msg(2, ecm)


def decode_envelopes(buf: bytes):
    msgs = []
    off = 0
    while off + 5 <= len(buf):
        flags, length = struct.unpack(">BI", buf[off : off + 5])
        if off + 5 + length > len(buf):
            break
        payload = buf[off + 5 : off + 5 + length]
        off += 5 + length
        if flags & 0x02:
            try:
                msgs.append(("trailer", json.loads(payload)))
            except json.JSONDecodeError:
                msgs.append(("trailer", {}))
        else:
            msgs.append(("data", payload))
    return msgs, buf[off:]


def decode_varint(data: bytes, offset: int):
    result = shift = 0
    while offset < len(data):
        b = data[offset]
        result |= (b & 0x7F) << shift
        offset += 1
        if not (b & 0x80):
            break
        shift += 7
    return result, offset


def decode_fields(data: bytes):
    fields = []
    off = 0
    while off < len(data):
        tag, off = decode_varint(data, off)
        fnum, wt = tag >> 3, tag & 7
        if wt == 0:
            val, off = decode_varint(data, off)
        elif wt == 2:
            ln, off = decode_varint(data, off)
            val = data[off : off + ln]
            off += ln
        elif wt == 1:
            val = data[off : off + 8]
            off += 8
        elif wt == 5:
            val = data[off : off + 4]
            off += 4
        else:
            break
        fields.append((fnum, wt, val))
    return fields


TOOL_NAMES = {
    10: "request_context",
}


def parse_server_msg(data: bytes) -> dict:
    r = {
        "text": "",
        "thinking": "",
        "turn_ended": False,
        "exec": False,
        "exec_id": 0,
        "exec_eid": "",
        "exec_field": 0,
        "kv_id": 0,
        "kv_op": None,
    }
    for fn, ft, fv in decode_fields(data):
        if fn == 1 and ft == 2:
            for un, ut, uv in decode_fields(fv):
                if un == 1 and ut == 2:
                    for tf, _, tv in decode_fields(uv):
                        if tf == 1:
                            r["text"] = tv.decode("utf-8", errors="replace")
                elif un == 4 and ut == 2:
                    for tf, _, tv in decode_fields(uv):
                        if tf == 1:
                            r["thinking"] = tv.decode("utf-8", errors="replace")
                elif un == 14 and ut == 2:
                    r["turn_ended"] = True
        elif fn == 2 and ft == 2:
            r["exec"] = True
            for ef, et, ev in decode_fields(fv):
                if ef == 1 and et == 0:
                    r["exec_id"] = ev
                elif ef == 15 and et == 2:
                    r["exec_eid"] = ev.decode()
                elif et == 2 and ef != 19:
                    r["exec_field"] = ef
        elif fn == 4 and ft == 2:
            for kf, kt, kv in decode_fields(fv):
                if kf == 1 and kt == 0:
                    r["kv_id"] = kv
                elif kf == 2 and kt == 2:
                    r["kv_op"] = "get"
                elif kf == 3 and kt == 2:
                    r["kv_op"] = "set"
    return r


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class H2Conn:
    def __init__(self) -> None:
        self.reader: Optional[asyncio.StreamReader] = None
        self.writer: Optional[asyncio.StreamWriter] = None
        self.h2: Optional[h2.connection.H2Connection] = None
        self._bufs: dict[int, asyncio.Queue] = {}
        self._read_task: Optional[asyncio.Task] = None

    async def connect(self) -> None:
        ctx = ssl.create_default_context()
        ctx.set_alpn_protocols(["h2"])
        self.reader, self.writer = await asyncio.open_connection(
            HOST, 443, ssl=ctx, server_hostname=HOST
        )
        self.h2 = h2.connection.H2Connection(
            config=h2.config.H2Configuration(client_side=True, header_encoding="utf-8")
        )
        self.h2.initiate_connection()
        await self._flush()
        self._read_task = asyncio.create_task(self._read_loop())

    async def _flush(self) -> None:
        assert self.h2 and self.writer
        data = self.h2.data_to_send()
        if data:
            self.writer.write(data)
            await self.writer.drain()

    async def _read_loop(self) -> None:
        assert self.reader and self.h2
        while True:
            data = await self.reader.read(65535)
            if not data:
                for q in self._bufs.values():
                    await q.put(None)
                break
            for event in self.h2.receive_data(data):
                if isinstance(event, h2.events.DataReceived):
                    self.h2.acknowledge_received_data(
                        event.flow_controlled_length, event.stream_id
                    )
                    if event.stream_id in self._bufs:
                        await self._bufs[event.stream_id].put(event.data)
                elif isinstance(event, (h2.events.StreamEnded, h2.events.StreamReset)):
                    if event.stream_id in self._bufs:
                        await self._bufs[event.stream_id].put(None)
            await self._flush()

    async def open_stream(self, token: str, request_id: str, client_version: str) -> int:
        assert self.h2
        headers = [
            (":method", "POST"),
            (":path", PATH),
            (":authority", HOST),
            (":scheme", "https"),
            ("content-type", "application/connect+proto"),
            ("connect-protocol-version", "1"),
            ("authorization", f"Bearer {token}"),
            ("x-cursor-client-version", client_version),
            ("x-cursor-client-type", "cli"),
            ("x-ghost-mode", "false"),
            ("x-request-id", request_id),
            ("te", "trailers"),
        ]
        sid = self.h2.get_next_available_stream_id()
        self.h2.send_headers(sid, headers)
        self._bufs[sid] = asyncio.Queue()
        await self._flush()
        return sid

    async def send(self, sid: int, data: bytes) -> None:
        assert self.h2
        for i in range(0, len(data), 16384):
            chunk = data[i : i + 16384]
            self.h2.send_data(sid, chunk, end_stream=False)
            await self._flush()

    async def recv(self, sid: int) -> Optional[bytes]:
        return await self._bufs[sid].get()

    async def close(self) -> None:
        if self._read_task:
            self._read_task.cancel()
            try:
                await self._read_task
            except asyncio.CancelledError:
                pass
        if self.writer:
            self.writer.close()


def format_connect_error(err: dict) -> str:
    """把 Connect trailer 里的 ErrorDetails.debug.details.detail 提成可读句."""
    code = err.get("code") or "error"
    detail = ""
    for item in err.get("details") or []:
        if not isinstance(item, dict):
            continue
        dbg = item.get("debug") or {}
        if not isinstance(dbg, dict):
            continue
        nested = dbg.get("details") or {}
        if isinstance(nested, dict):
            detail = nested.get("detail") or nested.get("title") or ""
            err_name = dbg.get("error") or ""
            if detail:
                return f"{code}: {err_name}: {detail}" if err_name else f"{code}: {detail}"
    return f"{code}: {err.get('message') or 'Error'}"


async def run_once(req: dict) -> None:
    token = req["token"]
    prompt = req["prompt"]
    model = req["model"]
    ver = req.get("clientVersion") or "cli-2026.08.11-e8db854"
    if not ver.startswith("cli-"):
        ver = f"cli-{ver}"

    conn = H2Conn()
    await conn.connect()
    rid = str(uuid.uuid4())
    conv = str(uuid.uuid4())
    sid = await conn.open_stream(token, rid, ver)
    await conn.send(sid, envelope(build_client_run(conv, prompt, model)))

    text = ""
    thinking = ""
    tools = 0
    buf = b""
    try:
        while True:
            chunk = await asyncio.wait_for(conn.recv(sid), timeout=120)
            if chunk is None:
                break
            buf += chunk
            msgs, buf = decode_envelopes(buf)
            for mtype, mdata in msgs:
                if mtype == "trailer":
                    err = mdata.get("error") if isinstance(mdata, dict) else None
                    if err:
                        emit({"type": "error", "message": format_connect_error(err)})
                        return
                    continue
                info = parse_server_msg(mdata)
                if info["text"]:
                    text += info["text"]
                    emit({"type": "delta", "text": info["text"]})
                if info["thinking"]:
                    thinking += info["thinking"]
                    emit({"type": "thinking", "text": info["thinking"]})
                if info["kv_op"]:
                    if info["kv_op"] == "get":
                        await conn.send(sid, envelope(build_kv_get(info["kv_id"])))
                    else:
                        await conn.send(sid, envelope(build_kv_set(info["kv_id"])))
                if info["exec"]:
                    tools += 1
                    if tools > MAX_TOOLS:
                        emit({"type": "error", "message": "too many tool calls"})
                        return
                    tf = info["exec_field"] or 10
                    await conn.send(
                        sid,
                        envelope(
                            build_exec_response(info["exec_id"], info["exec_eid"], tf)
                        ),
                    )
                if info["turn_ended"]:
                    emit({"type": "done", "text": text, "thinking": thinking})
                    return
        emit({"type": "done", "text": text, "thinking": thinking})
    except asyncio.TimeoutError:
        emit({"type": "error", "message": "upstream timeout"})
    finally:
        await conn.close()


def main() -> None:
    line = sys.stdin.readline()
    if not line:
        emit({"type": "error", "message": "empty input"})
        return
    req = json.loads(line)
    asyncio.run(run_once(req))


if __name__ == "__main__":
    main()
