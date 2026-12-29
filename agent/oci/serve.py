#!/usr/bin/env python3
"""Serve one OCI archive, read-only, as an image registry on 127.0.0.1.

    serve.py ARCHIVE PORT

Virtax 0.1.19 fetches a guest service's image from a registry, without credentials and from the host's
own network, so loopback is enough. Everything served was checked against its digest at the start.
"""

import hashlib
import http.server
import json
import re
import sys
import tarfile

REPOSITORY = "parallax/agent"


def load(archive):
    """The archive's manifest digests with their media types, and every blob by digest."""
    with tarfile.open(archive) as bundle:
        index = json.load(bundle.extractfile("index.json"))
        blobs = {"sha256:" + member.name.rsplit("/", 1)[1]: bundle.extractfile(member).read()
                 for member in bundle if member.isfile() and member.name.startswith("blobs/sha256/")}
    for digest, data in blobs.items():
        if "sha256:" + hashlib.sha256(data).hexdigest() != digest:
            raise SystemExit(f"{digest} does not match its content")
    manifests = {entry["digest"]: entry["mediaType"] for entry in index["manifests"]}
    for digest in manifests:
        manifest = json.loads(blobs[digest])
        for part in [manifest["config"], *manifest["layers"]]:
            if len(blobs[part["digest"]]) != part["size"]:
                raise SystemExit(f"{part['digest']} does not have its size")
    return manifests, blobs


def server(archive, port):
    manifests, blobs = load(archive)

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = 30

        def answer(self, status, body, kind="application/json", digest=None):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            if digest:
                self.send_header("Docker-Content-Digest", digest)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def do_GET(self):
            if self.path == "/v2/":
                return self.answer(200, b"{}")
            asked = re.fullmatch(rf"/v2/{REPOSITORY}/(manifests|blobs)/(sha256:[0-9a-f]{{64}})", self.path)
            kind, digest = asked.groups() if asked else (None, None)
            if kind == "manifests" and digest in manifests:
                return self.answer(200, blobs[digest], manifests[digest], digest)
            if kind == "blobs" and digest in blobs:
                return self.answer(200, blobs[digest], "application/octet-stream", digest)
            self.answer(404, b'{"errors":[{"code":"NOT_FOUND"}]}')

        do_HEAD = do_GET

    made = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    made.manifests = manifests
    return made


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    serving = server(sys.argv[1], int(sys.argv[2]))
    for digest in serving.manifests:
        print(f"127.0.0.1:{serving.server_port}/{REPOSITORY}@{digest}", flush=True)
    serving.serve_forever()
