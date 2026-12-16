"""TogetherMore Avatar (TMA): a real-time, one-shot, audio-driven talking-head model.

Two learned stages, one streaming runtime:

* Stage A, the **renderer** (``tmavatar.render``): turns one photo into a 3D appearance volume and renders it under
  any motion (head pose, implicit 3D keypoint deformations and a holistic expression latent).
* Stage B, the **animator** (``tmavatar.motion``): a block-causal flow-matching transformer that generates that motion
  from streaming speech audio, chunk by chunk, with a KV cache, so it runs live with ~150 ms of added latency.
* The **runtime** (``tmavatar.runtime``) and **server** (``tmavatar.serve``) stream lip-synced video and audio to the
  browser over WebSocket or WebRTC, with idle/listening behaviour and instant interruption.
"""

__version__ = "0.1.0"
