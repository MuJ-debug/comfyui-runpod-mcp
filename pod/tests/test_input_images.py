"""Exercise input staging through the bridge with fake R2, DNS, and ComfyUI."""

import io
import json
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch
from urllib.error import HTTPError, URLError

from PIL import Image

POD_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(POD_DIR))
import input_images
import model_download
import sidecar
import storage
sys.path.pop(0)

JOB_ID = "11111111-1111-4111-8111-111111111111"
PROMPT_ID = "22222222-2222-4222-8222-222222222222"
IMAGE_URL = "https://images.example/pose.png?version=1"
R2_KEY = "outputs/image-job/000.png"
R2_ENV = {
    "R2_ENDPOINT": "https://account.r2.cloudflarestorage.com",
    "R2_BUCKET_NAME": "test-bucket",
    "R2_ACCESS_KEY_ID": "test-key",
    "R2_SECRET_ACCESS_KEY": "test-secret",
}


def png_bytes():
    stream = io.BytesIO()
    Image.new("RGB", (8, 12), "green").save(stream, format="PNG")
    return stream.getvalue()


def load_image(slot):
    return {"class_type": "LoadImage", "inputs": {"image": "{{" + slot + "}}"}}


def dns_entry(address):
    family = socket.AF_INET6 if ":" in address else socket.AF_INET
    return family, socket.SOCK_STREAM, 0, "", (address, 443)


def http_response(content=b"", *, status=200, **headers):
    response = Mock(status=status)
    response.getheader.side_effect = lambda name, default=None: headers.get(name.lower().replace("-", "_"), default)
    response.read1.side_effect = io.BytesIO(content).read
    return response


class StagingTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.comfy_dir = self.directory / "comfy"
        self.input_dir = self.comfy_dir / "input"
        self.enterContext(patch.multiple(sidecar, COMFY_DIR=self.comfy_dir, STATE_DIR=self.directory))
        self.enterContext(patch.multiple(storage, COMFY_DIR=self.comfy_dir, STATE_DIR=self.directory))
        self.enterContext(patch.dict(storage.os.environ, R2_ENV))
        self.runtime = Mock()

    def r2_transfer(self, command, **kwargs):
        self.assertEqual(command[:-1], [
            "prlimit", f"--fsize={input_images.MAX_IMAGE_BYTES}:{input_images.MAX_IMAGE_BYTES}", "--",
            "s5cmd", "--endpoint-url", R2_ENV["R2_ENDPOINT"], "--retry-count", "3",
            "cp", "--raw", f"s3://test-bucket/{R2_KEY}",
        ])
        self.assertEqual(kwargs["timeout"], 45)
        self.assertEqual(Path(command[-1]).parent.parent, self.input_dir)
        self.assertEqual(kwargs["env"]["AWS_ACCESS_KEY_ID"], R2_ENV["R2_ACCESS_KEY_ID"])
        Path(command[-1]).write_bytes(png_bytes())
        return subprocess.CompletedProcess(command, 0, b"", b"")

    def test_places_r2_image_before_prompt_and_removes_it_after_success(self):
        graph = {"1": load_image("pose"), "2": load_image("pose"),
                 "3": {"class_type": "SaveImage", "inputs": {"images": ["1", 0]}}}
        filename = f"mcp-{JOB_ID}-pose.png"
        output = self.comfy_dir / "output" / "pose.png"
        output.parent.mkdir(parents=True)
        output.write_bytes(png_bytes())
        history = {"status": {"completed": True}, "outputs": {
            "3": {"images": [{"type": "output", "filename": output.name, "subfolder": ""}]},
        }}

        def comfy(path, body=None):
            self.assertEqual((self.input_dir / filename).read_bytes(), png_bytes())
            if path == "/prompt":
                self.assertEqual(body, {"prompt": graph, "client_id": JOB_ID})
                for node_id in ("1", "2"):
                    self.assertEqual(body["prompt"][node_id]["inputs"]["image"], filename)
                return {"prompt_id": PROMPT_ID}
            self.assertEqual(path, f"/history/{PROMPT_ID}")
            return {PROMPT_ID: history}

        with (
            patch.object(storage.subprocess, "run", side_effect=self.r2_transfer) as r2,
            patch.object(sidecar, "comfy", side_effect=comfy),
            patch.object(sidecar, "upload") as upload,
            patch.object(sidecar, "thumbnail", return_value=False),
        ):
            self.assertEqual(sidecar.generation(self.runtime, JOB_ID, {
                "workflow": graph, "input_images": {"pose": {"r2_key": R2_KEY}},
            }), {"outputs": [{"key": f"outputs/{JOB_ID}/000.png", "filename": output.name,
                              "content_type": "image/png", "size_bytes": output.stat().st_size}]})
        r2.assert_called_once()
        upload.assert_called_once_with(output, f"outputs/{JOB_ID}/000.png", "image/png")
        self.assertEqual(list(self.input_dir.iterdir()), [])
        self.assertEqual(self.runtime.update.call_args_list, [
            call(JOB_ID, prompt_id=PROMPT_ID), call(JOB_ID, status="uploading"),
        ])

    def test_downloads_https_through_pinned_public_addresses_and_redirects(self):
        graph = {"1": load_image("pose")}
        staged = []
        redirect = http_response(status=302, location="https://cdn.example/file")
        success = http_response(png_bytes(), content_type="image/png; binary=1", content_length=str(len(png_bytes())))
        with (
            patch.object(model_download.socket, "getaddrinfo", side_effect=[
                [dns_entry("8.8.8.8")], [dns_entry("2606:4700::1111")],
            ]) as dns,
            patch.object(model_download, "PinnedHTTPSConnection") as connect,
        ):
            connect.return_value.getresponse.side_effect = [redirect, success]
            input_images.stage_input_images(self.input_dir, JOB_ID, graph, {"pose": {"url": IMAGE_URL}}, staged)
        self.assertEqual([args[0] for args, _ in dns.call_args_list], ["images.example", "cdn.example"])
        self.assertEqual([args[:2] for args, _ in connect.call_args_list], [
            ("images.example", "8.8.8.8"), ("cdn.example", "2606:4700::1111"),
        ])
        self.assertEqual([args[:2] for args, _ in connect.return_value.request.call_args_list], [
            ("GET", "/pose.png?version=1"), ("GET", "/file"),
        ])
        self.assertEqual(staged, [self.input_dir / graph["1"]["inputs"]["image"]])
        self.assertEqual(staged[0].read_bytes(), png_bytes())
        self.assertEqual(list(self.input_dir.iterdir()), staged)
        redirect.close.assert_called_once()
        success.close.assert_called_once()

    def test_rejects_private_dns_and_rechecks_redirects_before_connecting(self):
        for address in ("127.0.0.1", "10.0.0.3", "169.254.169.254", "::1", "fd00::1", "3fff::1"):
            with (
                self.subTest(address=address),
                patch.object(model_download.socket, "getaddrinfo", side_effect=[
                    [dns_entry("8.8.8.8")], [dns_entry("1.1.1.1"), dns_entry(address)],
                ]),
                patch.object(model_download, "PinnedHTTPSConnection") as connect,
            ):
                connect.return_value.getresponse.return_value = http_response(
                    status=307, location="https://redirect.example/pose.png",
                )
                with self.assertRaisesRegex(storage.JobError, "public internet"):
                    input_images.stage_input_images(self.input_dir, JOB_ID, {"1": load_image("pose")},
                                                    {"pose": {"url": IMAGE_URL}}, [])
                connect.assert_called_once()
                self.assertEqual(list(self.input_dir.iterdir()), [])

    def test_rejects_unsafe_sources_before_queuing(self):
        for sources in (
            None, [], {"constructor": {"r2_key": R2_KEY}}, {"../pose": {"r2_key": R2_KEY}},
            {"pose": {"r2_key": "inputs/../pose.png"}}, {"pose": {"r2_key": "outputs/%2e%2e/pose.png"}},
            {"pose": {"r2_key": "/inputs/pose.png"}}, {"pose": {"r2_key": "inputs/png"}},
            {"pose": {"r2_key": "models/pose.png"}}, {"pose": {"r2_key": R2_KEY, "url": IMAGE_URL}},
            {"pose": {"url": "https://127.0.0.1/pose.png"}}, {"pose": {"url": "https://[::1]/pose.png"}},
            {"pose": {"url": "http://images.example/pose.png"}}, {"pose": {"url": "https://user@images.example/pose.png"}},
            {f"slot{i}": {"r2_key": R2_KEY} for i in range(5)},
        ):
            with self.subTest(sources=sources):
                handler = object.__new__(sidecar.Handler)
                handler.path = "/jobs"
                handler.server = Mock()
                handler.server.runtime.inspect.return_value = ("ready", 0, None)
                handler.auth = Mock(return_value=True)
                handler.read_body = Mock(return_value={"workflow": {"1": load_image("pose")}, "input_images": sources})
                handler.reply = Mock()
                handler.do_POST()
                self.assertEqual(handler.reply.call_args.args[0], 400)
                handler.server.runtime.submit.assert_not_called()
        self.assertFalse(self.input_dir.exists())

    def test_rejects_unbound_slots_and_symlinked_input_directory(self):
        sources = {"pose": {"r2_key": R2_KEY}}
        with patch.object(storage.subprocess, "run") as transfer:
            with self.assertRaisesRegex(storage.JobError, "LoadImage.image"):
                input_images.stage_input_images(self.input_dir, JOB_ID, {"1": load_image("other")}, sources, [])
            self.input_dir.parent.mkdir()
            self.input_dir.symlink_to(self.directory, target_is_directory=True)
            with self.assertRaisesRegex(storage.JobError, "Symlinks"):
                input_images.stage_input_images(self.input_dir, JOB_ID, {"1": load_image("pose")}, sources, [])
            transfer.assert_not_called()

    def test_caps_https_downloads_and_rejects_bad_responses(self):
        payload = png_bytes()
        for response, message in (
            (http_response(payload, content_type="image/png", content_length="1000"), "size limit"),
            (http_response(payload * 4, content_type="image/png"), "size limit"),
            (http_response(payload, content_type="image/png", content_length=str(len(payload) + 1)), "incomplete"),
            (http_response(payload, content_type="text/html"), "Content-Type"),
            (http_response(payload, content_type="image/jpeg"), "does not match"),
            (http_response(b"broken", content_type="image/png"), "not a readable"),
        ):
            with (
                self.subTest(message=message),
                patch.object(input_images, "MAX_IMAGE_BYTES", len(payload) * 2),
                patch.object(model_download.socket, "getaddrinfo", return_value=[dns_entry("8.8.8.8")]),
                patch.object(model_download, "PinnedHTTPSConnection") as connect,
            ):
                connect.return_value.getresponse.return_value = response
                with self.assertRaisesRegex(storage.JobError, message):
                    input_images.stage_input_images(self.input_dir, JOB_ID, {"1": load_image("pose")},
                                                    {"pose": {"url": IMAGE_URL}}, [])
                self.assertEqual(list(self.input_dir.iterdir()), [])

    def test_rejects_excessive_pixels_and_animated_inputs(self):
        png = self.directory / "test.png"
        png.write_bytes(png_bytes())
        with patch.object(input_images, "MAX_IMAGE_PIXELS", 95), self.assertRaisesRegex(storage.JobError, "still input"):
            input_images.validate_file(png, "image/png")
        webp = self.directory / "test.webp"
        with Image.new("RGB", (8, 12), "green") as first, Image.new("RGB", (8, 12), "blue") as second:
            first.save(webp, save_all=True, append_images=[second], duration=50)
        with self.assertRaisesRegex(storage.JobError, "still input"):
            input_images.validate_file(webp, "image/webp")

    def test_cleans_up_when_later_r2_pull_is_missing_or_exceeds_the_limit(self):
        for message, error in ((b"NoSuchKey", "not found"), (b"file size limit exceeded", "size limit")):
            with self.subTest(error=error):
                def transfer(command, **kwargs):
                    if command[-2].endswith(R2_KEY):
                        return self.r2_transfer(command, **kwargs)
                    Path(command[-1]).write_bytes(b"partial download")
                    return subprocess.CompletedProcess(command, 1, b"", message)

                with patch.object(storage.subprocess, "run", side_effect=transfer), patch.object(sidecar, "comfy") as comfy:
                    with self.assertRaisesRegex(storage.JobError, f'Input image "other".*{error}'):
                        sidecar.generation(self.runtime, JOB_ID, {
                            "workflow": {"1": load_image("pose"), "2": load_image("other")},
                            "input_images": {"pose": {"r2_key": R2_KEY}, "other": {"r2_key": "inputs/other.png"}},
                        })
                comfy.assert_not_called()
                self.assertEqual(list(self.input_dir.iterdir()), [])

    def test_removes_staged_files_on_prompt_rejection_or_execution_failure(self):
        for error, response in (
            ("rejected the graph", HTTPError("/prompt", 400, "invalid prompt", {}, None)),
            ("execution failed", {"prompt_id": PROMPT_ID}),
        ):
            with (
                self.subTest(error=error),
                patch.object(storage.subprocess, "run", side_effect=self.r2_transfer),
                patch.object(sidecar, "comfy", side_effect=[response, {PROMPT_ID: {"status": {"status_str": "error"}}}]),
            ):
                with self.assertRaisesRegex(storage.JobError, error):
                    sidecar.generation(self.runtime, JOB_ID, {
                        "workflow": {"1": load_image("pose")}, "input_images": {"pose": {"r2_key": R2_KEY}},
                    })
                self.assertEqual(list(self.input_dir.iterdir()), [])

    def test_preserves_input_if_prompt_acceptance_is_unknown(self):
        with (
            patch.object(storage.subprocess, "run", side_effect=self.r2_transfer),
            patch.object(sidecar, "comfy", side_effect=URLError("connection interrupted")),
        ):
            with self.assertRaises(URLError):
                sidecar.generation(self.runtime, JOB_ID, {
                    "workflow": {"1": load_image("pose")}, "input_images": {"pose": {"r2_key": R2_KEY}},
                })
        self.assertEqual(list(self.input_dir.iterdir()), [self.input_dir / f"mcp-{JOB_ID}-pose.png"])

    def test_bootstrap_pulls_model_patches_and_sync_uploads_changes(self):
        relative = "model_patches/controlnet.safetensors"
        model_key = f"models/{relative}"
        profile_dir = self.directory / "profiles"
        profile_dir.mkdir()
        (profile_dir / "pose.json").write_text(json.dumps({"models": [{"path": relative}]}))

        def transfer(command, **kwargs):
            if command[-2] == "s3://test-bucket/profiles/pose.json":
                return subprocess.CompletedProcess(command, 1, b"", b"NoSuchKey")
            self.assertEqual(command[-3:-1], ["--raw", f"s3://test-bucket/{model_key}"])
            Path(command[-1]).write_bytes(b"controlnet data")
            return subprocess.CompletedProcess(command, 0, b"", b"")

        with patch.object(storage.subprocess, "run", side_effect=transfer):
            storage.sync_profile("pose", profile_dir)
        local = self.comfy_dir / "models" / relative
        baseline = storage.json_file(self.directory / "sync_baseline.json")
        self.assertEqual(local.read_bytes(), b"controlnet data")
        self.assertEqual(baseline, {model_key: storage.signature(local)})
        self.runtime.baseline = baseline
        self.runtime.storage_lock = threading.Lock()
        with patch.object(sidecar, "upload") as upload:
            self.assertEqual(sidecar.sync_assets(self.runtime, JOB_ID, {}), {"synced_objects": 0})
            upload.assert_not_called()
            local.write_bytes(b"updated controlnet data")
            self.assertEqual(sidecar.sync_assets(self.runtime, JOB_ID, {}), {"synced_objects": 1})
            upload.assert_called_once_with(local, model_key, None)
