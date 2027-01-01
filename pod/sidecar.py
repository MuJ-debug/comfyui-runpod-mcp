"""Authenticated ComfyUI job bridge. Run one process per pod."""
import base64
import hashlib
import hmac
import json
import logging
import math
import mimetypes
import os
import re
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from input_images import stage_input_images, validate_sources
from model_download import download, parse_url
from storage import (
    BOOTSTRAP_STATE, COMFY_DIR, MODEL_FILENAME, SLUG, STATE_DIR, JobError,
    json_file, load_profile, model_path, pull_model, safe_parts, safe_path, signature, upload, write_json,
)

BUNDLED_PROFILES = Path(__file__).resolve().parent / "profiles"
MAX_REQUEST = 288 * 1024
MAX_COMFY_METADATA = 2 * 1024 * 1024
MAX_ACTIVE_JOBS = 4
MAX_FINISHED_JOBS = 128
MAX_OUTPUTS = 500
GENERATION_TIMEOUT = 4 * 3600
JOB_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
MODEL_CATEGORY = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}(?:/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}){0,2}")
OUTPUT_TYPES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
    ".gif": "image/gif", ".avif": "image/avif", ".bmp": "image/bmp", ".tif": "image/tiff",
    ".tiff": "image/tiff", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
    ".mkv": "video/x-matroska", ".avi": "video/x-msvideo", ".m4v": "video/mp4",
    ".apng": "image/apng", ".ogv": "video/ogg",
}
log = logging.getLogger("comfy-bridge")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


http = build_opener(ProxyHandler({}), NoRedirect())


def authorized(header, token):
    if not token or not isinstance(header, str):
        return False
    match = re.fullmatch(r"Bearer ([^\s,]+)", header, re.I)
    if not match:
        return False
    return hmac.compare_digest(hashlib.sha256(match[1].encode()).digest(), hashlib.sha256(token.encode()).digest())


def comfy(path, data=None):
    password = os.environ.get("COMFY_WEBUI_PASSWORD", "")
    auth = base64.b64encode(f"comfy:{password}".encode()).decode()
    headers = {"Authorization": f"Basic {auth}", "Content-Type": "application/json"}
    body = None if data is None else json.dumps(data, ensure_ascii=False).encode()
    request = Request("http://127.0.0.1:8188" + path, data=body, headers=headers)
    with http.open(request, timeout=3) as response:
        document = response.read(MAX_COMFY_METADATA + 1)
    if len(document) > MAX_COMFY_METADATA:
        raise JobError("ComfyUI returned too much metadata.")
    return json.loads(document)


def file_records(history):
    seen = set()
    for node in history.get("outputs", {}).values():
        for values in node.values():
            if not isinstance(values, list):
                continue
            for entry in values:
                if not isinstance(entry, dict) or entry.get("type") != "output":
                    continue
                filename = entry.get("filename")
                subfolder = entry.get("subfolder", "")
                if not isinstance(filename, str) or len(safe_parts(filename)) != 1 or not isinstance(subfolder, str):
                    raise JobError("ComfyUI returned an invalid output path.")
                relative = f"{subfolder}/{filename}" if subfolder else filename
                path = safe_path(COMFY_DIR / "output", relative)
                media_type = OUTPUT_TYPES.get(path.suffix.lower())
                if media_type and path.is_file() and path not in seen:
                    seen.add(path)
                    yield path, filename, media_type


def thumbnail(path, target):
    try:
        from PIL import Image, ImageOps
    except ImportError:
        return False
    try:
        with Image.open(path) as image:
            image = ImageOps.exif_transpose(image)
            image.thumbnail((384, 384))
            image.convert("RGB").save(target, "JPEG", quality=80, optimize=True)
        return True
    except (OSError, ValueError, Image.DecompressionBombError):
        return False


def generation(runtime, job_id, body):
    staged = []
    safe_to_remove = True
    try:
        workflow = body["workflow"]
        stage_input_images(COMFY_DIR / "input", job_id, workflow, body.get("input_images", {}), staged)
        safe_to_remove = False
        try:
            submitted = comfy("/prompt", {"prompt": workflow, "client_id": job_id})
        except HTTPError as error:
            if error.code in {400, 422}:
                safe_to_remove = True
                raise JobError("ComfyUI rejected the graph. Check model filenames and node inputs in ComfyUI logs.") from error
            raise JobError(f"ComfyUI prompt submission returned HTTP {error.code}.") from error
        history, failed = wait_for_generation(runtime, job_id, submitted)
        safe_to_remove = True
        if failed:
            raise JobError("ComfyUI execution failed or was interrupted. Check the ComfyUI pod logs.")
    finally:
        # Retain files if the prompt may still be queued or running after a bridge timeout.
        if safe_to_remove:
            for path in staged:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    log.warning("Could not remove a staged input for job %s.", job_id)
    return collect_outputs(runtime, job_id, history)


