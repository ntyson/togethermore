"""Hinge GAN losses and feature matching for multi-scale discriminators."""

from __future__ import annotations

import torch
import torch.nn.functional as F


def d_hinge(real_outs, fake_outs) -> torch.Tensor:
    loss = 0.0
    for (r, _), (f, _) in zip(real_outs, fake_outs):
        loss = loss + F.relu(1 - r).mean() + F.relu(1 + f).mean()
    return loss / len(real_outs)


def g_hinge(fake_outs) -> torch.Tensor:
    return sum(-f.mean() for f, _ in fake_outs) / len(fake_outs)


def feature_matching(real_outs, fake_outs) -> torch.Tensor:
    loss, n = 0.0, 0
    for (_, rf), (_, ff) in zip(real_outs, fake_outs):
        for a, b in zip(rf, ff):
            loss = loss + (a.detach() - b).abs().mean()
            n += 1
    return loss / max(n, 1)


def r1_penalty(real_logits: torch.Tensor, real_img: torch.Tensor) -> torch.Tensor:
    (grad,) = torch.autograd.grad(real_logits.sum(), real_img, create_graph=True)
    return grad.pow(2).flatten(1).sum(1).mean()
