"""Local fixed-sample and in-memory research inference adapter.

Both modes use a single fold without TTA. Caller-provided arrays are processed
in memory and are not written by the research adapter. Neither mode performs
clinical assessment or verifies a caller's authorization or input provenance.
"""
from __future__ import annotations

import hashlib
import json
import threading
import time
import uuid
from pathlib import Path
from .samples import DEFAULT_SAMPLE, SAMPLE_ROOT, SAMPLES, sample_label

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "data" / "ispy2_pre.dcm"
OUTPUTS = ROOT / "data" / "outputs"
WEIGHTS = ROOT / "engine" / "models" / "CV_0.pt"
SOURCE_HASH = "5d566601c6294dd2e5792171c8ed09ca23374dda7333f43f9dcd27e621a07d1d"
_lock = threading.Lock()
_predictor = None


def get_status():
    try:
        import numpy  # noqa: F401
        import torch
        import pydicom  # noqa: F401
        from PIL import Image  # noqa: F401
        import segmentation_models_pytorch  # noqa: F401
        device = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU"
        ready = SOURCE.is_file() and WEIGHTS.is_file()
        research_ready = WEIGHTS.is_file()
        loaded = _predictor is not None
        return {"model_ready": ready, "research_ready": research_ready, "model_loaded": loaded, "device": device,
                "message": (("模型已加载；固定样本推理所需文件可用。" if loaded else
                             "依赖和所需文件已就绪；模型将在首次推理时加载并校验。")
                            if ready else "缺少固定样本或模型权重；固定样本推理不可用。"),
                "research_message": (("模型已加载；研究推理所需文件可用。" if loaded else
                                      "研究推理依赖和权重文件已就绪；模型将在首次推理时加载并校验。")
                                     if research_ready else "研究推理缺少模型权重；研究推理不可用。")}
    except ImportError:
        return {"model_ready": False, "research_ready": False, "device": "不可用",
                "message": "缺少推理依赖，请运行安装脚本",
                "research_message": "研究推理缺少运行依赖"}


def run_inference(sample_id=None):
    global _predictor
    with _lock:
        started = time.perf_counter()
        import numpy as np
        import pydicom
        import torch
        from PIL import Image
        from .engine import SingleFoldPredictor, NORM_MEAN, NORM_STD, MODEL_SHA256

        if sample_id is None:
            selected_id, source, expected_hash = DEFAULT_SAMPLE, SOURCE, SOURCE_HASH
        elif sample_id in SAMPLES:
            selected_id, source, expected_hash = sample_id, SAMPLE_ROOT / f"{sample_id}.dcm", SAMPLES[sample_id]
        else:
            raise ValueError("Unknown public sample")
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        if digest != expected_hash:
            raise ValueError("Public example checksum mismatch")
        ds = pydicom.dcmread(source)
        raw = ds.pixel_array.astype(np.float32)
        if raw.ndim != 2 or not np.isfinite(raw).all():
            raise ValueError("Example image must be a finite 2D image")
        # DICOM pixel order is kept as acquired. The official global statistics
        # are applied, but no claim is made that this standalone DICOM has had
        # the original MAMA-MIA volume conversion or tumour-slice selection.
        normalized = (raw - NORM_MEAN) / NORM_STD
        if _predictor is None:
            _predictor = SingleFoldPredictor()
        prediction = _predictor.infer(normalized)
        if prediction.shape != normalized.shape or not np.isfinite(prediction).all():
            raise ValueError("Inference returned an invalid image")
        # Both panels use one identical window derived solely from input pixels.
        lo, hi = (float(x) for x in np.percentile(normalized, [0.5, 99.5]))
        if hi <= lo:
            raise ValueError("Input display window is degenerate")
        run_id = uuid.uuid4().hex
        run_dir = OUTPUTS / "live_runs" / run_id
        run_dir.mkdir(parents=True, exist_ok=False)
        def save_png(array, name):
            pixels = np.clip((array - lo) / (hi - lo), 0, 1)
            path = run_dir / name
            Image.fromarray(np.rint(pixels * 255).astype(np.uint8)).save(path)
            return path
        input_path = save_png(normalized, "input.png")
        output_path = save_png(prediction, "output.png")
        elapsed = time.perf_counter() - started
        device = str(_predictor.device)
        evidence = {
            "kind": "local_real_inference", "source_sha256": digest,
            "model_sha256": MODEL_SHA256, "model": "BreizhCT SAM Synth CV_0",
            "folds": 1, "test_time_augmentation": False,
            "device": device, "torch_version": torch.__version__,
            "elapsed_seconds": round(elapsed, 4), "input_shape": list(raw.shape),
            "normalization": {"mean": NORM_MEAN, "std": NORM_STD},
            "padding": "512x512, bottom/right, normalized value -1",
            "display_window_normalized": [lo, hi],
            "prediction_range": [float(prediction.min()), float(prediction.max())],
            "limitations": "Single slice selected geometrically, not validated against a paired target. DICOM conversion differs from the official dataset pipeline; not for clinical use."
        }
        evidence["run_id"] = run_id
        (run_dir / "evidence.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
        return {"input_path": str(input_path), "output_path": str(output_path),
                "sample_id": selected_id, "sample_label": sample_label(selected_id),
                "device": device, "elapsed_seconds": elapsed, "evidence": evidence}


def run_research_inference(normalized_array):
    """Run one caller-supplied normalized 2D array without writing it to disk."""
    global _predictor
    with _lock:
        started = time.perf_counter()
        import numpy as np
        import torch
        from .engine import SingleFoldPredictor, MODEL_SHA256

        array = np.asarray(normalized_array, dtype=np.float32)
        if array.ndim != 2 or not array.size or not np.isfinite(array).all():
            raise ValueError("Research input must be a finite 2D array.")
        if array.shape[0] > 512 or array.shape[1] > 512:
            raise ValueError("Research input exceeds 512x512.")
        if float(array.min()) == float(array.max()):
            raise ValueError("Research input must not be constant.")
        if _predictor is None:
            _predictor = SingleFoldPredictor()
        prediction = _predictor.infer(np.ascontiguousarray(array))
        if prediction.shape != array.shape or not np.isfinite(prediction).all():
            raise ValueError("Inference returned an invalid image.")
        elapsed = time.perf_counter() - started
        device = str(_predictor.device)
        return {
            "prediction": prediction,
            "device": device,
            "elapsed_seconds": elapsed,
            "evidence": {
                "model": "BreizhCT SAM Synth CV_0",
                "model_sha256": MODEL_SHA256,
                "folds": 1,
                "test_time_augmentation": False,
                "torch_version": torch.__version__,
            },
        }
