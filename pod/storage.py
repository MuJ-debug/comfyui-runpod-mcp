"""R2 transfers and path validation shared by bootstrap and the bridge."""
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

COMFY_DIR = Path(os.getenv("COMFY_DIR", "/opt/ComfyUI"))
STATE_DIR = Path(os.getenv("COMFY_STATE_DIR", "/tmp/comfy-bridge"))
BOOTSTRAP_STATE = Path(os.getenv("BOOTSTRAP_STATE_FILE", "/tmp/bootstrap_state.json"))
SLUG = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}")
MODEL_FILENAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_. -]{0,199}")
KEY_PART = re.compile(r"[^\x00-\x1f\x7f\\]{1,240}")
MAX_JSON = 512 * 1024


class JobError(Exception):
    """A short error safe to return to the authenticated caller."""


def safe_parts(relative):
    if not isinstance(relative, str):
        raise JobError("Invalid relative path.")
    try:
        length = len(relative.encode())
    except UnicodeEncodeError as error:
        raise JobError("Invalid relative path.") from error
    if length > 700:
        raise JobError("Invalid relative path.")
    parts = relative.split("/")
    if any(part in {".", ".."} or not KEY_PART.fullmatch(part) for part in parts):
        raise JobError("Invalid relative path.")
    return parts


def safe_path(root, relative):
    """Reject traversal and symlinks, including links that currently stay in the root."""
    parts = safe_parts(relative)
    path = root
    if root.is_symlink():
        raise JobError("Symlinks are not accepted in storage paths.")
    for part in parts:
        path = path / part
        if path.is_symlink():
            raise JobError("Symlinks are not accepted in storage paths.")
    if not path.resolve().is_relative_to(root.resolve()):
        raise JobError("Storage path leaves its root.")
    return path


def s3(key):
    safe_parts(key)
    bucket = os.environ["R2_BUCKET_NAME"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket):
        raise JobError("Invalid R2 bucket name.")
    return f"s3://{bucket}/{key}"


def transfer(args, timeout=1800, allow_missing=False, max_bytes=None):
    # Supply only the credentials needed by the S3 client.
    env = {name: os.environ[name] for name in ("PATH", "SSL_CERT_FILE", "SSL_CERT_DIR") if name in os.environ}
    env.update(AWS_ACCESS_KEY_ID=os.environ["R2_ACCESS_KEY_ID"],
               AWS_SECRET_ACCESS_KEY=os.environ["R2_SECRET_ACCESS_KEY"],
               AWS_REGION="auto", AWS_DEFAULT_REGION="auto", AWS_EC2_METADATA_DISABLED="true")
    command = ["s5cmd", "--endpoint-url", os.environ["R2_ENDPOINT"], "--retry-count", "3", *args]
    if max_bytes is not None:
        # Limit the child process and its temporary download file, including a replaced R2 object.
        command = ["prlimit", f"--fsize={max_bytes}:{max_bytes}", "--", *command]
    try:
        result = subprocess.run(
            command, env=env, capture_output=True, timeout=timeout, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise JobError("R2 transfer timed out or s5cmd is unavailable.") from error
    if result.returncode:
        message = result.stderr + result.stdout
        if allow_missing and re.search(rb"NoSuchKey|NotFound|given object not found|specified key does not exist|status code: 404", message, re.I):
            return False
        if max_bytes is not None and re.search(rb"file size limit exceeded|SIGXFSZ", message, re.I):
            raise JobError("R2 object exceeds the download size limit.")
        raise JobError("R2 transfer failed. Check bucket access, pod disk space, and s5cmd configuration.")
    return True


def copy_from_r2(key, destination, *, optional=False, timeout=1800, max_bytes=None):
    destination.parent.mkdir(parents=True, exist_ok=True)
    return transfer(["cp", "--raw", s3(key), str(destination)], allow_missing=optional,
                    timeout=timeout, max_bytes=max_bytes)


def upload(source, key, content_type=None):
    args = ["cp", "--raw", "--no-follow-symlinks"]
    if content_type:
        args += ["--content-type", content_type]
    transfer([*args, str(source), s3(key)])


def json_file(path):
    with path.open(encoding="utf-8") as handle:
        data = handle.read(MAX_JSON + 1)
    if len(data.encode()) > MAX_JSON:
        raise JobError("JSON metadata exceeds 512 KiB.")
    return json.loads(data)


def write_json(path, value):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            json.dump(value, handle, separators=(",", ":"), ensure_ascii=False)
            handle.flush()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def signature(path):
    info = path.stat()
    return [info.st_size, info.st_mtime_ns, info.st_ino]


def model_path(relative):
    if len(safe_parts(relative)) < 2:
        raise JobError("Model path must start with a category.")
    safe_parts(f"models/{relative}")
    return safe_path(COMFY_DIR / "models", relative)


def load_profile(name, bundled_profiles):
    if not isinstance(name, str) or not SLUG.fullmatch(name):
        raise JobError("Invalid ComfyUI profile name.")
    with tempfile.TemporaryDirectory(dir=STATE_DIR) as directory:
        profile_path = Path(directory) / "profile.json"
        if not copy_from_r2(f"profiles/{name}.json", profile_path, optional=True):
            profile_path = bundled_profiles / f"{name}.json"
            if not profile_path.is_file():
                raise JobError("Profile was not found in R2 or the image.")
        try:
            profile = json_file(profile_path)
        except (ValueError, RecursionError) as error:
            raise JobError("Profile must contain valid JSON.") from error
    models = profile.get("models") if isinstance(profile, dict) else None
    if not isinstance(models, list) or len(models) > 500:
        raise JobError("Profile models must be an array of up to 500 entries.")
    entries = {}
    for model in models:
        if not isinstance(model, dict) or not isinstance(model.get("optional", False), bool):
            raise JobError("Invalid model entry in profile.")
        relative = model.get("path")
        model_path(relative)
        entries[relative] = entries.get(relative, True) and model.get("optional", False)
    return entries


def pull_model(relative, *, optional=False):
    local = model_path(relative)
    local.parent.mkdir(parents=True, exist_ok=True)
    # Publish the complete model atomically so ComfyUI can keep using the old file during a pull.
    with tempfile.TemporaryDirectory(dir=local.parent, prefix=".bridge-") as directory:
        temporary = Path(directory) / "model.part"
        if not copy_from_r2(f"models/{relative}", temporary, optional=optional):
            print(f"Skipping absent optional model {relative}", flush=True)
            return None
        temporary.replace(local)
    return local


def sync_profile(name, bundled_profiles):
    baseline = {}
    for relative, optional in load_profile(name, bundled_profiles).items():
        local = pull_model(relative, optional=optional)
        if local is not None:
            baseline[f"models/{relative}"] = signature(local)
    write_json(STATE_DIR / "sync_baseline.json", baseline)