def wait_for_generation(runtime, job_id, submitted):
    prompt_id = submitted.get("prompt_id")
    if not isinstance(prompt_id, str) or not JOB_ID.fullmatch(prompt_id):
        raise JobError("ComfyUI did not return a valid prompt ID.")
    runtime.update(job_id, prompt_id=prompt_id)
    deadline = time.monotonic() + GENERATION_TIMEOUT
    while time.monotonic() < deadline:
        try:
            history = comfy(f"/history/{prompt_id}").get(prompt_id)
        except (OSError, URLError):
            history = None
        if history:
            status = history.get("status", {})
            if status.get("status_str") == "error" or any(
                isinstance(message, (list, tuple)) and message and message[0] in {"execution_error", "execution_interrupted"}
                for message in status.get("messages", [])
            ):
                return history, True
            if status.get("completed") or status.get("status_str") == "success":
                return history, False
        time.sleep(2)
    raise JobError("Timed out waiting for ComfyUI history.")


def collect_outputs(runtime, job_id, history):
    runtime.update(job_id, status="uploading")
    outputs = []
    with tempfile.TemporaryDirectory(dir=STATE_DIR) as temporary:
        for index, (path, filename, media_type) in enumerate(file_records(history)):
            if index >= MAX_OUTPUTS:
                raise JobError("The workflow produced more than 500 supported outputs.")
            # Preserve the original name in metadata and make duplicate names independent.
            object_name = f"{index:03d}{path.suffix.lower()}"
            key = f"outputs/{job_id}/{object_name}"
            upload(path, key, media_type)
            output_item = {"key": key, "filename": filename, "content_type": media_type, "size_bytes": path.stat().st_size}
            preview = Path(temporary) / f"{index}.jpg"
            if media_type.startswith("image/") and thumbnail(path, preview):
                preview_key = f"outputs/{job_id}/previews/{index:03d}.jpg"
                try:
                    upload(preview, preview_key, "image/jpeg")
                    output_item["preview_key"] = preview_key
                except JobError:
                    log.warning("Preview upload failed for job %s.", job_id)
                finally:
                    preview.unlink(missing_ok=True)
            outputs.append(output_item)
    if not outputs:
        raise JobError("The workflow saved no supported image or video outputs. Add a Save Image or Save Video node.")
    return {"outputs": outputs}


def download_model(runtime, job_id, body):
    filename, category = body["filename"], body["category"]
    relative = f"{category}/{filename}"
    key = f"models/{relative}"
    with runtime.storage_lock:
        local = safe_path(COMFY_DIR / "models", relative)
        local.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=local.parent, prefix=".bridge-", suffix=".part", delete=False) as handle:
            temporary = Path(handle.name)
        try:
            download(body["url"], temporary, body.get("auth_token"), body.get("sha256"))
            runtime.update(job_id, status="uploading")
            upload(temporary, key, mimetypes.guess_type(filename)[0] or "application/octet-stream")
            temporary.replace(local)
            runtime.remember_upload(key, local)
        finally:
            temporary.unlink(missing_ok=True)
    return {"model_key": key}


def pull_models(runtime, _job_id, body):
    with runtime.storage_lock:
        entries = load_profile(body["profile"], BUNDLED_PROFILES) if "profile" in body else {}
        entries.update(dict.fromkeys(body.get("paths", []), False))
        count = 0
        for relative, optional in entries.items():
            local = pull_model(relative, optional=optional)
            if local is not None:
                runtime.remember_upload(f"models/{relative}", local)
                count += 1
    return {"pulled_models": count}


