import numpy as np
import torch
import torch.nn.functional as F

from tmavatar.data.preprocess import rotation_to_euler
from tmavatar.losses.geometry import apply_affine, equivariance_loss, random_affine
from tmavatar.render.discriminator import MultiScaleDiscriminator
from tmavatar.render.geometry import euler_to_rotation, make_grid_3d, transform_keypoints
from tmavatar.render.renderer import FaceRenderer
from tmavatar.train.train_renderer import DEFAULT_WEIGHTS, DiscriminatorLoss, GeneratorLoss


def test_rotation_roundtrip():
    pose = torch.tensor([[10.0, -25.0, 7.0], [-30.0, 40.0, -12.0]])
    r = euler_to_rotation(pose)
    assert torch.allclose(r @ r.transpose(1, 2), torch.eye(3).expand(2, 3, 3), atol=1e-5)
    for i in range(2):
        assert np.allclose(rotation_to_euler(r[i].numpy()), pose[i].numpy(), atol=1e-3)


def test_neutral_transform_is_identity():
    kp = torch.rand(2, 10, 3) * 2 - 1
    out = transform_keypoints(kp, torch.zeros(2, 3), torch.zeros(2, 2), torch.ones(2, 1), torch.zeros(2, 10, 3))
    assert torch.allclose(out, kp)


def test_identity_grid_reproduces_volume():
    vol = torch.randn(1, 3, 4, 8, 8)
    grid = make_grid_3d(4, 8, 8)[None]
    assert torch.allclose(F.grid_sample(vol, grid, align_corners=False), vol, atol=1e-5)


def test_equivariance_loss_zero_for_consistent_keypoints():
    theta = random_affine(3, "cpu")
    kp_w = torch.rand(3, 5, 3) * 2 - 1
    kp = torch.cat([kp_w[..., :2] @ theta[:, :, :2].transpose(1, 2) + theta[:, None, :, 2], kp_w[..., 2:]], -1)
    assert equivariance_loss(kp, kp_w, theta) < 1e-6


def test_affine_warp_shape():
    img = torch.rand(2, 3, 32, 32)
    assert apply_affine(img, random_affine(2, "cpu")).shape == img.shape


def test_renderer_shapes_and_range(tiny_cfg):
    r = FaceRenderer(tiny_cfg.renderer).eval()
    x = torch.rand(3, 3, 64, 64)
    with torch.no_grad():
        out, src, drv, aux = r(x, x.flip(0))
    assert out.shape == (3, 3, tiny_cfg.renderer.output_size, tiny_cfg.renderer.output_size)
    assert 0 <= out.min() and out.max() <= 1
    assert aux["flow"].shape[-1] == 3


def test_generator_step_trains_every_renderer_module(tiny_cfg):
    torch.manual_seed(0)
    r = FaceRenderer(tiny_cfg.renderer)
    disc = MultiScaleDiscriminator(base=16)
    b = 3
    batch = {
        "source": torch.rand(b, 3, 64, 64), "driving": torch.rand(b, 3, 64, 64), "target": torch.rand(b, 3, 64, 64),
        "mouth_box": torch.tensor([[0.3, 0.6, 0.7, 0.9]] * b), "mouth_box_valid": torch.ones(b),
        "eye_box": torch.tensor([[0.2, 0.3, 0.8, 0.5]] * b), "eye_box_valid": torch.ones(b),
        "pose": torch.randn(b, 3) * 10, "pose_valid": torch.ones(b),
    }
    loss, logs, out, fakes = GeneratorLoss(r, None, DEFAULT_WEIGHTS)(batch, disc, use_gan=True, cross_id=True)
    loss.backward()
    for name in ("appearance", "motion", "dense_motion", "generator"):
        grads = [p.grad for p in getattr(r, name).parameters() if p.grad is not None]
        assert grads and any(g.abs().sum() > 0 for g in grads), name
    assert len(fakes) == 2 and "cycle" in logs
    ld = DiscriminatorLoss(disc)(batch["target"], [f.detach() for f in fakes])
    ld.backward()
    assert all(p.grad is not None for p in disc.parameters())
