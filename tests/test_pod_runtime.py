"""Pod runtime tests using in-memory HTTP and mocked external services."""

import http.client
import io
import json
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch
from urllib.error import HTTPError

# The container imports these modules as siblings of the sidecar script.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pod"))
import model_download
import sidecar
import storage
sys.path.pop(0)


BRIDGE_TOKEN = "sidecar-test-token"
PROMPT_ID = "11111111-1111-4111-8111-111111111111"
R2_ENV = {
    "R2_ENDPOINT": "https://example.r2.cloudflarestorage.com",
    "R2_BUCKET_NAME": "test-bucket",
    "R2_ACCESS_KEY_ID": "test-key",
    "R2_SECRET_ACCESS_KEY": "test-secret",
}


class MemorySocket:
    def __init__(self, incoming):
        self.incoming = incoming
        self.outgoing = bytearray()

    def settimeout(self, _seconds):
        pass

    def makefile(self, _mode, _buffering=None):
        return io.BytesIO(self.incoming)

    def sendall(self, data):
        self.outgoing.extend(data)


class PodRuntimeTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.comfy_dir = root / "comfy"
        self.boot_file = root / "boot.json"
        self.enterContext(patch.multiple(
            sidecar, COMFY_DIR=self.comfy_dir, STATE_DIR=root, BOOTSTRAP_STATE=self.boot_file,
        ))
        self.now = 0
        self.runtime = sidecar.Runtime(idle_seconds=10, boot_seconds=60, clock=lambda: self.now)
        self.addCleanup(self.runtime.executor.shutdown)

    def request(self, method, path, *, authorization=None, body=None):
        headers = ["Host: pod.example"]
        payload = b""
        if authorization is not None:
            headers.append(f"Authorization: {authorization}")
        if body is not None:
            payload = json.dumps(body).encode()
            headers.extend(["Content-Type: application/json", f"Content-Length: {len(payload)}"])
        raw = "\r\n".join([f"{method} {path} HTTP/1.0", *headers, "", ""]).encode() + payload
        connection = MemorySocket(raw)
        sidecar.Handler(connection, ("127.0.0.1", 12345), SimpleNamespace(
            bridge_token=BRIDGE_TOKEN, runtime=self.runtime,
        ))
        response = http.client.HTTPResponse(MemorySocket(connection.outgoing))
        response.begin()
        with response:
            return response.status, response.headers, json.loads(response.read())

    def authed(self, method, path, **kwargs):
        return self.request(method, path, authorization=f"Bearer {BRIDGE_TOKEN}", **kwargs)

    def test_auth_uses_constant_time_digest_comparison(self):
        for header in (None, "", "Basic test", "Bearer", "Bearer  test", "Bearer test,other"):
            with self.subTest(header=header):
                self.assertFalse(sidecar.authorized(header, BRIDGE_TOKEN))
        self.assertFalse(sidecar.authorized(f"Bearer {BRIDGE_TOKEN}", ""))
        with patch.object(sidecar.hmac, "compare_digest", wraps=sidecar.hmac.compare_digest) as compare:
            self.assertTrue(sidecar.authorized(f"bEaReR {BRIDGE_TOKEN}", BRIDGE_TOKEN))
            self.assertFalse(sidecar.authorized("Bearer wrong", BRIDGE_TOKEN))
            self.assertEqual(compare.call_count, 2)
            for left, right in (args for args, _kwargs in compare.call_args_list):
                self.assertIsInstance(left, bytes)
                self.assertIsInstance(right, bytes)
                self.assertEqual((len(left), len(right)), (32, 32))

    def test_public_ping_and_authenticated_routes(self):
        status, headers, data = self.request("GET", "/ping")
        self.assertEqual((status, data), (200, {"ok": True}))
        self.assertEqual(headers["Cache-Control"], "no-store")
        for method, path in (
            ("GET", "/health"), ("GET", f"/jobs/{PROMPT_ID}"), ("POST", "/jobs"),
            ("POST", "/models/download"), ("POST", "/sync-to-r2"),
        ):
            for authorization in (None, "Basic test", "Bearer wrong"):
                with self.subTest(method=method, path=path, authorization=authorization):
                    status, headers, data = self.request(method, path, authorization=authorization)
                    self.assertEqual((status, data), (401, {"error": "Unauthorized."}))
                    self.assertEqual(headers["WWW-Authenticate"], 'Bearer realm="comfy-bridge"')
        status, _, data = self.authed("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(data, {
            "status": "booting", "queue_depth": None, "idle_shutdown_seconds": None, "active_jobs": 0,
        })
        self.assertEqual(self.authed("GET", f"/jobs/{PROMPT_ID}")[0], 404)
        self.assertEqual(self.authed("POST", "/jobs", body={"workflow": {"1": {}}})[0], 503)

    def test_submit_generation_uploads_output_then_persists_job_metadata(self):
        storage.write_json(self.boot_file, {"status": "starting_comfyui"})
        media = self.comfy_dir / "output" / "nested" / "render.png"
        media.parent.mkdir(parents=True)
        media.write_bytes(b"test image bytes")
        graph = {"1": {"class_type": "SaveImage", "inputs": {}}}
        entry = {"filename": media.name, "subfolder": "nested", "type": "output"}
        uploaded = {}

        def comfy_response(path, data=None):
            if path == "/queue":
                return {"queue_running": [], "queue_pending": []}
            if path == "/prompt":
                return {"prompt_id": PROMPT_ID}
            if path == f"/history/{PROMPT_ID}":
                return {PROMPT_ID: {
                    "status": {"completed": True},
                    "outputs": {"1": {"images": [entry, entry, {**entry, "type": "temp"}]}},
                }}
            raise AssertionError(f"Unexpected ComfyUI request {path!r}")

        def capture_upload(command, **_kwargs):
            uploaded[command[-1]] = (Path(command[-2]).read_bytes(), command[command.index("--content-type") + 1])
            return subprocess.CompletedProcess(command, 0, b"", b"")

        with (
            patch.dict(storage.os.environ, R2_ENV),
            patch.object(sidecar, "comfy", side_effect=comfy_response) as comfy,
            patch.object(sidecar, "thumbnail", return_value=False),
            patch.object(storage.subprocess, "run", side_effect=capture_upload),
        ):
            self.assertEqual(self.authed("POST", "/jobs", body={"workflow": {}})[0], 400)
            status, _, job = self.authed("POST", "/jobs", body={"workflow": graph})
            self.assertEqual(status, 202)
            self.assertEqual(job["status"], "queued")
            self.assertRegex(job["job_id"], sidecar.JOB_ID)
            self.runtime.executor.shutdown(wait=True)
            status, _, result = self.authed("GET", f"/jobs/{job['job_id']}")
            self.assertEqual(status, 200)

        comfy.assert_has_calls([
            call("/prompt", {"prompt": graph, "client_id": job["job_id"]}),
            call(f"/history/{PROMPT_ID}"),
        ])
        media_key = f"outputs/{job['job_id']}/000.png"
        job_object = f"s3://test-bucket/jobs/{job['job_id']}.json"
        self.assertEqual(result, {
            "kind": "generation", "job_id": job["job_id"], "prompt_id": PROMPT_ID, "status": "completed",
            "outputs": [{
                "key": media_key, "filename": "render.png", "content_type": "image/png",
                "size_bytes": len(b"test image bytes"),
            }],
        })
        self.assertEqual(list(uploaded), [f"s3://test-bucket/{media_key}", job_object])
        self.assertEqual(uploaded[f"s3://test-bucket/{media_key}"], (b"test image bytes", "image/png"))
        metadata, content_type = uploaded[job_object]
        self.assertEqual(content_type, "application/json")
        self.assertEqual(json.loads(metadata), result)
        self.assertEqual(self.runtime.active_jobs, 0)

    def test_model_download_route_rejects_invalid_category_filename_and_scheme(self):
        storage.write_json(self.boot_file, {"status": "starting_comfyui"})
        original = {"url": "https://example.com/model.bin", "category": "checkpoints", "filename": "model.bin"}
        with patch.object(self.runtime, "submit") as submit:
            for changes in (
                {"category": "../checkpoints"}, {"category": "/checkpoints"}, {"category": "models/checkpoints"},
                {"category": ""}, {"category": 123}, {"filename": "../secret"}, {"filename": "/etc/passwd"},
                {"url": "file:///etc/passwd"},
            ):
                with self.subTest(changes=changes):
                    status, _, data = self.authed("POST", "/models/download", body={**original, **changes})
                    self.assertEqual(status, 400)
                    self.assertIn("error", data)
            submit.assert_not_called()

    def test_idle_watchdog_defers_while_busy_then_deletes_pod_once(self):
        storage.write_json(self.boot_file, {"status": "starting_comfyui"})
        queue = {"queue_running": [], "queue_pending": []}
        environment = {
            "RUNPOD_POD_ID": "test-pod", "RUNPOD_API_VERSION": "v2",
            "RUNPOD_API_KEY": "provider-key", "COMFY_RUNPOD_TERMINATION_KEY": "delete-only-key",
        }
        with (
            patch.dict(sidecar.os.environ, environment, clear=True),
            patch.object(sidecar, "comfy", return_value=queue),
            patch.object(sidecar.http, "open", return_value=MagicMock()) as open_request,
        ):
            self.runtime.watchdog_tick()
            self.now = 9
            self.runtime.watchdog_tick()
            self.assertEqual(self.runtime.health()["idle_shutdown_seconds"], 1)
            self.now = 10
            queue["queue_pending"].append("webui job")
            self.runtime.watchdog_tick()
            self.now = 20
            queue["queue_pending"].clear()
            self.runtime.active_jobs = 1
            self.runtime.watchdog_tick()
            open_request.assert_not_called()

            self.runtime.active_jobs = 0
            self.now = 29
            self.runtime.watchdog_tick()
            open_request.assert_not_called()
            self.now = 30
            self.runtime.watchdog_tick()
            self.runtime.watchdog_tick()
            open_request.assert_called_once()
            request = open_request.call_args.args[0]
            self.assertEqual(request.full_url, "https://api.runpod.io/v2/pods/test-pod")
            self.assertEqual(request.get_method(), "DELETE")
            self.assertEqual(request.get_header("Authorization"), "Bearer delete-only-key")
            self.assertEqual(open_request.call_args.kwargs, {"timeout": 10})
            self.assertTrue(self.runtime.terminated)
            self.assertEqual(self.runtime.health()["status"], "stopped")

    def test_watchdog_retries_failed_delete_and_accepts_already_deleted_pod(self):
        url = "https://rest.runpod.io/v1/pods/test-pod"
        with (
            patch.dict(sidecar.os.environ, {
                "RUNPOD_POD_ID": "test-pod", "RUNPOD_API_VERSION": "v1", "RUNPOD_API_KEY": "provider-key",
            }, clear=True),
            patch.object(sidecar.http, "open", side_effect=[
                HTTPError(url, 500, "failure", {}, None), HTTPError(url, 404, "missing", {}, None),
            ]) as open_request,
        ):
            self.now = 59
            self.runtime.watchdog_tick()
            open_request.assert_not_called()
            self.now = 60
            with self.assertLogs(sidecar.log, level="WARNING"):
                self.runtime.watchdog_tick()
            self.assertFalse(self.runtime.terminating)
            self.assertFalse(self.runtime.terminated)
            self.runtime.watchdog_tick()
            self.assertTrue(self.runtime.terminated)
            self.assertEqual(open_request.call_count, 2)
            for args, _kwargs in open_request.call_args_list:
                self.assertEqual(args[0].full_url, url)
                self.assertEqual(args[0].get_method(), "DELETE")


