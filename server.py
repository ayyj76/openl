"""Loopback-only HTTP API and static file server for the OpenL demo.

The server exposes registered fixed-example artifacts and accepts only a
strict, bounded normalized NPY array for in-memory research inference. Research
input and rendered images are not persisted to disk.
"""

from __future__ import annotations

import importlib
import inspect
import ast
import base64
import json
import math
import mimetypes
import re
import shutil
import secrets
import struct
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, unquote, urlsplit
from engine.samples import DEFAULT_SAMPLE, SAMPLE_ROOT, SAMPLES, sample_label


PROJECT_ROOT = Path(__file__).resolve().parent
WEB_ROOT = PROJECT_ROOT / "web"
DATA_ROOT = PROJECT_ROOT / "data" / "outputs"
MANIFEST_PATH = DATA_ROOT / "manifest.json"
INFERENCE_INPUT_PATH = DATA_ROOT / "input.nii.gz"
INFERENCE_OUTPUT_PATH = DATA_ROOT / "latest_output.nii.gz"
ADAPTER_MODULE = "engine.runner"
ADAPTER_FUNCTION = "run_inference"
MAX_RESEARCH_NPY_HEADER = 10 * 1024
MAX_RESEARCH_BODY = MAX_RESEARCH_NPY_HEADER + 512 * 512 * 4 + 12
RESEARCH_READ_TIMEOUT_SECONDS = 5.0


def _inside(path: Path, root: Path) -> bool:
    try:
        path.resolve(strict=True).relative_to(root.resolve(strict=True))
        return path.is_file()
    except (OSError, ValueError):
        return False


def _resolve_artifact(value: Any, data_root: Path) -> Path | None:
    """Resolve a manifest/runner path only when it points inside data_root."""
    if not isinstance(value, str) or not value.strip():
        return None
    candidate = Path(value)
    if not candidate.is_absolute():
        candidate = data_root / candidate
    return candidate.resolve() if _inside(candidate, data_root) else None


def _finite_number(value: Any) -> bool:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(float(value))
    except (OverflowError, ValueError):
        return False


def _load_runner() -> tuple[Callable[[], Any] | None, Callable[[], Any] | None]:
    try:
        module = importlib.import_module(ADAPTER_MODULE)
    except Exception:
        return None, None
    infer = getattr(module, ADAPTER_FUNCTION, None)
    status = getattr(module, "get_status", None)
    return (infer if callable(infer) else None,
            status if callable(status) else None)


def _load_research_runner() -> Callable[[Any], Any] | None:
    try:
        module = importlib.import_module(ADAPTER_MODULE)
    except Exception:
        return None
    runner = getattr(module, "run_research_inference", None)
    return runner if callable(runner) else None


