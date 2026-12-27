import hashlib
import json
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

import engine.runner as runner
from engine.samples import SAMPLE_ROOT, SAMPLES
from server import create_server


class PublicSampleTests(unittest.TestCase):
    def test_bundled_sample_hashes(self):
        for sample, expected in SAMPLES.items():
            with self.subTest(sample=sample):
                self.assertEqual(hashlib.sha256((SAMPLE_ROOT / f'{sample}.dcm').read_bytes()).hexdigest(), expected)

    def test_hash_mismatch_stops_before_dicom_read(self):
        with patch.dict(runner.SAMPLES, {'slice-24': '0' * 64}):
            with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
                runner.run_inference('slice-24')

    def test_sample_endpoints_reject_invalid_selection(self):
        calls = []
        def fake_runner(**kwargs):
            calls.append(kwargs)
            return {'sample_id': 'incorrect'}
        server = create_server(port=0, runner=fake_runner)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        conn = HTTPConnection('127.0.0.1', server.server_port)
        try:
            conn.request('GET', '/api/samples')
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual({x['id'] for x in json.loads(response.read())['samples']}, set(SAMPLES))
            for query in ('sample=../secret', 'sample=slice-24&sample=slice-30', 'sample=unknown', 'other=1'):
                conn.request('POST', '/api/infer?' + query, headers={'X-OpenL-Request': '1'})
                response = conn.getresponse()
                self.assertEqual(response.status, 400, query)
                response.read()
            self.assertEqual(calls, [])
            conn.request('POST', '/api/infer?sample=slice-24', headers={'X-OpenL-Request': '1'})
            response = conn.getresponse()
            self.assertEqual(response.status, 500)  # runner must confirm requested sample
            response.read()
            self.assertEqual(calls, [{'sample_id': 'slice-24'}])
        finally:
            conn.close()
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == '__main__':
    unittest.main()