class ModelStorageTests(unittest.TestCase):
    def test_safe_path_rejects_traversal_absolute_paths_and_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for relative in ("../secret", "a/../secret", "/etc/passwd", "a//b", "./model", "a\\b", "a/\x00", ""):
                with self.subTest(relative=relative):
                    with self.assertRaisesRegex(storage.JobError, "Invalid relative path"):
                        storage.safe_path(root, relative)
            (root / "actual").mkdir()
            (root / "link").symlink_to(root / "actual", target_is_directory=True)
            with self.assertRaisesRegex(storage.JobError, "Symlinks"):
                storage.safe_path(root, "link/model.bin")
            self.assertEqual(storage.safe_path(root, "checkpoints/model.bin"), root / "checkpoints/model.bin")

    def test_model_url_requires_https_on_port_443_without_credentials(self):
        for url in (
            "http://example.com/model", "file:///etc/passwd", "ftp://example.com/model", "//example.com/model",
            "https://user:pass@example.com/model", "https://example.com:8080/model",
            "https://example.com:invalid/model", "https://example.com/model name", "https://exa\\mple.com/model",
        ):
            with self.subTest(url=url):
                with self.assertRaisesRegex(storage.JobError, "HTTPS model URL"):
                    model_download.parse_url(url)
        parsed = model_download.parse_url("https://example.com:443/model%20name?version=1")
        self.assertEqual((parsed.hostname, parsed.port, parsed.path, parsed.query),
                         ("example.com", 443, "/model%20name", "version=1"))

    def test_model_download_rejects_nonpublic_dns_results_before_connecting(self):
        for address in ("169.254.169.254", "127.0.0.1", "10.2.3.4", "::1", "::ffff:8.8.8.8"):
            with self.subTest(address=address):
                family = socket.AF_INET6 if ":" in address else socket.AF_INET
                with (
                    patch.object(model_download.socket, "getaddrinfo", return_value=[
                        (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("8.8.8.8", 443)),
                        (family, socket.SOCK_STREAM, 0, "", (address, 443)),
                    ]),
                    patch.object(model_download, "PinnedHTTPSConnection") as connection,
                ):
                    with self.assertRaisesRegex(storage.JobError, "public internet addresses"):
                        model_download.download("https://model.example/asset", Path("unused"))
                    connection.assert_not_called()

    def test_model_download_revalidates_redirect_before_contacting_metadata_service(self):
        public_entry = (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("8.8.8.8", 443))
        private_entry = (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("169.254.169.254", 443))
        with (
            patch.object(model_download.socket, "getaddrinfo", side_effect=[[public_entry], [private_entry]]) as lookup,
            patch.object(model_download, "PinnedHTTPSConnection") as connect,
        ):
            connection = connect.return_value
            response = connection.getresponse.return_value
            response.status = 302
            response.getheader.return_value = "https://169.254.169.254/latest/meta-data/"
            with self.assertRaisesRegex(storage.JobError, "public internet addresses"):
                model_download.download("https://model.example/asset", Path("unused"), "private-token")
            self.assertEqual(lookup.call_args_list, [
                call("model.example", 443, type=socket.SOCK_STREAM),
                call("169.254.169.254", 443, type=socket.SOCK_STREAM),
            ])
            connect.assert_called_once()
            self.assertEqual(connect.call_args.args[:2], ("model.example", "8.8.8.8"))
            connection.close.assert_called_once()
            response.close.assert_called_once()

    def test_upload_invokes_s5cmd_with_raw_key_content_type_and_scoped_environment(self):
        with (
            patch.dict(storage.os.environ, {**R2_ENV, "PATH": "/usr/bin", "RUNPOD_API_KEY": "private"}, clear=True),
            patch.object(storage.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"", b"")) as run,
        ):
            storage.upload(Path("/tmp/sample data.png"), "outputs/sample [1].png", "image/png")
            with self.assertRaisesRegex(storage.JobError, "Invalid relative path"):
                storage.upload(Path("/tmp/sample data.png"), "outputs/../private.png")
        run.assert_called_once_with(
            ["s5cmd", "--endpoint-url", R2_ENV["R2_ENDPOINT"], "--retry-count", "3",
             "cp", "--raw", "--no-follow-symlinks", "--content-type", "image/png",
             "/tmp/sample data.png", "s3://test-bucket/outputs/sample [1].png"],
            env={
                "PATH": "/usr/bin", "AWS_ACCESS_KEY_ID": "test-key", "AWS_SECRET_ACCESS_KEY": "test-secret",
                "AWS_REGION": "auto", "AWS_DEFAULT_REGION": "auto", "AWS_EC2_METADATA_DISABLED": "true",
            },
            capture_output=True, timeout=1800, check=False,
        )


if __name__ == "__main__":
    unittest.main()