def _read_research_npy(stream: Any, content_length: int):
    """Read one narrowly specified NPY array; validate its header before data."""
    import numpy as np

    magic_and_version = stream.read(8)
    if len(magic_and_version) != 8 or magic_and_version[:6] != b"\x93NUMPY":
        raise ValueError("Invalid NPY magic.")
    version = tuple(magic_and_version[6:8])
    if version == (1, 0):
        length_bytes = stream.read(2)
        if len(length_bytes) != 2:
            raise ValueError("Truncated NPY header.")
        header_length = struct.unpack("<H", length_bytes)[0]
        encoding = "latin1"
        prefix_length = 10
    elif version in ((2, 0), (3, 0)):
        length_bytes = stream.read(4)
        if len(length_bytes) != 4:
            raise ValueError("Truncated NPY header.")
        header_length = struct.unpack("<I", length_bytes)[0]
        encoding = "utf-8" if version == (3, 0) else "latin1"
        prefix_length = 12
    else:
        raise ValueError("Unsupported NPY version.")
    if header_length <= 0 or header_length > MAX_RESEARCH_NPY_HEADER:
        raise ValueError("NPY header is too large.")
    header_bytes = stream.read(header_length)
    if len(header_bytes) != header_length or not header_bytes.endswith(b"\n"):
        raise ValueError("Invalid NPY header.")
    try:
        header = ast.literal_eval(header_bytes.decode(encoding).strip())
    except (SyntaxError, ValueError, UnicodeError, RecursionError) as exc:
        raise ValueError("Invalid NPY header.") from exc
    if not isinstance(header, dict) or set(header) != {"descr", "fortran_order", "shape"}:
        raise ValueError("Unsupported NPY header fields.")
    shape = header["shape"]
    if (header["descr"] != "<f4" or header["fortran_order"] is not False or
            not isinstance(shape, tuple) or len(shape) != 2 or
            any(not isinstance(size, int) or isinstance(size, bool) or not 1 <= size <= 512
                for size in shape)):
        raise ValueError("Expected a 2D C-order little-endian float32 array up to 512x512.")
    data_length = shape[0] * shape[1] * 4
    if prefix_length + header_length + data_length != content_length:
        raise ValueError("NPY byte length does not match its declared shape.")
    data = stream.read(data_length)
    if len(data) != data_length or stream.tell() != content_length:
        raise ValueError("Truncated or trailing NPY data.")
    array = np.frombuffer(data, dtype=np.dtype("<f4")).reshape(shape)
    if not np.isfinite(array).all():
        raise ValueError("Array values must all be finite.")
    if float(array.min()) == float(array.max()):
        raise ValueError("Array values must not be constant.")
    return array


class DemoHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], *, web_root: Path,
                 data_root: Path, manifest_path: Path,
                 runner: Callable[..., Any] | None = None,
                 status_provider: Callable[[], Any] | None = None,
                 research_runner: Callable[[Any], Any] | None = None):
        if address[0] != "127.0.0.1":
            raise ValueError("The demo server may only bind to 127.0.0.1")
        self.web_root = web_root.resolve()
        self.data_root = data_root.resolve()
        self.manifest_path = manifest_path.resolve()
        self.runner = runner
        self.status_provider = status_provider
        self.research_runner = research_runner
        self.instance_id = secrets.token_hex(16)
        self._artifact_lock = threading.Lock()
        self._artifacts: dict[str, Path] = {}
        self._snapshot_dirs: list[Path] = []
        self._inference_lock = threading.Lock()
        super().__init__(address, DemoRequestHandler)

    def register_artifacts(self, paths: list[Path]) -> tuple[str, str] | None:
        if len(paths) != 2 or any(not _inside(p, self.data_root) for p in paths):
            return None
        with self._artifact_lock:
            tokens = []
            for path in paths:
                resolved = path.resolve()
                token = next((key for key, value in self._artifacts.items()
                              if value == resolved), None)
                if token is None:
                    token = secrets.token_urlsafe(18)
                else:
                    # Refresh recency without allocating another capability.
                    self._artifacts.pop(token)
                self._artifacts[token] = resolved
                tokens.append(token)
            # Bound in-memory capabilities. Live runs use unique snapshot paths.
            while len(self._artifacts) > 128:
                self._artifacts.pop(next(iter(self._artifacts)))
            return tokens[0], tokens[1]

    def artifact_path(self, token: str) -> Path | None:
        with self._artifact_lock:
            path = self._artifacts.get(token)
        return path if path and _inside(path, self.data_root) else None

    def retain_snapshot_dirs(self, paths: list[Path]) -> None:
        live_root = (self.data_root / "live_runs").resolve()
        with self._artifact_lock:
            for path in paths:
                resolved = path.resolve()
                try:
                    resolved.relative_to(live_root)
                except ValueError:
                    continue
                if resolved not in self._snapshot_dirs:
                    self._snapshot_dirs.append(resolved)
            while len(self._snapshot_dirs) > 32:
                expired = self._snapshot_dirs.pop(0)
                # Only directories explicitly tracked from this process's own
                # inference results are eligible for removal.
                if expired.is_dir():
                    shutil.rmtree(expired, ignore_errors=True)
                self._artifacts = {token: path for token, path in self._artifacts.items()
                                   if not path.is_relative_to(expired)}