def sync_assets(runtime, job_id, _body):
    runtime.update(job_id, status="uploading")
    count = 0
    sources = (
        (COMFY_DIR / "models", "models", False),
        (COMFY_DIR / "workflows", "workflows", True),
        (COMFY_DIR / "user" / "default" / "workflows", "workflows/webui", True),
    )
    with runtime.storage_lock:
        for root, prefix, json_only in sources:
            if root.is_symlink() or not root.is_dir():
                continue
            for directory, dirs, files in os.walk(root, followlinks=False):
                dirs[:] = [name for name in dirs if not name.startswith(".") and not (Path(directory) / name).is_symlink()]
                for name in files:
                    if name.startswith(".") or name.startswith("put_") or name.endswith(".part"):
                        continue
                    if json_only and not name.endswith(".json"):
                        continue
                    path = Path(directory) / name
                    if path.is_symlink() or not path.is_file():
                        continue
                    relative = path.relative_to(root).as_posix()
                    key = f"{prefix}/{relative}"
                    current = signature(path)
                    if runtime.baseline.get(key) == current:
                        continue
                    upload(path, key, "application/json" if json_only else None)
                    runtime.remember_upload(key, path, current)
                    count += 1
    return {"synced_objects": count}


def terminate_pod():
    pod_id = os.getenv("RUNPOD_POD_ID", "")
    key = os.getenv("COMFY_RUNPOD_TERMINATION_KEY") or os.getenv("RUNPOD_API_KEY")
    if not key or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,59}", pod_id):
        raise JobError("Pod termination identity is missing.")
    base = "https://rest.runpod.io/v1/pods" if os.getenv("RUNPOD_API_VERSION") == "v1" else "https://api.runpod.io/v2/pods"
    request = Request(f"{base}/{pod_id}", method="DELETE", headers={"Authorization": f"Bearer {key}"})
    try:
        with http.open(request, timeout=10):
            return
    except HTTPError as error:
        if error.code != 404:
            raise JobError(f"RunPod idle termination returned HTTP {error.code}.") from error


