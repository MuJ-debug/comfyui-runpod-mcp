"""Resolve job input slots to verified local files before submitting a prompt."""
import re
import tempfile
from pathlib import Path

from model_download import download_https, parse_url
from storage import JobError, copy_from_r2, safe_parts, safe_path

MAX_IMAGE_BYTES = 25 * 1024 * 1024
MAX_IMAGE_PIXELS = 24_000_000
SLOT = re.compile(r"[a-zA-Z][a-zA-Z0-9_]{0,63}")
KEY_SEGMENT = re.compile(r"[a-zA-Z0-9_-][a-zA-Z0-9_. -]{0,239}")
FORMATS = {"PNG": (".png", "image/png"), "JPEG": (".jpg", "image/jpeg"), "WEBP": (".webp", "image/webp")}
EXTENSIONS = {extension: mime for extension, mime in FORMATS.values()}
EXTENSIONS[".jpeg"] = "image/jpeg"


def validate_sources(sources):
    if not isinstance(sources, dict) or len(sources) > 4:
        raise JobError("Provide up to four input image slots.")
    for slot, spec in sources.items():
        if not isinstance(slot, str) or not SLOT.fullmatch(slot) or slot in {"constructor", "prototype"} or not isinstance(spec, dict):
            raise JobError("Invalid input image slot or source.")
        if spec.keys() == {"r2_key"}:
            key = spec["r2_key"]
            prefix, *parts = safe_parts(key)
            if prefix not in {"inputs", "outputs"} or not parts or (
                any(not KEY_SEGMENT.fullmatch(part) for part in parts) or Path(parts[-1]).suffix.lower() not in EXTENSIONS
            ):
                raise JobError("Use a safe PNG, JPEG, or WebP key under inputs/ or outputs/.")
        elif spec.keys() == {"url"}:
            parse_url(spec["url"], "Image")
        else:
            raise JobError("Provide one R2 key or HTTPS URL per input image slot.")


def validate_file(path, expected_type):
    from PIL import Image

    if not 0 < path.stat().st_size <= MAX_IMAGE_BYTES:
        raise JobError("Input image must be nonempty and at most 25 MiB.")
    try:
        with Image.open(path, formats=tuple(FORMATS)) as image:
            extension, mime = FORMATS[image.format]
            if mime != expected_type:
                raise JobError("Image format does not match its extension or Content-Type.")
            if image.width * image.height > MAX_IMAGE_PIXELS or getattr(image, "is_animated", False):
                raise JobError("Use a still input image of at most 24 million pixels.")
            image.load()
            return extension
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise JobError("Input file is not a readable PNG, JPEG, or WebP image.") from error


def stage_input_images(root, job_id, workflow, sources, staged):
    if not sources:
        return
    markers = {f"{{{{{slot}}}}}": [] for slot in sources}
    for node in workflow.values():
        if isinstance(node, dict) and node.get("class_type") == "LoadImage":
            inputs = node.get("inputs")
            filename = inputs.get("image") if isinstance(inputs, dict) else None
            if isinstance(filename, str) and filename in markers:
                markers[filename].append(inputs)
    for marker, bindings in markers.items():
        if not bindings:
            raise JobError(f"Input image slot {marker} must target LoadImage.image.")

    # Both the temporary files and published names live on the input filesystem for atomic moves.
    safe_path(root, f"mcp-{job_id}")
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root, prefix=".mcp-inputs-") as directory:
        for slot, spec in sources.items():
            try:
                temporary = Path(directory) / slot
                if "r2_key" in spec:
                    key = spec["r2_key"]
                    if not copy_from_r2(key, temporary, optional=True, timeout=45, max_bytes=MAX_IMAGE_BYTES):
                        raise JobError("R2 object was not found.")
                    expected_type = EXTENSIONS[Path(key).suffix.lower()]
                else:
                    expected_type = download_https(
                        spec["url"], temporary, MAX_IMAGE_BYTES, 45, image_types=EXTENSIONS.values(),
                    )
                extension = validate_file(temporary, expected_type)
                filename = f"mcp-{job_id}-{slot}{extension}"
                destination = safe_path(root, filename)
                temporary.replace(destination)
                staged.append(destination)
                for inputs in markers[f"{{{{{slot}}}}}"]:
                    inputs["image"] = filename
            except JobError as error:
                raise JobError(f'Input image "{slot}": {error}') from error
            except OSError as error:
                raise JobError(f'Input image "{slot}" could not be staged on the Pod.') from error