class DemoRequestHandler(BaseHTTPRequestHandler):
    server: DemoHTTPServer

    def handle_one_request(self) -> None:
        self.request.settimeout(RESEARCH_READ_TIMEOUT_SECONDS)
        try:
            super().handle_one_request()
        except TimeoutError:
            self.close_connection = True

    def log_message(self, _format: str, *_args: Any) -> None:
        # Keep the local demo quiet; callers can add logging at the adapter.
        return

    def _json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _local_request_allowed(self, *, require_marker: bool = False) -> bool:
        if self.client_address[0] not in ("127.0.0.1", "::1"):
            return False
        try:
            host = urlsplit("//" + self.headers.get("Host", "")).hostname
            port = urlsplit("//" + self.headers.get("Host", "")).port
        except ValueError:
            return False
        if host not in ("127.0.0.1", "localhost") or port not in (None, self.server.server_port):
            return False
        origin = self.headers.get("Origin")
        if origin is not None:
            try:
                parsed = urlsplit(origin)
                origin_port = parsed.port or (443 if parsed.scheme == "https" else 80)
            except ValueError:
                return False
            if (parsed.scheme not in ("http", "https") or
                    parsed.hostname not in ("127.0.0.1", "localhost") or
                    origin_port != self.server.server_port):
                return False
        if require_marker and self.headers.get("X-OpenL-Request") != "1":
            return False
        return True

    def _serve_file(self, path: Path, *, no_store: bool = False) -> None:
        try:
            body = path.read_bytes()
        except OSError:
            self.send_error(404)
            return
        content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        if no_store:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _example(self, *, register: bool = True) -> tuple[dict[str, Any] | None, str]:
        try:
            manifest = json.loads(self.server.manifest_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            return None, "No verified cached inference example is available."
        if not isinstance(manifest, dict) or not manifest.get("provenance"):
            return None, "Cached example manifest is missing provenance."
        input_path = _resolve_artifact(manifest.get("input_path"), self.server.data_root)
        output_path = _resolve_artifact(manifest.get("output_path"), self.server.data_root)
        if input_path is None or output_path is None:
            return None, "Cached example files are missing or outside the data directory."
        evidence = self._cached_evidence(manifest.get("evidence_path"))
        if register:
            tokens = self.server.register_artifacts([input_path, output_path])
            if tokens is None:
                return None, "Cached example files failed validation."
            input_url, output_url = (f"/api/artifact/{token}" for token in tokens)
        else:
            input_url = output_url = ""
        return {
            "input_url": input_url,
            "output_url": output_url,
            "kind": "cached",
            "service_instance": self.server.instance_id,
            "message": "已载入保存的缓存示例；本次未运行推理。",
            "evidence_status": "available" if evidence is not None else "unavailable",
            "evidence": evidence,
        }, ""

    def _cached_evidence(self, value: Any) -> dict[str, Any] | None:
        evidence_path = _resolve_artifact(value, self.server.data_root)
        if evidence_path is None:
            return None
        try:
            record = json.loads(evidence_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            return None
        if not isinstance(record, dict) or record.get("kind") != "local_real_inference":
            return None
        source_hash = record.get("source_sha256")
        model_hash = record.get("model_sha256")
        model = record.get("model")
        device = record.get("device")
        torch_version = record.get("torch_version")
        folds = record.get("folds")
        tta = record.get("test_time_augmentation")
        elapsed = record.get("elapsed_seconds")
        shape = record.get("input_shape")
        normalization = record.get("normalization")
        if (not isinstance(source_hash, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", source_hash) or
                not isinstance(model_hash, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", model_hash) or
                not isinstance(model, str) or not 0 < len(model) <= 100 or re.search(r"[\\/]", model) or
                not isinstance(device, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,80}", device) or
                not isinstance(torch_version, str) or not re.fullmatch(r"[0-9A-Za-z.+-]{1,40}", torch_version) or
                not isinstance(folds, int) or isinstance(folds, bool) or not 1 <= folds <= 20 or
                not isinstance(tta, bool) or
                not _finite_number(elapsed) or elapsed < 0 or
                not isinstance(shape, list) or len(shape) != 2 or
                any(not isinstance(dimension, int) or isinstance(dimension, bool) or
                    not 1 <= dimension <= 100000 for dimension in shape) or
                not isinstance(normalization, dict) or
                not _finite_number(normalization.get("mean")) or
                not _finite_number(normalization.get("std")) or normalization["std"] <= 0):
            return None

        safe = {
            "record_type": "historical_cached",
            "kind": record["kind"],
            "source_sha256": source_hash.lower(),
            "model_sha256": model_hash.lower(),
            "model": model,
            "folds": folds,
            "test_time_augmentation": tta,
            "device": device,
            "torch_version": torch_version,
            "reported_elapsed_seconds": round(float(elapsed), 4),
            "input_shape": shape,
            "normalization": {"mean": normalization["mean"], "std": normalization["std"]},
            "artifact_binding": "The historical evidence record does not include hashes binding it to these cached PNGs.",
        }
        if record.get("padding") == "512x512, bottom/right, normalized value -1":
            safe["padding"] = record["padding"]
        for key in ("display_window_normalized", "prediction_range"):
            values = record.get(key)
            if isinstance(values, list) and len(values) == 2 and all(_finite_number(v) for v in values):
                safe[key] = values
        limitations = record.get("limitations")
        if (limitations == "Single slice selected geometrically, not validated against a paired target. DICOM conversion differs from the official dataset pipeline; not for clinical use."):
            safe["limitations"] = limitations
        return safe

    def _status(self) -> dict[str, Any]:
        model_ready = self.server.runner is not None
        research_ready = self.server.research_runner is not None
        model_loaded = False
        device = "unavailable"
        message = "Inference adapter is unavailable."
        research_message = "Research inference adapter is unavailable."
        if self.server.status_provider is not None:
            try:
                value = self.server.status_provider()
                if isinstance(value, dict):
                    model_ready = bool(value.get("model_ready", model_ready))
                    research_ready = bool(value.get("research_ready", research_ready))
                    model_loaded = value.get("model_loaded") is True
                    device_value = value.get("device")
                    if isinstance(device_value, str) and device_value:
                        device = device_value
                    status_message = value.get("message")
                    if isinstance(status_message, str) and status_message:
                        message = status_message
                    status_research_message = value.get("research_message")
                    if isinstance(status_research_message, str) and status_research_message:
                        research_message = status_research_message
                    elif research_ready:
                        research_message = "Research inference adapter is available."
            except Exception:
                model_ready = False
                research_ready = False
                device = "unavailable"
                message = "Inference adapter status check failed."
                research_message = "Research inference adapter status check failed."
        elif model_ready:
            device = "unknown"
            message = "Inference adapter is available."
            if research_ready:
                research_message = "Research inference adapter is available."
        elif research_ready:
            research_message = "Research inference adapter is available."
        example, example_error = self._example(register=False)
        return {"service": "openl-mri-research-demo", "service_instance": self.server.instance_id,
                "model_ready": model_ready, "research_ready": research_ready, "model_loaded": model_loaded,
                "example_ready": example is not None,
                "device": device, "message": message if example is not None else f"{message} {example_error}",
                "research_message": research_message}

    def do_GET(self) -> None:
        self.connection.settimeout(None)
        if not self._local_request_allowed():
            self._json(403, {"message": "Local requests only."})
            return
        parsed = urlsplit(self.path)
        route = unquote(parsed.path)
        if route == "/api/identity":
            self._json(200, {"service": "openl-mri-research-demo"})
            return
        if route == "/api/example-status":
            example, _ = self._example(register=False)
            self._json(200, {"service_instance": self.server.instance_id,
                             "example_ready": example is not None})
            return
        if route == "/api/status":
            self._json(200, self._status())
            return
        if route == "/api/samples":
            samples = [{"id": sample_id, "label": sample_label(sample_id),
                        "thumbnail_url": f"/api/samples/{sample_id}/thumbnail"}
                       for sample_id in SAMPLES
                       if (SAMPLE_ROOT / f"{sample_id}.dcm").is_file()
                       and (SAMPLE_ROOT / f"{sample_id}.png").is_file()]
            self._json(200, {"samples": samples, "default_sample": DEFAULT_SAMPLE,
                             "description": "同一病例的增强前 MRI 不同切片",
                             "source_url": "https://www.cancerimagingarchive.net/collection/ispy2/",
                             "license": "CC BY 4.0"})
            return
        match = re.fullmatch(r"/api/samples/(slice-[0-9]+)/thumbnail", route)
        if match:
            sample_id = match.group(1)
            if sample_id not in SAMPLES:
                self.send_error(404)
            else:
                self._serve_file(SAMPLE_ROOT / f"{sample_id}.png", no_store=True)
            return
        if route == "/api/example":
            example, error = self._example()
            self._json(200 if example else 404, example or {"message": error})
            return
        if route.startswith("/api/artifact/"):
            token = route.removeprefix("/api/artifact/")
            path = self.server.artifact_path(token)
            if path is None:
                self.send_error(404)
            else:
                self._serve_file(path, no_store=True)
            return
        if route.startswith("/api/"):
            self.send_error(404)
            return
        relative = "index.html" if route in ("", "/") else route.lstrip("/")
        target = (self.server.web_root / relative).resolve()
        if not _inside(target, self.server.web_root):
            self.send_error(404)
            return
        # Local development changes should be visible on the next page load.
        self._serve_file(target, no_store=True)

    def do_POST(self) -> None:
        self.connection.settimeout(None)
        if not self._local_request_allowed(require_marker=True):
            self.close_connection = True
            self._json(403, {"message": "A valid local OpenL request header is required."})
            return
        parsed = urlsplit(self.path)
        route = parsed.path
        if route == "/api/research/infer":
            self._research_infer()
            return
        if route != "/api/infer":
            self.close_connection = True
            self.send_error(404)
            return
        try:
            query = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True)
        except ValueError:
            self._json(400, {"message": "Invalid sample selection."})
            return
        if set(query) - {"sample"} or ("sample" in query and
                (len(query["sample"]) != 1 or query["sample"][0] not in SAMPLES)):
            self._json(400, {"message": "Invalid sample selection."})
            return
        selected_sample = query.get("sample", [None])[0]
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._json(400, {"message": "Invalid request body length."})
            return
        if length != 0 or self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            self._json(400, {"message": "Inference accepts an empty request; uploads are disabled."})
            return
        if self.server.runner is None:
            self._json(503, {"message": "Inference adapter is unavailable."})
            return
        if not self.server._inference_lock.acquire(blocking=False):
            self._json(409, {"message": "Inference is busy; retry after the current run finishes."})
            return
        started = time.monotonic()
        try:
            if selected_sample is not None:
                result = self.server.runner(sample_id=selected_sample)
                if not isinstance(result, dict) or result.get("sample_id") != selected_sample:
                    raise ValueError("runner did not confirm the selected sample")
            else:
                try:
                    signature = inspect.signature(self.server.runner)
                    signature.bind()
                    accepts_no_arguments = True
                except (TypeError, ValueError):
                    accepts_no_arguments = False
                if accepts_no_arguments:
                    result = self.server.runner()
                else:
                    result = self.server.runner(
                        str(INFERENCE_INPUT_PATH), str(INFERENCE_OUTPUT_PATH))
            if not isinstance(result, dict):
                raise ValueError("runner must return a mapping")
            input_path = _resolve_artifact(result.get("input_path"), self.server.data_root)
            output_path = _resolve_artifact(result.get("output_path"), self.server.data_root)
            if input_path is None or output_path is None:
                raise ValueError("runner returned paths outside the data directory")
            run_id = uuid.uuid4().hex
            snapshot_dir = self.server.data_root / "live_runs" / run_id
            snapshot_dir.mkdir(parents=True, exist_ok=False)
            input_snapshot = snapshot_dir / "input.png"
            output_snapshot = snapshot_dir / "output.png"
            shutil.copyfile(input_path, input_snapshot)
            shutil.copyfile(output_path, output_snapshot)
            source_run = input_path.parent
            generated_dirs = [snapshot_dir]
            evidence_from_runner = result.get("evidence")
            source_run_id = evidence_from_runner.get("run_id") if isinstance(evidence_from_runner, dict) else None
            verified_inference_run_id = None
            if (input_path.name == "input.png" and output_path.name == "output.png" and
                    output_path.parent == source_run and isinstance(source_run_id, str) and
                    re.fullmatch(r"[a-fA-F0-9]{32}", source_run_id) and
                    source_run_id.lower() == source_run.name.lower()):
                generated_dirs.append(source_run)
                verified_inference_run_id = source_run_id.lower()
            self.server.retain_snapshot_dirs(generated_dirs)
            tokens = self.server.register_artifacts([input_snapshot, output_snapshot])
            if tokens is None:
                raise ValueError("runner artifacts failed validation")
            status = self.server.status_provider() if self.server.status_provider else {}
            device = result.get("device")
            if not isinstance(device, str) or not device:
                device = status.get("device", "unknown") if isinstance(status, dict) else "unknown"
            elapsed = result.get("elapsed_seconds")
            if (not isinstance(elapsed, (int, float)) or isinstance(elapsed, bool) or
                    not math.isfinite(elapsed) or elapsed < 0):
                elapsed = time.monotonic() - started
            evidence = result.get("evidence")
            safe_evidence: dict[str, Any] = {}
            if isinstance(evidence, dict):
                for key in ("source_sha256", "model_sha256"):
                    value = evidence.get(key)
                    if isinstance(value, str) and re.fullmatch(r"[a-fA-F0-9]{64}", value):
                        safe_evidence[key] = value.lower()
                model = evidence.get("model")
                if isinstance(model, str) and 0 < len(model) <= 100 and not re.search(r"[\\/]", model):
                    safe_evidence["model"] = model
                folds = evidence.get("folds")
                if isinstance(folds, int) and not isinstance(folds, bool) and 1 <= folds <= 20:
                    safe_evidence["folds"] = folds
                tta = evidence.get("test_time_augmentation")
                if isinstance(tta, bool):
                    safe_evidence["test_time_augmentation"] = tta
                torch_version = evidence.get("torch_version")
                if isinstance(torch_version, str) and re.fullmatch(r"[0-9A-Za-z.+-]{1,40}", torch_version):
                    safe_evidence["torch_version"] = torch_version
                shape = evidence.get("input_shape")
                if (isinstance(shape, list) and len(shape) == 2 and
                        all(isinstance(v, int) and not isinstance(v, bool) and 1 <= v <= 100000 for v in shape)):
                    safe_evidence["input_shape"] = shape
                normalization = evidence.get("normalization")
                if (isinstance(normalization, dict) and
                        isinstance(normalization.get("mean"), (int, float)) and
                        isinstance(normalization.get("std"), (int, float)) and normalization["std"] > 0):
                    safe_evidence["normalization"] = {"mean": normalization["mean"], "std": normalization["std"]}
                for key in ("display_window_normalized", "prediction_range"):
                    value = evidence.get(key)
                    if (isinstance(value, list) and len(value) == 2 and
                            all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in value)):
                        safe_evidence[key] = value
                padding = evidence.get("padding")
                if padding == "512x512, bottom/right, normalized value -1":
                    safe_evidence["padding"] = padding
                limitations = evidence.get("limitations")
                if (limitations == "Single slice selected geometrically, not validated against a paired target. DICOM conversion differs from the official dataset pipeline; not for clinical use."):
                    safe_evidence["limitations"] = limitations
            if verified_inference_run_id is not None:
                safe_evidence["inference_run_id"] = verified_inference_run_id
                # Compatibility alias: historically run_id was exposed, but it
                # now always means the verified adapter execution ID.
                safe_evidence["run_id"] = verified_inference_run_id
            safe_evidence.update({"snapshot_id": run_id, "device": device,
                                  "artifact_binding": "These PNGs are immutable server snapshots copied from this inference run.",
                                  "elapsed_seconds": round(float(elapsed), 3)})
            self._json(200, {
                "input_url": f"/api/artifact/{tokens[0]}",
                "output_url": f"/api/artifact/{tokens[1]}",
                "kind": "live",
                "sample_id": selected_sample or DEFAULT_SAMPLE,
                "sample_label": sample_label(selected_sample or DEFAULT_SAMPLE),
                "service_instance": self.server.instance_id,
                "message": "本次本地推理完成；输出是未经临床验证的合成影像。",
                "elapsed_seconds": round(float(elapsed), 3),
                "device": device,
                "evidence": safe_evidence,
            })
        except Exception as exc:
            # Return a concise error without exposing local paths or tracebacks.
            self._json(500, {"message": f"Inference failed: {type(exc).__name__}."})
        finally:
            self.server._inference_lock.release()

    def _research_infer(self) -> None:
        if self.headers.get("X-OpenL-Input") != "normalized-f32-v1":
            self.close_connection = True
            self._json(400, {"message": "X-OpenL-Input must be normalized-f32-v1."})
            return
        if self.headers.get_content_type() != "application/octet-stream":
            self.close_connection = True
            self._json(415, {"message": "Research input must use application/octet-stream."})
            return
        if self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            self._json(400, {"message": "Chunked research input is not supported."})
            return
        lengths = self.headers.get_all("Content-Length", [])
        try:
            if len(lengths) != 1:
                raise ValueError
            content_length = int(lengths[0])
        except ValueError:
            self.close_connection = True
            self._json(400, {"message": "A valid Content-Length is required."})
            return
        if content_length < 1:
            self.close_connection = True
            self._json(400, {"message": "Research input cannot be empty."})
            return
        if content_length > MAX_RESEARCH_BODY:
            self.close_connection = True
            self._json(413, {"message": "Research NPY input exceeds the size limit."})
            return
        if self.server.research_runner is None:
            self.close_connection = True
            self._json(503, {"message": "Research inference adapter is unavailable."})
            return
        if not self.server._inference_lock.acquire(blocking=False):
            self.close_connection = True
            self._json(409, {"message": "Inference is busy; retry after the current run finishes."})
            return
        started = time.monotonic()
        try:
            import io
            import numpy as np
            from PIL import Image

            self.connection.settimeout(RESEARCH_READ_TIMEOUT_SECONDS)
            try:
                body = self.rfile.read(content_length)
            except TimeoutError:
                self.close_connection = True
                self.connection.settimeout(None)
                self._json(408, {"message": "Research request body timed out."})
                return
            finally:
                self.connection.settimeout(None)
            try:
                if len(body) != content_length:
                    raise ValueError("Truncated research request body.")
                array = _read_research_npy(io.BytesIO(body), content_length)
            except ValueError as exc:
                self._json(400, {"message": f"Invalid research input: {str(exc)}"})
                return
            result = self.server.research_runner(array)
            if not isinstance(result, dict):
                raise ValueError("Research adapter must return a mapping.")
            prediction = np.asarray(result.get("prediction"), dtype=np.float32)
            if prediction.shape != array.shape or not np.isfinite(prediction).all():
                raise ValueError("Research adapter returned an invalid image.")
            display_array = array.astype(np.float64, copy=False)
            lo, hi = (float(v) for v in np.percentile(display_array, [0.5, 99.5]))
            if hi <= lo:
                lo, hi = float(display_array.min()), float(display_array.max())
            if not math.isfinite(lo) or not math.isfinite(hi) or hi <= lo:
                raise ValueError("Research input display window is invalid.")

            def png_base64(values):
                display_values = np.asarray(values, dtype=np.float64)
                pixels = np.clip((display_values - lo) / (hi - lo), 0, 1)
                output = io.BytesIO()
                Image.fromarray(np.rint(pixels * 255).astype(np.uint8)).save(output, format="PNG")
                return base64.b64encode(output.getvalue()).decode("ascii")

            elapsed = result.get("elapsed_seconds")
            if (not isinstance(elapsed, (int, float)) or isinstance(elapsed, bool) or
                    not math.isfinite(elapsed) or elapsed < 0):
                elapsed = time.monotonic() - started
            device = result.get("device")
            if not isinstance(device, str) or not device or re.search(r"[\\/]", device):
                device = "unknown"
            safe_evidence = {}
            evidence = result.get("evidence")
            if isinstance(evidence, dict):
                model = evidence.get("model")
                if isinstance(model, str) and 0 < len(model) <= 100 and not re.search(r"[\\/]", model):
                    safe_evidence["model"] = model
                model_hash = evidence.get("model_sha256")
                if isinstance(model_hash, str) and re.fullmatch(r"[a-fA-F0-9]{64}", model_hash):
                    safe_evidence["model_sha256"] = model_hash.lower()
                folds = evidence.get("folds")
                if isinstance(folds, int) and not isinstance(folds, bool) and 1 <= folds <= 20:
                    safe_evidence["folds"] = folds
                tta = evidence.get("test_time_augmentation")
                if isinstance(tta, bool):
                    safe_evidence["test_time_augmentation"] = tta
                torch_version = evidence.get("torch_version")
                if isinstance(torch_version, str) and re.fullmatch(r"[0-9A-Za-z.+-]{1,40}", torch_version):
                    safe_evidence["torch_version"] = torch_version
            safe_evidence.update({
                "input_contract": "normalized-f32-v1",
                "input_shape": [int(v) for v in array.shape],
                "display_window_normalized": [lo, hi],
                "device": device,
                "elapsed_seconds": round(float(elapsed), 3),
                "limitations": "Caller-provided normalized array; authorization, de-identification, orientation, and medical validity are unverified. Research output is not for clinical use.",
            })
            self._json(200, {"kind": "research",
                             "input_png_base64": png_base64(array),
                             "output_png_base64": png_base64(prediction),
                             "evidence": safe_evidence})
        except Exception as exc:
            self._json(500, {"message": f"Research inference failed: {type(exc).__name__}."})
        finally:
            self.server._inference_lock.release()


def create_server(host: str = "127.0.0.1", port: int = 8765, *,
                  web_root: Path = WEB_ROOT, data_root: Path = DATA_ROOT,
                  manifest_path: Path = MANIFEST_PATH,
                  runner: Callable[..., Any] | None = None,
                  status_provider: Callable[[], Any] | None = None,
                  research_runner: Callable[[Any], Any] | None = None) -> DemoHTTPServer:
    if runner is None:
        runner, discovered_status = _load_runner()
        status_provider = status_provider or discovered_status
    if research_runner is None:
        research_runner = _load_research_runner()
    return DemoHTTPServer((host, port), web_root=web_root, data_root=data_root,
                          manifest_path=manifest_path, runner=runner,
                          status_provider=status_provider, research_runner=research_runner)


def main() -> None:
    import argparse
    import webbrowser

    parser = argparse.ArgumentParser(description="Run the local MRI research demo")
    parser.add_argument("--open-browser", action="store_true")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    server = create_server(port=args.port)
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"OpenL local demo: {url}", flush=True)
    if args.open_browser:
        timer = threading.Timer(0.5, webbrowser.open, args=(url,))
        timer.daemon = True
        timer.start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
