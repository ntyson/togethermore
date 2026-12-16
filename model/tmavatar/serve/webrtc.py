"""WebRTC transport (aiortc): the production path. Video is VP8/H.264 with congestion control, audio is Opus, and
both tracks are stamped from the same frame index so the browser keeps them in lip sync. Speech audio and control
messages come in over a data channel using the same binary/JSON messages as the WebSocket transport."""

from __future__ import annotations

import asyncio
import fractions
import json
import logging

import numpy as np
from aiortc import MediaStreamTrack, RTCPeerConnection, RTCSessionDescription
from av import AudioFrame, VideoFrame
from fastapi import HTTPException, Request

log = logging.getLogger("tmavatar.webrtc")


def _put_latest(q: asyncio.Queue, item) -> None:
    if q.full():
        try:
            q.get_nowait()
        except asyncio.QueueEmpty:
            pass
    q.put_nowait(item)


class AvatarVideoTrack(MediaStreamTrack):
    kind = "video"

    def __init__(self, q: asyncio.Queue, fps: int):
        super().__init__()
        self.q, self.ticks = q, 90000 // fps

    async def recv(self):
        idx, rgb = await self.q.get()
        f = VideoFrame.from_ndarray(rgb, format="rgb24")
        f.pts, f.time_base = idx * self.ticks, fractions.Fraction(1, 90000)
        return f


class AvatarAudioTrack(MediaStreamTrack):
    kind = "audio"

    def __init__(self, q: asyncio.Queue, sample_rate: int):
        super().__init__()
        self.q, self.sr = q, sample_rate

    async def recv(self):
        pts, pcm = await self.q.get()
        f = AudioFrame(format="s16", layout="mono", samples=len(pcm))
        f.planes[0].update(pcm.tobytes())
        f.sample_rate, f.pts, f.time_base = self.sr, pts, fractions.Fraction(1, self.sr)
        return f


def add_webrtc_routes(app, cfg, entry_for, handle_input, sessions, shutdown_hooks):
    from .server import Pacer

    peers: set[RTCPeerConnection] = set()
    spf = cfg.audio.samples_per_frame
    half = spf // 2  # two 20 ms audio packets per 40 ms video frame

    @app.post("/v1/sessions/{sid}/webrtc")
    async def webrtc_offer(sid: str, request: Request):
        body = await request.json()
        e = entry_for(sid, body.get("token"))
        if e.connected:
            raise HTTPException(409, "session already connected")
        e.connected = True
        sess = e.session.start()
        pc = RTCPeerConnection()
        peers.add(pc)
        vq: asyncio.Queue = asyncio.Queue(maxsize=8)
        aq: asyncio.Queue = asyncio.Queue(maxsize=16)
        pc.addTrack(AvatarVideoTrack(vq, cfg.audio.fps))
        pc.addTrack(AvatarAudioTrack(aq, cfg.audio.sample_rate))
        channel = {"dc": None}
        pump_task: dict[str, asyncio.Task | None] = {"t": None}

        async def shutdown():
            if pump_task["t"]:
                pump_task["t"].cancel()
            sess.close()
            sessions.pop(sid, None)
            peers.discard(pc)
            await pc.close()

        @pc.on("datachannel")
        def on_datachannel(dc):
            channel["dc"] = dc

            @dc.on("message")
            def on_message(m):
                keep = handle_input(e, m if isinstance(m, bytes) else None, m if isinstance(m, str) else None)
                if not keep:
                    asyncio.ensure_future(shutdown())

        @pc.on("connectionstatechange")
        async def on_state():
            if pc.connectionState in ("failed", "closed", "disconnected"):
                await shutdown()

        async def pump():
            speaking = False
            async for fr in Pacer(sess, cfg.audio.fps).frames():
                _put_latest(vq, (fr.index, fr.rgb))
                pcm = (np.clip(fr.audio, -1, 1) * 32767).astype("<i2")
                _put_latest(aq, (fr.index * spf, pcm[:half]))
                _put_latest(aq, (fr.index * spf + half, pcm[half:]))
                dc = channel["dc"]
                if fr.speaking != speaking and dc is not None and dc.readyState == "open":
                    speaking = fr.speaking
                    dc.send(json.dumps({"type": "speaking" if speaking else "silent", "frame": fr.index}))

        await pc.setRemoteDescription(RTCSessionDescription(sdp=body["sdp"], type=body["type"]))
        await pc.setLocalDescription(await pc.createAnswer())
        pump_task["t"] = asyncio.create_task(pump())
        return {"sdp": pc.localDescription.sdp, "type": pc.localDescription.type}

    async def close_peers():
        await asyncio.gather(*(pc.close() for pc in list(peers)), return_exceptions=True)

    shutdown_hooks.append(close_peers)
