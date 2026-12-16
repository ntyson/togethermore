"""End-to-end WebRTC: real uvicorn server, aiortc client receiving the avatar's video and audio tracks."""

import asyncio
import io
import socket
import threading
import time

import numpy as np
import pytest
from PIL import Image

aiortc = pytest.importorskip("aiortc")
import httpx  # noqa: E402
import uvicorn  # noqa: E402

from tmavatar.serve.server import create_app  # noqa: E402


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


@pytest.fixture()
def server(engine, tmp_path):
    port = _free_port()
    srv = uvicorn.Server(uvicorn.Config(create_app(engine, tmp_path, api_key=None), host="127.0.0.1", port=port, log_level="warning"))
    th = threading.Thread(target=srv.run, daemon=True)
    th.start()
    for _ in range(100):
        if srv.started:
            break
        time.sleep(0.05)
    yield f"http://127.0.0.1:{port}"
    srv.should_exit = True
    th.join(timeout=5)


def test_webrtc_video_and_audio(server, synth_clip, engine):
    b = io.BytesIO()
    Image.fromarray(synth_clip["frames"][0]).save(b, format="PNG")
    iid = httpx.post(f"{server}/v1/identities", files={"photo": ("p.png", b.getvalue())}).json()["id"]
    s = httpx.post(f"{server}/v1/sessions", json={"identity_id": iid}).json()

    async def run():
        pc = aiortc.RTCPeerConnection()
        pc.addTransceiver("video", direction="recvonly")
        pc.addTransceiver("audio", direction="recvonly")
        dc = pc.createDataChannel("tm")
        tracks = {}
        pc.on("track", lambda t: tracks.__setitem__(t.kind, t))
        await pc.setLocalDescription(await pc.createOffer())
        async with httpx.AsyncClient() as c:
            ans = (await c.post(f"{server}{s['webrtc_path']}", json={"sdp": pc.localDescription.sdp, "type": pc.localDescription.type, "token": s["session_token"]})).json()
        await pc.setRemoteDescription(aiortc.RTCSessionDescription(**ans))
        for _ in range(100):
            if dc.readyState == "open" and "video" in tracks:
                break
            await asyncio.sleep(0.05)
        t = np.arange(16000) / 16000
        dc.send(b"\x01" + (0.3 * np.sin(2 * np.pi * 200 * t) * 32767).astype("<i2").tobytes())
        frames = [await asyncio.wait_for(tracks["video"].recv(), 10) for _ in range(8)]
        audio = [await asyncio.wait_for(tracks["audio"].recv(), 10) for _ in range(5)]
        await pc.close()
        return frames, audio

    frames, audio = asyncio.run(run())
    size = engine.cfg.renderer.output_size
    assert all(f.width == size and f.height == size for f in frames)
    assert audio[0].sample_rate in (16000, 48000)
