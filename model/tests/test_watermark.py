import io

import numpy as np
from PIL import Image

from tmavatar.runtime.watermark import Watermarker


def _jpeg(a, q=75):
    b = io.BytesIO()
    Image.fromarray(a).save(b, format="JPEG", quality=q)
    return np.asarray(Image.open(b))


def test_watermark_survives_jpeg_and_is_invisible():
    rng = np.random.default_rng(0)
    y, x = np.mgrid[0:512, 0:512]
    img = np.stack([128 + 60 * np.sin(x / 40.0), 120 + 50 * np.cos(y / 33.0), 100 + 30 * np.sin((x + y) / 50.0)], -1)
    img = np.clip(img + rng.normal(0, 4, img.shape), 0, 255).astype(np.uint8)
    wm = Watermarker(key=1234)
    marked = wm.apply(img)
    assert np.abs(marked.astype(int) - img.astype(int)).max() <= 2
    assert wm.detect(_jpeg(marked)) > 8
    assert abs(wm.detect(_jpeg(img))) < 4
    assert abs(Watermarker(key=999).detect(_jpeg(marked))) < 4