class Runtime:
    def __init__(self, idle_seconds=900, boot_seconds=3600, clock=time.monotonic):
        self.idle_seconds, self.boot_seconds, self.clock = idle_seconds, boot_seconds, clock
        self.started_at = self.last_activity = clock()
        self.has_been_ready = False
        self.lock = threading.Lock()
        self.storage_lock = threading.Lock()
        self.jobs = {}
        self.active_jobs = 0
        self.terminating = False
        self.terminated = False
        self.executor = ThreadPoolExecutor(max_workers=MAX_ACTIVE_JOBS, thread_name_prefix="job")
        self._baseline = None

    @property
    def baseline(self):
        if self._baseline is None:
            try:
                self._baseline = json_file(STATE_DIR / "sync_baseline.json")
            except FileNotFoundError:
                self._baseline = {}
        return self._baseline

    def remember_upload(self, key, path, uploaded_signature=None):
        self.baseline[key] = uploaded_signature or signature(path)
        write_json(STATE_DIR / "sync_baseline.json", self.baseline)

    def update(self, job_id, **metadata):
        with self.lock:
            self.jobs[job_id].update(metadata)

    def lookup(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            return job.copy() if job else None

    def submit(self, kind, task, body):
        with self.lock:
            if self.terminating or self.terminated:
                raise RequestError(503, "Pod idle termination is in progress.")
            if self.active_jobs >= MAX_ACTIVE_JOBS:
                raise RequestError(429, "The pod has reached its active job limit. Retry after a job completes.")
            job_id = str(uuid.uuid4())
            self.jobs[job_id] = {"kind": kind, "job_id": job_id, "status": "queued"}
            self.active_jobs += 1
            self.last_activity = self.clock()
            self.executor.submit(self.run_job, job_id, task, body)
        return {"job_id": job_id, "status": "queued"}

    def run_job(self, job_id, task, body):
        self.update(job_id, status="running")
        try:
            outcome = {"status": "completed", **task(self, job_id, body)}
        except JobError as error:
            outcome = {"status": "failed", "error": str(error)}
        except Exception as error:
            # Exception details may contain a URL, access token, or provider response.
            log.error("Job %s failed (%s).", job_id, type(error).__name__)
            outcome = {"status": "failed", "error": "Pod job failed. Check the pod logs."}
        terminal = {**self.lookup(job_id), **outcome}
        try:
            with tempfile.TemporaryDirectory(dir=STATE_DIR) as directory:
                path = Path(directory) / "job.json"
                write_json(path, terminal)
                upload(path, f"jobs/{job_id}.json", "application/json")
        except Exception as error:
            log.error("Could not persist job %s (%s).", job_id, type(error).__name__)
            terminal["error"] = terminal.get("error", "Output uploaded, but job metadata could not be saved to R2.")
        finally:
            with self.lock:
                self.jobs[job_id] = terminal
                self.active_jobs -= 1
                self.last_activity = self.clock()
                finished = [key for key, job in self.jobs.items() if job["status"] in {"completed", "failed"}]
                for key in finished[:-MAX_FINISHED_JOBS]:
                    del self.jobs[key]

    def inspect(self):
        try:
            state = json_file(BOOTSTRAP_STATE)
        except (OSError, ValueError, JobError):
            state = {"status": "booting"}
        phase = state.get("status", "booting")
        depth = None
        if phase == "starting_comfyui":
            try:
                queue = comfy("/queue")
                depth = len(queue["queue_running"]) + len(queue["queue_pending"])
                phase = "ready"
            except (OSError, KeyError, TypeError, ValueError, JobError):
                pass
        return phase, depth, state.get("error")

    def health(self):
        phase, depth, error = self.inspect()
        with self.lock:
            countdown = None
            if self.terminated:
                phase = "stopped"
            elif self.terminating:
                countdown = 0
            elif depth == 0 and self.has_been_ready and not self.active_jobs:
                countdown = max(0, math.ceil(self.idle_seconds - (self.clock() - self.last_activity)))
            data = {"status": phase, "queue_depth": depth, "idle_shutdown_seconds": countdown,
                    "active_jobs": self.active_jobs}
            if error:
                data["bootstrap_error"] = error
            return data

    def keep_alive(self, idle_timeout_minutes=None):
        with self.lock:
            if self.terminating or self.terminated:
                raise RequestError(503, "Pod idle termination is in progress.")
            self.last_activity = self.clock()
            if idle_timeout_minutes is not None:
                self.idle_seconds = 60 * idle_timeout_minutes
            return {"ok": True, "idle_timeout_minutes": self.idle_seconds // 60,
                    "idle_shutdown_seconds": self.idle_seconds}

    def watchdog_tick(self, terminate=terminate_pod):
        phase, depth, _error = self.inspect()
        with self.lock:
            now = self.clock()
            if self.terminating or self.terminated:
                return
            if phase == "ready" and not self.has_been_ready:
                self.has_been_ready = True
                self.last_activity = now
            if self.active_jobs or (depth is not None and depth > 0):
                self.last_activity = now
                return
            if not self.has_been_ready and phase != "stopped" and now - self.started_at < self.boot_seconds:
                return
            if now - self.last_activity < self.idle_seconds:
                return
            self.terminating = True
        try:
            terminate()
        except Exception as error:
            log.warning("Idle termination failed; will retry (%s).", type(error).__name__)
            with self.lock:
                self.terminating = False
        else:
            with self.lock:
                self.terminated = True

    def watchdog(self):
        while not self.terminated:
            self.watchdog_tick()
            time.sleep(5)


class RequestError(JobError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class Handler(BaseHTTPRequestHandler):
    server_version = "ComfyBridge"
    sys_version = ""
    timeout = 8

    def log_message(self, *_args):
        # Provider URLs and user inputs must stay out of access logs.
        pass

    def reply(self, status, data, **headers):
        payload = json.dumps(data, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(payload)

    def auth(self):
        valid = authorized(self.headers.get("Authorization"), self.server.bridge_token)
        if not valid:
            self.reply(401, {"error": "Unauthorized."}, WWW_Authenticate='Bearer realm="comfy-bridge"')
        return valid

    def do_GET(self):
        if self.path == "/ping":
            self.reply(200, {"ok": True})
        elif self.auth():
            match = re.fullmatch(r"/jobs/(.+)", self.path)
            if self.path == "/health":
                self.reply(200, self.server.runtime.health())
            elif match and JOB_ID.fullmatch(match[1]):
                job = self.server.runtime.lookup(match[1])
                if job:
                    self.reply(200, job)
                else:
                    self.reply(404, {"error": "Job not found."})
            else:
                self.reply(404, {"error": "Route not found."})

    def read_body(self):
        length = self.headers.get("Content-Length", "")
        if self.headers.get("Transfer-Encoding") or not length.isascii() or not length.isdigit() or len(length) > 10:
            raise RequestError(400, "A valid Content-Length is required.")
        if int(length) > MAX_REQUEST:
            raise RequestError(413, "JSON request exceeds 288 KiB.")
        if self.headers.get_content_type() != "application/json":
            raise RequestError(415, "Content-Type must be application/json.")
        raw = self.rfile.read(int(length))
        try:
            body = json.loads(raw)
        except (ValueError, RecursionError) as error:
            raise RequestError(400, "Invalid JSON request body.") from error
        if not isinstance(body, dict):
            raise RequestError(400, "Expected a JSON object.")
        return body

    def do_POST(self):
        if not self.auth():
            return
        runtime = self.server.runtime
        try:
            body = self.read_body()
            if self.path == "/keepalive":
                minutes = body.get("idle_timeout_minutes")
                if "idle_timeout_minutes" in body and (type(minutes) is not int or not 1 <= minutes <= 1440):
                    raise RequestError(400, "idle_timeout_minutes must be an integer from 1 to 1440.")
                self.reply(200, runtime.keep_alive(minutes))
                return
            phase, _depth, _error = runtime.inspect()
            if self.path == "/jobs":
                if phase != "ready":
                    raise RequestError(503, "ComfyUI is still starting. Poll get_status before submitting.")
                if not isinstance(body.get("workflow"), dict) or not body["workflow"]:
                    raise RequestError(400, "Provide a nonempty API-format workflow object.")
                validate_sources(body.get("input_images", {}))
                job = runtime.submit("generation", generation, body)
            elif self.path == "/models/download":
                if phase not in {"starting_comfyui", "ready"}:
                    raise RequestError(503, "Wait for the initial profile sync to finish.")
                parse_url(body.get("url"))
                category, filename = body.get("category"), body.get("filename")
                if not isinstance(category, str) or not MODEL_CATEGORY.fullmatch(category) or (
                    not isinstance(filename, str) or not MODEL_FILENAME.fullmatch(filename)
                ):
                    raise RequestError(400, "Invalid model category or filename.")
                token, checksum = body.get("auth_token"), body.get("sha256")
                if token is not None and (not isinstance(token, str) or not re.fullmatch(r"[!-~]{1,2048}", token)):
                    raise RequestError(400, "Invalid model download token.")
                if checksum is not None and (not isinstance(checksum, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", checksum)):
                    raise RequestError(400, "Invalid SHA-256 checksum.")
                job = runtime.submit("model_download", download_model, body)
            elif self.path == "/models/pull":
                if phase not in {"starting_comfyui", "ready"}:
                    raise RequestError(503, "Wait for the initial profile sync to finish.")
                if "profile" not in body and "paths" not in body:
                    raise RequestError(400, "Provide a profile or paths to pull.")
                profile = body.get("profile")
                if "profile" in body and (not isinstance(profile, str) or not SLUG.fullmatch(profile)):
                    raise RequestError(400, "Invalid ComfyUI profile name.")
                paths = body.get("paths", [])
                if "paths" in body and (not isinstance(paths, list) or not 1 <= len(paths) <= 50):
                    raise RequestError(400, "Provide between 1 and 50 model paths.")
                for relative in paths:
                    if not isinstance(relative, str) or not 3 <= len(relative) <= 500:
                        raise RequestError(400, "Each model path must be 3 to 500 characters.")
                    model_path(relative)
                job = runtime.submit("model_pull", pull_models, body)
            elif self.path == "/sync-to-r2":
                if phase not in {"starting_comfyui", "ready"}:
                    raise RequestError(503, "Wait for the initial profile sync to finish.")
                job = runtime.submit("sync", sync_assets, body)
            else:
                raise RequestError(404, "Route not found.")
        except RequestError as error:
            self.reply(error.status, {"error": str(error)})
        except JobError as error:
            self.reply(400, {"error": str(error)})
        else:
            self.reply(202, job)

    def unsupported(self):
        if self.auth():
            self.reply(405, {"error": "Method not allowed."}, Allow="GET, POST")

    do_PUT = do_DELETE = do_OPTIONS = do_PATCH = do_HEAD = unsupported


def main():
    logging.basicConfig(level=logging.INFO)
    token = os.environ.get("COMFY_BRIDGE_TOKEN")
    if not token:
        raise SystemExit("COMFY_BRIDGE_TOKEN is required.")
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    runtime = Runtime(idle_seconds=60 * int(os.getenv("IDLE_TIMEOUT_MINUTES", "15")),
                      boot_seconds=60 * int(os.getenv("BOOT_TIMEOUT_MINUTES", "60")))
    with ThreadingHTTPServer(("0.0.0.0", 8189), Handler) as server:
        server.runtime, server.bridge_token = runtime, token
        threading.Thread(target=runtime.watchdog, daemon=True, name="idle-watchdog").start()
        server.serve_forever()


if __name__ == "__main__":
    main()
