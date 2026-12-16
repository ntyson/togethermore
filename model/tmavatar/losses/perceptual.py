"""Multi-scale VGG19 perceptual loss (the workhorse reconstruction loss for face reenactment)."""

from __future__ import annotations

import warnings

import torch
import torch.nn as nn
import torch.nn.functional as F


class VGGPerceptual(nn.Module):
    LAYERS = (1, 6, 11, 20, 29)  # relu1_1, relu2_1, relu3_1, relu4_1, relu5_1
    WEIGHTS = (1 / 32, 1 / 16, 1 / 8, 1 / 4, 1.0)

    def __init__(self, pretrained: bool = True, scales: tuple[float, ...] = (1.0, 0.5, 0.25)):
        super().__init__()
        import torchvision

        weights = None
        if pretrained:
            try:
                weights = torchvision.models.VGG19_Weights.IMAGENET1K_V1
                vgg = torchvision.models.vgg19(weights=weights)
            except Exception as err:  # offline: fall back to random features (still a useful, if weaker, loss)
                warnings.warn(f"VGG19 ImageNet weights unavailable ({err}); perceptual loss uses random features.")
                vgg = torchvision.models.vgg19(weights=None)
        else:
            vgg = torchvision.models.vgg19(weights=None)
        self.features = vgg.features[: self.LAYERS[-1] + 1].eval()
        for p in self.features.parameters():
            p.requires_grad_(False)
        self.scales = scales
        self.register_buffer("mean", torch.tensor([0.485, 0.456, 0.406]).view(1, 3, 1, 1), persistent=False)
        self.register_buffer("std", torch.tensor([0.229, 0.224, 0.225]).view(1, 3, 1, 1), persistent=False)

    def train(self, mode: bool = True):
        super().train(mode)
        self.features.eval()
        return self

    def _feats(self, x):
        x = (x - self.mean) / self.std
        out = []
        for i, layer in enumerate(self.features):
            x = layer(x)
            if i in self.LAYERS:
                out.append(x)
        return out

    def forward(self, pred: torch.Tensor, target: torch.Tensor) -> torch.Tensor:
        loss = pred.new_zeros(())
        for s in self.scales:
            p = pred if s == 1.0 else F.interpolate(pred, scale_factor=s, mode="bilinear", align_corners=False, antialias=True)
            t = target if s == 1.0 else F.interpolate(target, scale_factor=s, mode="bilinear", align_corners=False, antialias=True)
            if p.shape[-1] < 32:
                continue
            fp, ft = self._feats(p), self._feats(t.detach())
            for w, a, b in zip(self.WEIGHTS, fp, ft):
                loss = loss + w * (a - b).abs().mean()
        return loss
