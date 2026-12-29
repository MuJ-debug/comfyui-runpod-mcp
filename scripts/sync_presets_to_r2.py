#!/usr/bin/env python3
"""Upload starter presets. Existing objects are only replaced with --overwrite."""
import argparse
import json

from r2_config import ROOT, connect, error_code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--overwrite", action="store_true", help="Replace existing preset objects with the local copies.")
    parser.add_argument("--dry-run", action="store_true", help="Validate and list local JSON files without contacting R2.")
    options = parser.parse_args()
    presets = ROOT / "presets"
    files = sorted(path for folder in ("workflows", "profiles") for path in (presets / folder).glob("*.json"))
    objects = []
    for path in files:
        data = path.read_bytes()
        try:
            json.loads(data)
        except ValueError as error:
            raise SystemExit(f"Invalid JSON in {path.name}.") from error
        if len(data) > 256 * 1024:
            raise SystemExit(f"{path.name} exceeds 256 KiB.")
        objects.append((path.relative_to(presets).as_posix(), data))
    if options.dry_run:
        for key, _ in objects:
            print(f"Validated {key}")
        return
    client, bucket = connect()
    for key, data in objects:
        precondition = {} if options.overwrite else {"IfNoneMatch": "*"}
        try:
            client.put_object(Bucket=bucket, Key=key, Body=data, ContentType="application/json", **precondition)
        except Exception as error:
            code = error_code(error)
            if not options.overwrite and code in {"412", "PreconditionFailed"}:
                print(f"Skipped existing {key}")
                continue
            raise SystemExit(f"R2 upload failed for {key} ({code}).") from None
        print(f"Uploaded {key}")


if __name__ == "__main__":
    main()
