"""Stream HTTPS assets to disk and validate every redirect before connecting."""
import hashlib
import http.client
import ipaddress
import os
import re
import socket
import ssl
import time
from urllib.parse import urljoin, urlsplit

from storage import JobError

TRANSFER_TIMEOUT = 1800
REDIRECTS = {301, 302, 303, 307, 308}
GLOBAL_IPV6 = ipaddress.IPv6Network("2000::/3")
SPECIAL_IPV6 = tuple(map(ipaddress.IPv6Network, ("2001::/23", "2002::/16", "3fff::/20")))


def public_addresses(hostname, asset="Model"):
    addresses = []
    for entry in socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM):
        address = ipaddress.ip_address(entry[4][0])
        if isinstance(address, ipaddress.IPv6Address):
            if address not in GLOBAL_IPV6 or any(address in network for network in SPECIAL_IPV6):
                raise JobError(f"{asset} URL must resolve to public internet addresses.")
        if not address.is_global or address.is_multicast or address.is_reserved:
            raise JobError(f"{asset} URL must resolve to public internet addresses.")
        if address.compressed not in addresses:
            addresses.append(address.compressed)
    if not addresses:
        raise JobError(f"{asset} URL could not be resolved.")
    return addresses


def parse_url(url, asset="Model"):
    max_length = 4096 if asset == "Image" else 8192
    if not isinstance(url, str) or len(url) > max_length or any(ord(char) < 33 or ord(char) > 126 or char == "\\" for char in url):
        raise JobError(f"Provide a valid HTTPS {asset.lower()} URL.")
    try:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or parsed.port not in (None, 443):
            raise ValueError
        if asset == "Image" and (
            "#" in url or not re.fullmatch(
                r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?", parsed.hostname,
            ) or parsed.hostname.endswith((".localhost", ".local", ".internal", ".lan", ".test", ".invalid", ".onion", ".home.arpa"))
        ):
            raise ValueError
    except ValueError as error:
        raise JobError(f"Provide a public HTTPS {asset.lower()} URL on port 443 without embedded credentials.") from error
    return parsed


class PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, hostname, address, timeout):
        super().__init__(hostname, 443, timeout=timeout, context=ssl.create_default_context())
        self.address = address

    def connect(self):
        # TLS still verifies the original hostname and sends it as SNI.
        with_socket = socket.create_connection((self.address, 443), self.timeout)
        try:
            self.sock = self._context.wrap_socket(with_socket, server_hostname=self.host)
        except BaseException:
            with_socket.close()
            raise


def download(url, target, token=None, checksum=None):
    maximum = int(os.getenv("MAX_MODEL_BYTES", str(128 * 1024**3)))
    download_https(url, target, maximum, TRANSFER_TIMEOUT, token=token, checksum=checksum)


def download_https(url, target, maximum, timeout, *, token=None, checksum=None, image_types=None):
    asset = "Model" if image_types is None else "Image"
    origin = parse_url(url, asset).hostname
    deadline = time.monotonic() + timeout
    digest = hashlib.sha256() if checksum else None
    try:
        for _ in range(6):
            parsed = parse_url(url, asset)
            headers = {"User-Agent": "comfyui-runpod-mcp/0.1", "Accept-Encoding": "identity"}
            if token and parsed.hostname == origin:
                headers["Authorization"] = f"Bearer {token}"
            path = (parsed.path or "/") + ("?" + parsed.query if parsed.query else "")
            addresses = public_addresses(parsed.hostname, asset)
            # Prefer IPv4 where available since many GPU hosts lack IPv6 routing.
            addresses.sort(key=lambda address: ":" in address)
            for index, address in enumerate(addresses):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise JobError(f"{asset} download timed out.")
                connection = PinnedHTTPSConnection(parsed.hostname, address, min(20, remaining))
                try:
                    connection.request("GET", path, headers=headers)
                    response = connection.getresponse()
                    break
                except (OSError, http.client.HTTPException):
                    connection.close()
                    if index == len(addresses) - 1:
                        raise
            try:
                if response.status in REDIRECTS:
                    location = response.getheader("Location")
                    if not location:
                        raise JobError(f"{asset} server returned a redirect without a URL.")
                    url = urljoin(url, location)
                    continue
                if response.status != 200:
                    raise JobError(f"{asset} download returned HTTP {response.status}.")
                content_type = None
                if image_types is not None:
                    content_type = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower()
                    encoding = response.getheader("Content-Encoding", "identity").lower()
                    if content_type not in image_types or encoding != "identity":
                        raise JobError("Image server must return PNG, JPEG, or WebP with the matching Content-Type.")
                length = response.getheader("Content-Length")
                if length is not None and (not length.isascii() or not length.isdigit() or len(length) > 15 or int(length) > maximum):
                    raise JobError(f"{asset} exceeds the download size limit.")
                size = 0
                with target.open("wb") as handle:
                    while time.monotonic() < deadline:
                        chunk = response.read1(1024 * 1024)
                        if not chunk:
                            if not size or (length is not None and size != int(length)):
                                raise JobError(f"{asset} server returned an empty or incomplete file.")
                            if digest and digest.hexdigest() != checksum.lower():
                                raise JobError("Model SHA-256 does not match.")
                            return content_type
                        size += len(chunk)
                        if size > maximum:
                            raise JobError(f"{asset} exceeds the download size limit.")
                        handle.write(chunk)
                        if digest:
                            digest.update(chunk)
                raise JobError(f"{asset} download timed out.")
            finally:
                response.close()
                connection.close()
    except (OSError, http.client.HTTPException) as error:
        raise JobError(f"{asset} download could not complete. Check the URL and available disk space.") from error
    raise JobError(f"{asset} download exceeded the redirect limit.")
