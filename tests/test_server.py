import json
import base64
import io
import subprocess
import sys
import threading
import tempfile
import types
import unittest
import warnings
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch
import socket

import numpy as np
import server as server_module
import engine.runner as runner_module

from server import (DATA_ROOT, MANIFEST_PATH, PROJECT_ROOT,
                    WEB_ROOT, create_server)


class LocalServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.web = self.root / "web"
        self.outputs = self.root / "outputs"
        self.web.mkdir()
        self.outputs.mkdir()
        (self.web / "index.html").write_text("<h1>local</h1>", encoding="utf-8")
        self.input_file = self.outputs / "input.nii.gz"
        self.output_file = self.outputs / "output.nii.gz"
        self.input_file.write_bytes(b"genuine input")
        self.output_file.write_bytes(b"genuine result")
        self.evidence_file = self.outputs / "example_evidence.json"
        self.evidence_file.write_text(json.dumps({
            "kind": "local_real_inference",
            "source_sha256": "a" * 64,
            "model_sha256": "b" * 64,
            "model": "test-model",
            "folds": 1,
            "test_time_augmentation": False,
            "device": "cpu",
            "torch_version": "2.1.0",
            "elapsed_seconds": 1.25,
            "input_shape": [4, 5],
            "normalization": {"mean": 0.5, "std": 1.5},
            "padding": "512x512, bottom/right, normalized value -1",
            "display_window_normalized": [-2.0, 3.0],
            "prediction_range": [-1.0, 1.0],
            "limitations": "Single slice selected geometrically, not validated against a paired target. DICOM conversion differs from the official dataset pipeline; not for clinical use.",
            "patient_id": "must-not-leak",
            "source_path": "private/source/path.dcm",
            "run_id": "must-not-be-invented-or-leaked",
        }), encoding="utf-8")
        self.manifest = self.root / "manifest.json"
        self.manifest.write_text(json.dumps({
            "input_path": "input.nii.gz",
            "output_path": "output.nii.gz",
            "evidence_path": "example_evidence.json",
            "provenance": {"run_id": "prior-run"},
        }), encoding="utf-8")
        self.server = create_server(
            port=0, web_root=self.web, data_root=self.outputs,
            manifest_path=self.manifest,
        )
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.connection = HTTPConnection("127.0.0.1", self.server.server_port)

    def tearDown(self):
        self.connection.close()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temp.cleanup()

    def get_json(self, route):
        self.connection.request("GET", route)
        response = self.connection.getresponse()
        data = response.read()
        return response.status, json.loads(data) if data else {}

    def post_infer(self, *, headers=None, body=None, connection=None):
        connection = connection or self.connection
        request_headers = {"X-OpenL-Request": "1"}
        request_headers.update(headers or {})
        connection.request("POST", "/api/infer", body=body, headers=request_headers)
        response = connection.getresponse()
        payload = response.read()
        return response.status, json.loads(payload) if payload else {}

    def post_research(self, array_bytes, *, headers=None, connection=None):
        connection = connection or self.connection
        request_headers = {"X-OpenL-Request": "1", "X-OpenL-Input": "normalized-f32-v1",
                           "Content-Type": "application/octet-stream"}
        request_headers.update(headers or {})
        connection.request("POST", "/api/research/infer", body=array_bytes,
                           headers=request_headers)
        response = connection.getresponse()
        payload = response.read()
        return response.status, json.loads(payload) if payload else {}

    @staticmethod
    def npy_bytes(array):
        stream = io.BytesIO()
        np.save(stream, array, allow_pickle=False)
        return stream.getvalue()

    @staticmethod
    def object_npy_bytes():
        stream = io.BytesIO()
        np.save(stream, np.array([["pickle"]], dtype=object), allow_pickle=True)
        return stream.getvalue()

    def test_static_and_cached_example_serve_only_registered_artifacts(self):
        self.connection.request("GET", "/")
        response = self.connection.getresponse()
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        self.assertEqual(response.read(), b"<h1>local</h1>")

        status, example = self.get_json("/api/example")
        self.assertEqual(status, 200)
        self.assertEqual(example["kind"], "cached")
        _, current_status = self.get_json("/api/status")
        self.assertEqual(example["service_instance"], current_status["service_instance"])
        self.assertEqual(example["evidence_status"], "available")
        self.assertEqual(example["evidence"]["record_type"], "historical_cached")
        self.assertEqual(example["evidence"]["reported_elapsed_seconds"], 1.25)
        self.assertNotIn("run_id", example["evidence"])
        self.assertNotIn("timestamp", example["evidence"])
        self.assertNotIn("patient_id", example["evidence"])
        self.assertNotIn("source_path", example["evidence"])
        self.assertIn("not include hashes", example["evidence"]["artifact_binding"])
        for route, expected in ((example["input_url"], b"genuine input"),
                                (example["output_url"], b"genuine result")):
            self.connection.request("GET", route)
            artifact = self.connection.getresponse()
            self.assertEqual(artifact.status, 200)
            self.assertEqual(artifact.read(), expected)
        self.connection.request("GET", "/api/artifact/not-a-registered-token")
        self.assertEqual(self.connection.getresponse().status, 404)

    def test_example_status_does_not_wait_for_model_status_provider(self):
        entered = threading.Event()
        release = threading.Event()

        def slow_status():
            entered.set()
            release.wait(timeout=5)
            return {"model_ready": True}

        self.server.status_provider = slow_status
        def get_full_status():
            connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
            try:
                connection.request("GET", "/api/status")
                connection.getresponse().read()
            finally:
                connection.close()

        worker = threading.Thread(target=get_full_status)
        worker.start()
        try:
            self.assertTrue(entered.wait(timeout=2))
            status, payload = self.get_json("/api/example-status")
            self.assertEqual(status, 200)
            self.assertTrue(payload["example_ready"])
            self.assertEqual(payload["service_instance"], self.server.instance_id)
            self.assertTrue(worker.is_alive())
        finally:
            release.set()
            worker.join(timeout=5)
        self.assertFalse(worker.is_alive())

    def test_cached_example_keeps_images_when_evidence_is_missing_or_invalid(self):
        for evidence_path, content in (("missing.json", None),
                                       ("example_evidence.json", "not-json"),
                                       ("../outside.json", None)):
            with self.subTest(evidence_path=evidence_path):
                if content is not None:
                    self.evidence_file.write_text(content, encoding="utf-8")
                else:
                    self.evidence_file.write_text(json.dumps({"kind": "local_real_inference"}),
                                                  encoding="utf-8")
                self.manifest.write_text(json.dumps({
                    "input_path": "input.nii.gz", "output_path": "output.nii.gz",
                    "evidence_path": evidence_path, "provenance": "historical cache",
                }), encoding="utf-8")
                status, example = self.get_json("/api/example")
                self.assertEqual(status, 200)
                self.assertEqual(example["evidence_status"], "unavailable")
                self.assertIsNone(example["evidence"])
                self.connection.request("GET", example["input_url"])
                artifact = self.connection.getresponse()
                self.assertEqual(artifact.status, 200)
                self.assertEqual(artifact.read(), b"genuine input")

    def test_missing_cached_image_disables_example_without_blocking_model_status(self):
        self.output_file.unlink()
        self.server.status_provider = lambda: {"model_ready": True, "research_ready": True}
        _, status = self.get_json("/api/status")
        self.assertFalse(status["example_ready"])
        self.assertTrue(status["model_ready"])
        _, quick = self.get_json("/api/example-status")
        self.assertFalse(quick["example_ready"])
        code, _ = self.get_json("/api/example")
        self.assertEqual(code, 404)

    def test_repeated_example_reuses_capabilities_without_caching_file_contents(self):
        _, first = self.get_json("/api/example")
        for _ in range(70):
            status, repeated = self.get_json("/api/example")
            self.assertEqual(status, 200)
            self.assertEqual(repeated["input_url"], first["input_url"])
            self.assertEqual(repeated["output_url"], first["output_url"])
        self.assertEqual(len(self.server._artifacts), 2)
        self.input_file.write_bytes(b"updated input")
        self.connection.request("GET", first["input_url"])
        response = self.connection.getresponse()
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        self.assertEqual(response.read(), b"updated input")

        first_other_token = None
        for index in range(65):
            paths = [self.outputs / f"other-{index}-{side}.png" for side in (0, 1)]
            for path in paths:
                path.write_bytes(b"other")
            tokens = self.server.register_artifacts(paths)
            if first_other_token is None:
                first_other_token = tokens[0]
            self.get_json("/api/example")  # Keep the example recently used.
        self.assertEqual(len(self.server._artifacts), 128)
        self.assertIsNone(self.server.artifact_path(first_other_token))
        self.assertEqual(self.server.artifact_path(first["input_url"].rsplit("/", 1)[-1]),
                         self.input_file.resolve())

    def test_example_without_valid_provenance_fails_honestly(self):
        self.manifest.write_text(json.dumps({
            "input_path": "input.nii.gz", "output_path": "output.nii.gz",
        }), encoding="utf-8")
        status, payload = self.get_json("/api/example")
        self.assertEqual(status, 404)
        self.assertIn("provenance", payload["message"])

    def test_manifest_path_escape_is_rejected(self):
        outside = self.root / "outside.nii.gz"
        outside.write_bytes(b"not an admitted artifact")
        self.manifest.write_text(json.dumps({
            "input_path": str(outside), "output_path": "output.nii.gz",
            "provenance": "prior inference",
        }), encoding="utf-8")
        status, payload = self.get_json("/api/example")
        self.assertEqual(status, 404)
        self.assertIn("outside", payload["message"])

    def test_infer_requires_empty_body_and_serves_runner_result(self):
        def runner():
            return {"input_path": str(self.input_file),
                    "output_path": str(self.output_file),
                    "device": "cpu", "elapsed_seconds": 0.25}

        self.server.runner = runner
        status, rejected = self.post_infer(body=b"upload")
        self.assertEqual(status, 400)
        self.assertIn("uploads are disabled", rejected["message"])

        status, result = self.post_infer()
        self.assertEqual(status, 200)
        self.assertEqual(result["kind"], "live")
        self.assertEqual(result["service_instance"], self.server.instance_id)
        self.assertEqual(result["device"], "cpu")
        self.assertEqual(result["elapsed_seconds"], 0.25)

    def test_post_requires_request_header_and_rejects_foreign_origin(self):
        self.server.runner = lambda: {"input_path": str(self.input_file),
                                      "output_path": str(self.output_file)}
        status, payload = self.post_infer(headers={"X-OpenL-Request": ""})
        self.assertEqual(status, 403)
        self.assertIn("request", payload["message"].lower())
        status, _ = self.post_infer(headers={"Origin": "https://attacker.example"})
        self.assertEqual(status, 403)
        status, result = self.post_infer(headers={"Origin": f"http://127.0.0.1:{self.server.server_port}"})
        self.assertEqual(status, 200)
        self.assertIn("evidence", result)

    def test_foreign_host_is_rejected_and_runner_is_not_called(self):
        called = []
        self.server.runner = lambda: called.append(True)
        self.connection.request("GET", "/api/status", headers={"Host": "attacker.example"})
        response = self.connection.getresponse()
        self.assertEqual(response.status, 403)
        response.read()
        self.assertFalse(called)

    def test_engine_runner_import_does_not_load_torch(self):
        code = """
import builtins
real_import = builtins.__import__
def guarded(name, *args, **kwargs):
    if name == 'torch' or name.startswith('torch.'):
        raise ImportError('blocked test dependency')
    return real_import(name, *args, **kwargs)
builtins.__import__ = guarded
import engine.runner
print('runner-import-ok')
"""
        completed = subprocess.run([sys.executable, "-c", code], cwd=PROJECT_ROOT,
                                   capture_output=True, text=True, timeout=10)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("runner-import-ok", completed.stdout)

    def test_each_inference_returns_immutable_unique_snapshots(self):
        counter = 0

        def runner():
            nonlocal counter
            counter += 1
            self.input_file.write_bytes(f"input-{counter}".encode())
            self.output_file.write_bytes(f"output-{counter}".encode())
            return {"input_path": str(self.input_file), "output_path": str(self.output_file),
                    "device": "cpu", "elapsed_seconds": 0.125,
                    "evidence": {"folds": 1, "input_shape": [4, 5],
                                 "display_window_normalized": [-1.0, 1.0],
                                 "private_path": "must not leak"}}

        self.server.runner = runner
        _, first = self.post_infer()
        first_input_url, first_output_url = first["input_url"], first["output_url"]
        _, second = self.post_infer()
        self.assertNotEqual(first_input_url, second["input_url"])
        self.assertNotEqual(first_output_url, second["output_url"])
        for route, expected in ((first_input_url, b"input-1"),
                                (first_output_url, b"output-1"),
                                (second["input_url"], b"input-2"),
                                (second["output_url"], b"output-2")):
            self.connection.request("GET", route)
            response = self.connection.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.read(), expected)
        self.assertEqual(second["evidence"]["folds"], 1)
        self.assertNotIn("private_path", second["evidence"])
        self.assertEqual(second["evidence"]["device"], "cpu")

    def test_live_evidence_separates_inference_and_snapshot_ids(self):
        run_id = "0123456789abcdef0123456789abcdef"
        source_dir = self.outputs / "live_runs" / run_id
        source_dir.mkdir(parents=True)
        source_input = source_dir / "input.png"
        source_output = source_dir / "output.png"
        source_input.write_bytes(b"runner input")
        source_output.write_bytes(b"runner output")
        self.server.runner = lambda: {
            "input_path": str(source_input), "output_path": str(source_output),
            "device": "cpu", "elapsed_seconds": 0.1,
            "evidence": {"run_id": run_id, "folds": 1},
        }
        status, result = self.post_infer()
        self.assertEqual(status, 200)
        evidence = result["evidence"]
        self.assertEqual(evidence["inference_run_id"], run_id)
        self.assertEqual(evidence["run_id"], run_id)
        self.assertNotEqual(evidence["snapshot_id"], run_id)
        input_token = result["input_url"].rsplit("/", 1)[-1]
        output_token = result["output_url"].rsplit("/", 1)[-1]
        self.assertEqual(self.server.artifact_path(input_token).parent.name, evidence["snapshot_id"])
        self.assertEqual(self.server.artifact_path(output_token).parent.name, evidence["snapshot_id"])
        self.assertIn("immutable server snapshots", evidence["artifact_binding"])

    def test_live_evidence_omits_unverified_adapter_run_id(self):
        self.server.runner = lambda: {
            "input_path": str(self.input_file), "output_path": str(self.output_file),
            "evidence": {"run_id": "not-a-verified-run-id"},
        }
        status, result = self.post_infer()
        self.assertEqual(status, 200)
        self.assertNotIn("inference_run_id", result["evidence"])
        self.assertNotIn("run_id", result["evidence"])
        self.assertIn("snapshot_id", result["evidence"])

    def test_busy_inference_returns_409_without_running_second_request(self):
        started = threading.Event()
        release = threading.Event()
        calls = 0

        def runner():
            nonlocal calls
            calls += 1
            started.set()
            release.wait(2)
            return {"input_path": str(self.input_file), "output_path": str(self.output_file)}

        self.server.runner = runner
        first_result = []
        first_connection = HTTPConnection("127.0.0.1", self.server.server_port)
        first_thread = threading.Thread(target=lambda: first_result.append(
            self.post_infer(connection=first_connection)))
        first_thread.start()
        self.assertTrue(started.wait(1))
        status, payload = self.post_infer()
        self.assertEqual(status, 409)
        self.assertIn("busy", payload["message"].lower())
        release.set()
        first_thread.join(timeout=2)
        first_connection.close()
        self.assertEqual(calls, 1)

    def test_research_infer_returns_memory_pngs_and_does_not_write_outputs(self):
        def research_runner(array):
            return {"prediction": np.tanh(array), "device": "cpu",
                    "elapsed_seconds": 0.012,
                    "evidence": {"folds": 1, "model": "test-single-fold",
                                 "test_time_augmentation": False}}

        self.server.research_runner = research_runner
        array = np.arange(20, dtype="<f4").reshape(4, 5)
        before = {p.relative_to(self.outputs) for p in self.outputs.rglob("*")}
        status, result = self.post_research(self.npy_bytes(array))
        after = {p.relative_to(self.outputs) for p in self.outputs.rglob("*")}
        self.assertEqual(status, 200)
        self.assertEqual(result["kind"], "research")
        self.assertEqual(result["evidence"]["input_shape"], [4, 5])
        self.assertIs(result["evidence"]["test_time_augmentation"], False)
        self.assertIn("unverified", result["evidence"]["limitations"].lower())
        self.assertNotIn("source_path", result["evidence"])
        self.assertEqual(before, after)
        for key in ("input_png_base64", "output_png_base64"):
            png = base64.b64decode(result[key], validate=True)
            self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))

    def test_research_display_window_handles_extreme_finite_float32(self):
        self.server.research_runner = lambda array: {"prediction": array, "device": "cpu"}
        array = np.array([[-3e38, 3e38]], dtype="<f4")
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            status, result = self.post_research(self.npy_bytes(array))
        self.assertEqual(status, 200)
        self.assertEqual(caught, [])
        window = result["evidence"]["display_window_normalized"]
        self.assertTrue(all(np.isfinite(window)))
        self.assertLess(window[0], window[1])
        png = base64.b64decode(result["input_png_base64"], validate=True)
        from PIL import Image
        with Image.open(io.BytesIO(png)) as image:
            self.assertEqual([image.getpixel((x, 0)) for x in range(2)], [0, 255])

    def test_research_evidence_does_not_treat_non_boolean_augmentation_as_fact(self):
        self.server.research_runner = lambda array: {
            "prediction": array,
            "evidence": {"test_time_augmentation": "false"},
        }
        status, result = self.post_research(self.npy_bytes(np.arange(6, dtype="<f4").reshape(2, 3)))
        self.assertEqual(status, 200)
        self.assertNotIn("test_time_augmentation", result["evidence"])

    def test_research_infer_requires_both_dedicated_headers(self):
        self.server.research_runner = lambda array: {"prediction": array}
        valid = self.npy_bytes(np.arange(6, dtype="<f4").reshape(2, 3))
        status, _ = self.post_research(valid, headers={"X-OpenL-Request": ""})
        self.assertEqual(status, 403)
        status, _ = self.post_research(valid, headers={"X-OpenL-Input": "other"})
        self.assertEqual(status, 400)

    def test_research_infer_rejects_invalid_npy_without_invoking_runner(self):
        calls = []
        self.server.research_runner = lambda array: calls.append(True)
        malformed = [
            b"not an npy file",
            self.npy_bytes(np.array([[1, 2], [3, np.nan]], dtype="<f4")),
            self.npy_bytes(np.ones((2, 3), dtype="<f4")),
            self.npy_bytes(np.arange(6, dtype="<f8").reshape(2, 3)),
            self.npy_bytes(np.asfortranarray(np.arange(6, dtype="<f4").reshape(2, 3))),
            self.npy_bytes(np.arange(6, dtype="<f4").reshape(2, 3)) + b"x",
        ]
        for payload in malformed:
            with self.subTest(length=len(payload)):
                status, _ = self.post_research(payload)
                self.assertEqual(status, 400)
        self.assertFalse(calls)

    def test_research_runner_errors_are_not_misreported_as_input_or_transfer_errors(self):
        payload = self.npy_bytes(np.arange(6, dtype="<f4").reshape(2, 3))
        for error in (ValueError("private/path/model"), TimeoutError("private/path/model")):
            with self.subTest(error=type(error).__name__):
                def fail(_array):
                    raise error
                self.server.research_runner = fail
                status, result = self.post_research(payload)
                self.assertEqual(status, 500)
                self.assertEqual(result["message"], f"Research inference failed: {type(error).__name__}.")
                self.assertNotIn("private", json.dumps(result))
        self.server.research_runner = lambda array: {"prediction": array}
        status, _ = self.post_research(payload)
        self.assertEqual(status, 200, "failed runs must release the inference lock")

    def test_research_infer_rejects_oversize_and_object_npy(self):
        calls = []
        self.server.research_runner = lambda array: calls.append(True)
        object_data = self.object_npy_bytes()
        status, _ = self.post_research(object_data)
        self.assertEqual(status, 400)
        request = (f"POST /api/research/infer HTTP/1.1\r\nHost: 127.0.0.1:{self.server.server_port}\r\n"
                   "X-OpenL-Request: 1\r\nX-OpenL-Input: normalized-f32-v1\r\n"
                   "Content-Type: application/octet-stream\r\nContent-Length: 2097153\r\n\r\n").encode()
        with socket.create_connection(("127.0.0.1", self.server.server_port), timeout=2) as sock:
            sock.sendall(request)
            response = sock.recv(2048)
        self.assertIn(b"413", response)
        self.assertFalse(calls)

    def test_research_infer_rejects_oversized_header_without_running(self):
        self.server.research_runner = lambda array: self.fail("runner must not be called")
        body = b"\x93NUMPY\x01\x00" + (10 * 1024 + 1).to_bytes(2, "little")
        status, _ = self.post_research(body)
        self.assertEqual(status, 400)

    def test_research_infer_checks_dimensions_before_payload_length(self):
        calls = []
        self.server.research_runner = lambda array: calls.append(True)
        payload = self.npy_bytes(np.arange(513, dtype="<f4").reshape(513, 1))
        status, _ = self.post_research(payload)
        self.assertEqual(status, 400)
        self.assertFalse(calls)

    def test_research_infer_rejects_duplicate_content_length(self):
        payload = self.npy_bytes(np.arange(6, dtype="<f4").reshape(2, 3))
        request = (f"POST /api/research/infer HTTP/1.1\r\nHost: 127.0.0.1:{self.server.server_port}\r\n"
                   f"X-OpenL-Request: 1\r\nX-OpenL-Input: normalized-f32-v1\r\n"
                   "Content-Type: application/octet-stream\r\n"
                   f"Content-Length: {len(payload)}\r\nContent-Length: {len(payload)}\r\n\r\n").encode()
        with socket.create_connection(("127.0.0.1", self.server.server_port), timeout=2) as sock:
            sock.sendall(request)
            response = sock.recv(2048)
        self.assertIn(b"400", response)

    def test_research_infer_times_out_on_partial_body(self):
        request = (f"POST /api/research/infer HTTP/1.1\r\nHost: 127.0.0.1:{self.server.server_port}\r\n"
                   "X-OpenL-Request: 1\r\nX-OpenL-Input: normalized-f32-v1\r\n"
                   "Content-Type: application/octet-stream\r\nContent-Length: 32\r\n\r\n").encode()
        with patch.object(server_module, "RESEARCH_READ_TIMEOUT_SECONDS", 0.1):
            with socket.create_connection(("127.0.0.1", self.server.server_port), timeout=2) as sock:
                sock.sendall(request)
                response = sock.recv(2048)
        self.assertIn(b"408", response)

    def test_server_closes_slow_partial_request_headers(self):
        with patch.object(server_module, "RESEARCH_READ_TIMEOUT_SECONDS", 0.1):
            with socket.create_connection(("127.0.0.1", self.server.server_port), timeout=2) as sock:
                sock.sendall(b"POST /api/research/infer HTTP/1.1\r\nHost:")
                sock.settimeout(1)
                response = sock.recv(64)
        self.assertEqual(response, b"")

    def test_header_timeout_does_not_limit_long_inference(self):
        def runner(array):
            threading.Event().wait(0.2)
            return {"prediction": array}

        self.server.research_runner = runner
        payload = self.npy_bytes(np.arange(6, dtype="<f4").reshape(2, 3))
        with patch.object(server_module, "RESEARCH_READ_TIMEOUT_SECONDS", 0.1):
            status, result = self.post_research(payload)
        self.assertEqual(status, 200)
        self.assertEqual(result["kind"], "research")

    def test_status_reports_research_readiness_separately(self):
        self.server.status_provider = lambda: {"model_ready": False, "research_ready": True,
                                               "model_loaded": True,
                                               "research_message": "Research weights are available."}
        status, payload = self.get_json("/api/status")
        self.assertEqual(status, 200)
        self.assertEqual(payload["service"], "openl-mri-research-demo")
        self.assertFalse(payload["model_ready"])
        self.assertTrue(payload["research_ready"])
        self.assertTrue(payload["model_loaded"])
        self.assertIn("Research weights", payload["research_message"])

    def test_identity_does_not_invoke_status_provider(self):
        def fail_status():
            raise AssertionError("identity must not initialize inference dependencies")

        self.server.status_provider = fail_status
        status, payload = self.get_json("/api/identity")
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"service": "openl-mri-research-demo"})

    def test_status_provider_failure_does_not_claim_either_inference_is_ready(self):
        def fail_status():
            raise RuntimeError("status check failed")

        self.server.status_provider = fail_status
        status, payload = self.get_json("/api/status")
        self.assertEqual(status, 200)
        self.assertFalse(payload["model_ready"])
        self.assertFalse(payload["research_ready"])
        self.assertEqual(payload["device"], "unavailable")
        self.assertIn("status check failed", payload["research_message"])

    def test_runner_status_reports_prerequisites_without_claiming_loaded_model(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            source = root / "source.dcm"
            weights = root / "weights.pt"
            source.write_bytes(b"present source")
            weights.write_bytes(b"present but intentionally invalid weights")
            fake_torch = types.ModuleType("torch")
            fake_torch.cuda = types.SimpleNamespace(is_available=lambda: False)
            fake_pydicom = types.ModuleType("pydicom")
            fake_smp = types.ModuleType("segmentation_models_pytorch")
            with patch.object(runner_module, "SOURCE", source), \
                    patch.object(runner_module, "WEIGHTS", weights), \
                    patch.dict(sys.modules, {"torch": fake_torch, "pydicom": fake_pydicom,
                                             "segmentation_models_pytorch": fake_smp}):
                status = runner_module.get_status()
                with patch.object(runner_module, "_predictor", object()):
                    loaded_status = runner_module.get_status()
                source.unlink()
                status_without_fixed_sample = runner_module.get_status()
            self.assertTrue(status["model_ready"])
            self.assertTrue(status["research_ready"])
            self.assertFalse(status["model_loaded"])
            self.assertTrue(loaded_status["model_loaded"])
            self.assertIn("模型已加载", loaded_status["message"])
            self.assertNotIn("首次推理时加载", loaded_status["message"])
            self.assertIn("首次推理时加载并校验", status["message"])
            self.assertIn("首次推理时加载并校验", status["research_message"])
            self.assertNotIn("推理完成", status["message"])
            self.assertFalse(status_without_fixed_sample["model_ready"])
            self.assertTrue(status_without_fixed_sample["research_ready"])
            self.assertIn("缺少固定样本", status_without_fixed_sample["message"])

    def test_runner_status_rejects_missing_image_dependency(self):
        with patch.dict(sys.modules, {"PIL": None}):
            status = runner_module.get_status()
        self.assertFalse(status["model_ready"])
        self.assertFalse(status["research_ready"])
        self.assertIn("缺少推理依赖", status["message"])

    def test_research_and_fixed_inference_share_busy_lock(self):
        started = threading.Event()
        release = threading.Event()
        self.server.research_runner = lambda array: (started.set(), release.wait(2),
                                                      {"prediction": array})[2]
        array_payload = self.npy_bytes(np.arange(6, dtype="<f4").reshape(2, 3))
        first_connection = HTTPConnection("127.0.0.1", self.server.server_port)
        first_result = []
        first_thread = threading.Thread(target=lambda: first_result.append(
            self.post_research(array_payload, connection=first_connection)))
        first_thread.start()
        self.assertTrue(started.wait(1))
        self.server.runner = lambda: {"input_path": str(self.input_file),
                                      "output_path": str(self.output_file)}
        status, payload = self.post_infer()
        self.assertEqual(status, 409)
        self.assertIn("busy", payload["message"].lower())
        release.set()
        first_thread.join(timeout=2)
        first_connection.close()
        self.assertEqual(first_result[0][0], 200)

    def test_server_rejects_non_loopback_binding(self):
        with self.assertRaises(ValueError):
            create_server(host="0.0.0.0", port=0, web_root=self.web,
                          data_root=self.outputs, manifest_path=self.manifest)

    def test_default_paths_are_repository_relative(self):
        self.assertEqual(PROJECT_ROOT, Path(__file__).resolve().parents[1])
        self.assertEqual(WEB_ROOT, PROJECT_ROOT / "web")
        self.assertEqual(DATA_ROOT, PROJECT_ROOT / "data" / "outputs")
        self.assertEqual(MANIFEST_PATH, PROJECT_ROOT / "data" / "outputs" / "manifest.json")


if __name__ == "__main__":
    unittest.main()
