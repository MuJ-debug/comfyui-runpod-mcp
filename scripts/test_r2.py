#!/usr/bin/env python3
"""Verify R2 access with a read-only list, or an optional isolated write/read/delete check."""
import argparse
import uuid

from r2_config import connect, error_code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write-check", action="store_true", help="Test using one temporary object under checks/.")
    options = parser.parse_args()
    client, bucket = connect()
    try:
        client.list_objects_v2(Bucket=bucket, Prefix="workflows/", MaxKeys=1)
    except Exception as error:
        raise SystemExit(f"R2 list failed ({error_code(error)}).") from None
    print(f"R2 list succeeded for {bucket}.")
    if not options.write_check:
        return
    key = f"checks/connectivity-{uuid.uuid4()}.txt"
    probe = b"comfyui-runpod-mcp connectivity check"
    try:
        client.put_object(Bucket=bucket, Key=key, Body=probe, ContentType="text/plain", IfNoneMatch="*")
        try:
            with client.get_object(Bucket=bucket, Key=key)["Body"] as body:
                if body.read(len(probe) + 1) != probe:
                    raise ValueError("Unexpected probe body.")
        finally:
            client.delete_object(Bucket=bucket, Key=key)
    except Exception as error:
        raise SystemExit(f"R2 write check failed ({error_code(error)}). Check for {key} before retrying.") from None
    print("R2 write, read and delete succeeded.")


if __name__ == "__main__":
    main()
