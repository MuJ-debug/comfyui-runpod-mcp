"""Shared configuration for the local R2 scripts."""
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REQUIRED = ("R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")


def local_settings():
    settings = {}
    for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines() if (ROOT / ".env").exists() else ():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        name, separator, value = line.removeprefix("export ").partition("=")
        if separator:
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
                value = value[1:-1]
            settings[name.strip()] = value
    return {name: os.getenv(name, settings.get(name, "")) for name in (*REQUIRED, "R2_BUCKET_NAME")}


def connect():
    settings = local_settings()
    missing = [name for name in REQUIRED if not settings[name]]
    if missing:
        raise SystemExit("Set these R2 settings in the environment or local .env: " + ", ".join(missing))
    endpoint = settings["R2_ENDPOINT"].rstrip("/")
    if not re.fullmatch(r"https://[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com", endpoint):
        raise SystemExit("R2_ENDPOINT must be the HTTPS Cloudflare R2 S3 endpoint.")
    bucket = settings["R2_BUCKET_NAME"] or "comfyui-assets"
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket):
        raise SystemExit("Invalid R2_BUCKET_NAME.")
    try:
        import boto3
        from botocore.config import Config
    except ImportError as error:
        raise SystemExit("Install boto3 with python3 -m pip install boto3, preferably in a virtual environment.") from error
    client = boto3.client(
        "s3", endpoint_url=endpoint, region_name="auto",
        aws_access_key_id=settings["R2_ACCESS_KEY_ID"], aws_secret_access_key=settings["R2_SECRET_ACCESS_KEY"],
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"},
                      connect_timeout=10, read_timeout=30, retries={"mode": "standard", "max_attempts": 3}),
    )
    return client, bucket


def error_code(error):
    response = getattr(error, "response", {})
    return response.get("Error", {}).get("Code") or type(error).__name__
