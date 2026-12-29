"""Stream HTTPS assets to disk and validate every redirect before connecting."""
import hashlib
import http.client
import ipaddress
import os
import socket
import ssl
import time
from urllib.parse import urljoin, urlsplit

from storage import JobError

TRANSFER_TIMEOUT = 1800
REDIRECTS = {301, 302, 303, 307, 308}


def public_addresses(hostname):
    addresses = []
    for entry in socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM):
        address = ipaddress.ip_address(entry[4][0])
        if isinstance(address, ipaddress.IPv6Address):
            if address.ipv4_mapped is not None or address.is_site_local or address.sixtofour or address.teredo:
                raise JobError("Model URL must resolve to public internet addresses.")
        if not address.is_global or address.is_multicast or address.is_reserved:
            raise JobError("Model URL must resolve to public internet addresses.")
        if address.compressed not in addresses:
            addresses.append(address.compressed)
    if not addresses:
        raise JobError("Model URL could not be resolved.")
    return addresses


def parse_url(url):
    if not isinstance(url, str) or len(url) > 8192 or any(ord(char) < 33 or ord(char) > 126 or char == "\\" for char in url):
        raise JobError("Provide a valid HTTPS model URL.")
    try:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or parsed.port not in (None, 443):
            raise ValueError
    except ValueError as error:
        raise JobError("Provide a public HTTPS model URL on port 443 without embedded credentials.") from error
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
    origin = parse_url(url).hostname
    deadline = time.monotonic() + TRANSFER_TIMEOUT
    maximum = int(os.getenv("MAX_MODEL_BYTES", str(128 * 1024**3)))
    digest = hashlib.sha256() if checksum else None
    try:
        for _ in range(6):
            parsed = parse_url(url)
            headers = {"User-Agent": "comfyui-runpod-mcp/0.1", "Accept-Encoding": "identity"}
            if token and parsed.hostname == origin:
                headers["Authorization"] = f"Bearer {token}"
            path = (parsed.path or "/") + ("?" + parsed.query if parsed.query else "")
            addresses = public_addresses(parsed.hostname)
            # Prefer IPv4 where available since many GPU hosts lack IPv6 routing.
            addresses.sort(key=lambda address: ":" in address)
            for index, address in enumerate(addresses):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise JobError("Model download timed out.")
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
                        raise JobError("Model server returned a redirect without a URL.")
                    url = urljoin(url, location)
                    continue
                if response.status != 200:
                    raise JobError(f"Model download returned HTTP {response.status}.")
                length = response.getheader("Content-Length")
                if length is not None and (not length.isdigit() or int(length) > maximum):
                    raise JobError("Model exceeds the download size limit.")
                size = 0
                with target.open("wb") as handle:
                    while time.monotonic() < deadline:
                        chunk = response.read1(1024 * 1024)
                        if not chunk:
                            if not size or (length is not None and size != int(length)):
                                raise JobError("Model server returned an empty or incomplete file.")
                            if digest and digest.hexdigest() != checksum.lower():
                                raise JobError("Model SHA-256 does not match.")
                            return
                        size += len(chunk)
                        if size > maximum:
                            raise JobError("Model exceeds the download size limit.")
                        handle.write(chunk)
                        if digest:
                            digest.update(chunk)
                raise JobError("Model download timed out.")
            finally:
                response.close()
                connection.close()
    except (OSError, http.client.HTTPException) as error:
        raise JobError("Model download could not complete. Check the URL and available disk space.") from error
    raise JobError("Model download exceeded the redirect limit.")
