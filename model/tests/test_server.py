import io
import struct

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from tmavatar.serve.server import create_app, decode_frame_packet


@pytest.fixture()
def client(engine, tmp_path, synth_clip):
    app = create_app(engine, tmp_path, api_key="secret", max_sessions=2)
    return TestClient(app)


def _photo(synth_clip):
    b = io.BytesIO()
    Image.fromarray(synth_clip["frames"][0]).save(b, format="PNG")
    return b.getvalue()


H = {"Authorization": "Bearer secret"}


def test_api_key_required(client, synth_clip):
    assert client.post("/v1/identities", files={"photo": ("p.png", _photo(synth_clip))}).status_code == 401


def test_identity_session_and_stream(client, synth_clip, engine):
    r = client.post("/v1/identities", files={"photo": ("p.png", _photo(synth_clip))}, headers=H)
    assert r.status_code == 200, r.text
    iid = r.json()["id"]
    assert client.get(f"/v1/identities/{iid}/portrait.jpg", headers=H).status_code == 200
    s = client.post("/v1/sessions", json={"identity_id": iid, "options": {"emotion": "happy", "bogus": 1}}, headers=H).json()
    assert s["fps"] == 25 and s["options"]["emotion"] == "happy"

    with pytest.raises(Exception):
        with client.websocket_connect(f"{s['ws_path']}?token=wrong") as ws:
            ws.receive_json()

    with client.websocket_connect(f"{s['ws_path']}?token={s['session_token']}") as ws:
        assert ws.receive_json()["type"] == "ready"
        t = np.arange(16000) / 16000
        pcm = (0.3 * np.sin(2 * np.pi * 200 * t) * 32767).astype("<i2").tobytes()
        ws.send_bytes(b"\x01" + pcm)
        seen, speaking = [], False
        while len(seen) < 15:
            m = ws.receive()
            if m.get("bytes"):
                idx, spk, audio, jpg = decode_frame_packet(m["bytes"])
                assert len(audio) == 1280
                assert Image.open(io.BytesIO(jpg)).size == (engine.cfg.renderer.output_size,) * 2
                seen.append(idx)
                speaking |= spk
            elif m.get("text") and '"speaking"' in m["text"]:
                speaking = True
        assert seen == list(range(seen[0], seen[0] + 15)) and speaking
        ws.send_text('{"type": "clear"}')
        ws.send_text('{"type": "close"}')


def test_capacity_limit(client, synth_clip):
    iid = client.post("/v1/identities", files={"photo": ("p.png", _photo(synth_clip))}, headers=H).json()["id"]
    codes = [client.post("/v1/sessions", json={"identity_id": iid}, headers=H).status_code for _ in range(3)]
    assert codes == [200, 200, 503]


def test_delete_identity(client, synth_clip):
    iid = client.post("/v1/identities", files={"photo": ("p.png", _photo(synth_clip))}, headers=H).json()["id"]
    assert client.delete(f"/v1/identities/{iid}", headers=H).json()["ok"]
    assert client.get(f"/v1/identities/{iid}", headers=H).status_code == 404


def test_packet_format():
    from tmavatar.serve.server import encode_frame_packet

    pkt = encode_frame_packet(7, True, b"\x01\x00" * 640, b"JPEG")
    assert decode_frame_packet(pkt) == (7, True, b"\x01\x00" * 640, b"JPEG")
    assert struct.unpack_from("<B", pkt)[0] == 0x10
