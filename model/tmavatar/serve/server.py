"""Avatar server: REST for identities and sessions, live streaming over WebSocket or WebRTC.

    TMAVATAR_RENDERER=runs/renderer.pt TMAVATAR_ANIMATOR=runs/animator.pt TMAVATAR_API_KEY=... \
        python -m tmavatar.serve.server --port 8000

Auth mirrors what the app already does with Simli: the app server holds the API key and asks for a short-lived
session token; the browser connects with that token only. See docs/INTEGRATION.md for the wire protocol.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import base64
import hashlib
import hmac
import io
import json
import logging
import os
import secrets
import shutil
import struct
import time
import uuid
from dataclasses import asdict, fields
from pathlib import Path

import numpy as np
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from PIL import Image

from ..runtime.engine import AvatarEngine
from ..runtime.identity import Identity
from ..runtime.session import SessionOptions, StreamingSession

log = logging.getLogger("tmavatar.serve")
CLIENT_DIR = Path(__file__).resolve().parents[2] / "client"

MSG_SPEECH = 0x01
MSG_PARTNER = 0x02
MSG_FRAME = 0x10


def encode_frame_packet(index: int, speaking: bool, pcm16: bytes, jpeg: bytes) -> bytes:
    """[u8 0x10][u32 frame index][u8 flags][u16 n_samples][n_samples x i16 PCM][JPEG]"""
    return struct.pack("<BIBH", MSG_FRAME, index, 1 if speaking else 0, len(pcm16) // 2) + pcm16 + jpeg


def decode_frame_packet(buf: bytes) -> tuple[int, bool, bytes, bytes]:
    _, idx, flags, n = struct.unpack_from("<BIBH", buf)
    off = 8
    return idx, bool(flags & 1), buf[off : off + 2 * n], buf[off + 2 * n :]


def jpeg(rgb: np.ndarray, quality: int) -> bytes:
    bio = io.BytesIO()
    Image.fromarray(rgb).save(bio, format="JPEG", quality=quality)
    return bio.getvalue()


def decode_video_frames(data: bytes, fps: int = 25, max_frames: int = 750) -> list[np.ndarray]:
    """Decode an uploaded capture video (webm/mp4) at ~fps."""
    import av

    frames, next_t = [], 0.0
    with av.open(io.BytesIO(data)) as c:
        for fr in c.decode(video=0):
            t = float(fr.time or 0.0)
            if t + 1e-6 < next_t:
                continue
            frames.append(fr.to_ndarray(format="rgb24"))
            next_t += 1.0 / fps
            if len(frames) >= max_frames:
                break
    return frames


class Tokens:
    def __init__(self, secret: bytes):
        self.secret = secret

    def issue(self, session_id: str, ttl: int) -> tuple[str, int]:
        exp = int(time.time()) + ttl
        msg = f"{session_id}.{exp}".encode()
        sig = base64.urlsafe_b64encode(hmac.new(self.secret, msg, hashlib.sha256).digest()).decode().rstrip("=")
        return f"{session_id}.{exp}.{sig}", exp

    def verify(self, token: str, session_id: str) -> bool:
        try:
            sid, exp, sig = token.split(".")
        except ValueError:
            return False
        good = base64.urlsafe_b64encode(hmac.new(self.secret, f"{sid}.{exp}".encode(), hashlib.sha256).digest()).decode().rstrip("=")
        return hmac.compare_digest(sig, good) and sid == session_id and int(exp) >= time.time()


class SessionEntry:
    def __init__(self, session: StreamingSession, identity_id: str, max_seconds: int, idle_seconds: int):
        self.session = session
        self.identity_id = identity_id
        self.created = time.time()
        self.max_seconds = max_seconds
        self.idle_seconds = idle_seconds
        self.connected = False
        self.last_seen = time.time()


class Pacer:
    """Reads frames from a session at real-time pace (25 fps). The transport sends what it yields."""

    def __init__(self, session: StreamingSession, fps: int, lead: float = 0.04):
        self.session, self.period, self.lead = session, 1.0 / fps, lead

    async def frames(self):
        loop = asyncio.get_running_loop()
        t0 = time.monotonic()
        k = 0
        while not self.session.closed:
            delay = t0 + k * self.period - self.lead - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)
            frame = await loop.run_in_executor(None, self.session.read_frame, 0.5)
            if frame is None:  # underrun: hold the clock (video and audio stall together, never drift)
                t0 += self.period
                continue
            yield frame
            k += 1


def create_app(engine: AvatarEngine, data_dir: str | Path, api_key: str | None, max_sessions: int = 8, jpeg_quality: int = 80) -> FastAPI:
    data_dir = Path(data_dir)
    (data_dir / "identities").mkdir(parents=True, exist_ok=True)
    tokens = Tokens(os.environ.get("TMAVATAR_TOKEN_SECRET", "").encode() or secrets.token_bytes(32))
    sessions: dict[str, SessionEntry] = {}
    identities: dict[str, Identity] = {}
    shutdown_hooks = []

    @contextlib.asynccontextmanager
    async def lifespan(_app):
        yield
        for hook in shutdown_hooks:
            await hook()
        for e in list(sessions.values()):
            e.session.close()

    app = FastAPI(title="TogetherMore Avatar", version="0.1.0", lifespan=lifespan)
    cfg = engine.cfg

    def require_key(request: Request):
        if not api_key:
            return
        auth = request.headers.get("authorization", "")
        given = auth[7:] if auth.lower().startswith("bearer ") else request.headers.get("x-api-key", "")
        if not hmac.compare_digest(given.encode(), api_key.encode()):
            raise HTTPException(401, "invalid API key")

    def identity_path(iid: str) -> Path:
        if not iid.isalnum():
            raise HTTPException(400, "bad identity id")
        return data_dir / "identities" / iid

    def get_identity(iid: str) -> Identity:
        if iid in identities:
            return identities[iid]
        p = identity_path(iid) / "identity.pt"
        if not p.exists():
            raise HTTPException(404, "identity not found")
        identities[iid] = engine.load_identity(p)
        return identities[iid]

    @app.get("/healthz")
    def healthz():
        return {"ok": True, "model": cfg.name, "device": str(engine.device), "sessions": len(sessions)}

    @app.post("/v1/identities", dependencies=[Depends(require_key)])
    async def create_identity(photo: UploadFile = File(...), video: UploadFile | None = File(None), identity_id: str | None = Form(None), already_cropped: bool = Form(False)):
        """Zero-shot avatar from one photo, ready immediately. An optional capture video adds the person's speaking
        style (no training)."""
        img_bytes = await photo.read()
        frames = None
        if video is not None:
            vb = await video.read()
            frames = await asyncio.get_running_loop().run_in_executor(None, decode_video_frames, vb, cfg.audio.fps)
        iid = identity_id or uuid.uuid4().hex
        t0 = time.perf_counter()
        ident = await asyncio.get_running_loop().run_in_executor(None, lambda: engine.create_identity(img_bytes, frames, identity_id=iid, already_cropped=already_cropped))
        d = identity_path(iid)
        d.mkdir(parents=True, exist_ok=True)
        ident.save(d / "identity.pt")
        Image.fromarray(ident.portrait).save(d / "portrait.jpg", quality=92)
        identities[iid] = ident
        return {"id": iid, "status": "ready", "has_style": ident.style_ref is not None, "ms": round((time.perf_counter() - t0) * 1000)}

    @app.get("/v1/identities/{iid}", dependencies=[Depends(require_key)])
    def identity_info(iid: str):
        ident = get_identity(iid)
        return {"id": iid, "status": "ready", "has_style": ident.style_ref is not None, "personalized": bool(ident.renderer_state)}

    @app.get("/v1/identities/{iid}/portrait.jpg", dependencies=[Depends(require_key)])
    def identity_portrait(iid: str):
        p = identity_path(iid) / "portrait.jpg"
        if not p.exists():
            raise HTTPException(404, "identity not found")
        return FileResponse(p, media_type="image/jpeg")

    @app.delete("/v1/identities/{iid}", dependencies=[Depends(require_key)])
    def delete_identity(iid: str):
        d = identity_path(iid)
        identities.pop(iid, None)
        for sid, e in list(sessions.items()):
            if e.identity_id == iid:
                e.session.close()
                sessions.pop(sid, None)
        if d.exists():
            shutil.rmtree(d)
        return {"ok": True}

    @app.post("/v1/sessions", dependencies=[Depends(require_key)])
    async def create_session(request: Request):
        body = await request.json()
        iid = body.get("identity_id")
        if not iid:
            raise HTTPException(400, "identity_id is required")
        ident = get_identity(iid)
        _reap()
        if len(sessions) >= max_sessions:
            raise HTTPException(503, "no capacity, try again shortly")
        allowed = {f.name for f in fields(SessionOptions)}
        opts = {k: v for k, v in (body.get("options") or {}).items() if k in allowed}
        sess = engine.new_session(ident, **opts)
        sid = uuid.uuid4().hex
        sessions[sid] = SessionEntry(sess, iid, int(body.get("max_session_seconds", 900)), int(body.get("max_idle_seconds", 180)))
        token, exp = tokens.issue(sid, int(body.get("token_ttl", 600)))
        return {
            "session_id": sid,
            "session_token": token,
            "expires_at": exp,
            "ws_path": f"/v1/sessions/{sid}/ws",
            "webrtc_path": f"/v1/sessions/{sid}/webrtc",
            "fps": cfg.audio.fps,
            "sample_rate": cfg.audio.sample_rate,
            "width": cfg.renderer.output_size,
            "height": cfg.renderer.output_size,
            "options": asdict(sess.opts),
        }

    @app.delete("/v1/sessions/{sid}", dependencies=[Depends(require_key)])
    def end_session(sid: str):
        e = sessions.pop(sid, None)
        if e:
            e.session.close()
        return {"ok": True}

    def _reap():
        now = time.time()
        for sid, e in list(sessions.items()):
            idle = (not e.connected and now - e.last_seen > 60) or now - e.last_seen > e.idle_seconds
            if e.session.closed or idle or now - e.created > e.max_seconds:
                e.session.close()
                sessions.pop(sid, None)

    def _entry_for(sid: str, token: str | None) -> SessionEntry:
        e = sessions.get(sid)
        if e is None or not token or not tokens.verify(token, sid):
            raise HTTPException(403, "invalid or expired session token")
        return e

    def handle_input(e: SessionEntry, data: bytes | None, text: str | None) -> bool:
        """Apply one client message. Returns False when the client asked to close."""
        e.last_seen = time.time()
        if data:
            kind, payload = data[0], data[1:]
            if kind == MSG_SPEECH:
                e.session.push_audio(payload)
            elif kind == MSG_PARTNER:
                e.session.push_partner_audio(payload)
        elif text:
            try:
                msg = json.loads(text)
            except ValueError:
                return True  # ignore malformed control messages rather than dropping the call
            if not isinstance(msg, dict):
                return True
            if msg.get("type") == "clear":
                e.session.clear()
            elif msg.get("type") == "close":
                return False
        return True

    @app.websocket("/v1/sessions/{sid}/ws")
    async def ws_stream(ws: WebSocket, sid: str, token: str | None = None):
        try:
            e = _entry_for(sid, token)
        except HTTPException:
            await ws.close(code=4403)
            return
        await ws.accept()
        e.connected = True
        sess = e.session.start()
        await ws.send_json({"type": "ready", "fps": cfg.audio.fps, "sample_rate": cfg.audio.sample_rate, "width": cfg.renderer.output_size, "height": cfg.renderer.output_size})

        async def sender():
            speaking = False
            last_stats = time.time()
            async for fr in Pacer(sess, cfg.audio.fps).frames():
                await ws.send_bytes(encode_frame_packet(fr.index, fr.speaking, fr.pcm16(), jpeg(fr.rgb, jpeg_quality)))
                if fr.speaking != speaking:
                    speaking = fr.speaking
                    await ws.send_json({"type": "speaking" if speaking else "silent", "frame": fr.index})
                if time.time() - last_stats > 5:
                    last_stats = time.time()
                    await ws.send_json({"type": "stats", **{k: round(v, 1) if isinstance(v, float) else v for k, v in sess.stats.items()}})
                if time.time() - e.created > e.max_seconds:
                    await ws.send_json({"type": "stop", "reason": "max_session_seconds"})
                    break

        async def receiver():
            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect":
                    return
                if not handle_input(e, msg.get("bytes"), msg.get("text")):
                    return

        tasks = [asyncio.create_task(sender()), asyncio.create_task(receiver())]
        try:
            done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for t in pending:
                t.cancel()
            for t in done:
                if t.exception() and not isinstance(t.exception(), WebSocketDisconnect):
                    log.exception("session %s failed", sid, exc_info=t.exception())
        finally:
            sess.close()
            sessions.pop(sid, None)
            try:
                await ws.close()
            except Exception:
                pass

    try:
        from .webrtc import add_webrtc_routes

        add_webrtc_routes(app, cfg, _entry_for, handle_input, sessions, shutdown_hooks)
    except ImportError:
        log.info("aiortc not installed: WebRTC transport disabled (WebSocket only)")

    @app.get("/")
    def demo():
        return FileResponse(CLIENT_DIR / "demo.html")

    @app.get("/client/{name}")
    def client_file(name: str):
        p = (CLIENT_DIR / name).resolve()
        if p.parent != CLIENT_DIR or not p.exists():
            raise HTTPException(404)
        return FileResponse(p, media_type="text/javascript" if name.endswith(".js") else None)

    return app


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--renderer", default=os.environ.get("TMAVATAR_RENDERER"))
    ap.add_argument("--animator", default=os.environ.get("TMAVATAR_ANIMATOR"))
    ap.add_argument("--data", default=os.environ.get("TMAVATAR_DATA", "./tmavatar-data"))
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")))
    ap.add_argument("--device", default=os.environ.get("TMAVATAR_DEVICE"))
    ap.add_argument("--max-sessions", type=int, default=int(os.environ.get("TMAVATAR_MAX_SESSIONS", "8")))
    args = ap.parse_args(argv)
    if not args.renderer or not args.animator:
        ap.error("--renderer and --animator (or TMAVATAR_RENDERER / TMAVATAR_ANIMATOR) are required")
    api_key = os.environ.get("TMAVATAR_API_KEY")
    if not api_key:
        print("WARNING: TMAVATAR_API_KEY is not set; the API is open (fine on localhost, not in production).")
    import uvicorn

    engine = AvatarEngine(args.renderer, args.animator, device=args.device)
    uvicorn.run(create_app(engine, args.data, api_key, args.max_sessions), host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
