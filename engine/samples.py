"""Locally bundled, explicitly whitelisted TCIA I-SPY 2 public slices."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SAMPLE_ROOT = ROOT / "data" / "public_samples"
DEFAULT_SAMPLE = "slice-36"
SAMPLES = {
    "slice-24": "4ebc8d6d3ee1dbf433bd002509729ab92924e719a0fa5ace94ecd99b7c8ae39a",
    "slice-30": "1aef2441a71c617b34ec50d9f7eb0155fb252301c7867aa5eb21d4f99a92b931",
    "slice-36": "5d566601c6294dd2e5792171c8ed09ca23374dda7333f43f9dcd27e621a07d1d",
    "slice-42": "fac13e9905e78eda24b7e490ec22caac21f1427661ef572d0daf5439d1184c34",
    "slice-48": "a47347b474237f4d1d5cae8931ff2769b5d100fbcdf2e4d4f697711c5175ec67",
}


def sample_label(sample_id: str) -> str:
    if sample_id not in SAMPLES:
        raise ValueError("Unknown public sample")
    return f"切片 {sample_id.removeprefix('slice-')}"
