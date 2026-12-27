"""Single-fold MAMA-SYNTH U-Net++ inference for one 2D float image."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Optional

import numpy as np
import torch
import segmentation_models_pytorch as smp

MODEL_URL = "https://huggingface.co/VBoussot/mama-synth"
MODEL_SHA256 = "97656b1d61fbcb6ae57cde45d994579be129e94d0e425046a45a6198adf6f4a4"
MODEL_PATH = Path(__file__).resolve().parent / "models" / "CV_0.pt"
NORM_MEAN = 107.41193853581365
NORM_STD = 219.96180535228203
INPUT_SIZE = 512


def _verify_weight(path: Path) -> None:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != MODEL_SHA256:
        raise ValueError(f"CV_0.pt checksum mismatch at {path}")


class SingleFoldPredictor:
    """Load the published CV_0 fold and synthesize one preprocessed 2D slice."""

    def __init__(self, weights: Path | str = MODEL_PATH, device: Optional[str] = None):
        self.weights = Path(weights)
        if not self.weights.is_file():
            raise FileNotFoundError(
                f"Missing {self.weights}; run openl_remote/engine/download_weights.ps1"
            )
        _verify_weight(self.weights)
        self.device = torch.device(device or ("cuda:0" if torch.cuda.is_available() else "cpu"))
        self.model = smp.UnetPlusPlus(
            encoder_name="resnet34",
            encoder_weights=None,
            in_channels=1,
            classes=1,
            activation=None,
        )
        checkpoint = torch.load(self.weights, map_location="cpu", weights_only=False)
        try:
            state = checkpoint["Model"]["UNetpp"]
        except (KeyError, TypeError) as exc:
            raise ValueError("Checkpoint lacks checkpoint['Model']['UNetpp']") from exc
        cleaned = {
            (key[len("model.") :] if key.startswith("model.") else key): value
            for key, value in state.items()
        }
        self.model.load_state_dict(cleaned, strict=True)
        self.model.to(self.device).eval()

    @torch.inference_mode()
    def infer(self, image: np.ndarray) -> np.ndarray:
        """Return tanh output, float32, same HxW as an official preprocessed slice.

        `image` must already be in the official dataset z-score space and in the
        official orientation (preprocess.py rotates the extracted slice 90 deg CCW).
        The image is placed at the upper left of a 512x512 canvas padded with
        -1 on the bottom and right, then cropped back after inference.
        """
        array = np.asarray(image, dtype=np.float32)
        if array.ndim != 2 or not array.size:
            raise ValueError(f"Expected a non-empty 2D image, got shape {array.shape}")
        h, w = array.shape
        if h > INPUT_SIZE or w > INPUT_SIZE:
            raise ValueError(f"Input shape {array.shape} exceeds {INPUT_SIZE}x{INPUT_SIZE}")
        if not np.isfinite(array).all():
            raise ValueError("Input contains NaN or infinite values")
        # KonfAI's sliding crop anchors a short slice at the top-left and pads
        # only the trailing (bottom/right) edges with -1.
        top, left = 0, 0
        # Official small-slice inference pads with -1 in normalized space.
        padded = np.full((INPUT_SIZE, INPUT_SIZE), -1.0, dtype=np.float32)
        padded[top : top + h, left : left + w] = array
        tensor = torch.from_numpy(padded[None, None]).to(self.device)
        result = torch.tanh(self.model(tensor))[0, 0]
        return result[top : top + h, left : left + w].cpu().numpy().astype(np.float32, copy=False)
