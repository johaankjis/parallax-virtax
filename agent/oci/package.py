#!/usr/bin/env python3
"""Build a deterministic OCI image-layout archive from the static service binary."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import struct
import tarfile

MANIFEST = "application/vnd.oci.image.manifest.v1+json"
CONFIG = "application/vnd.oci.image.config.v1+json"
LAYER = "application/vnd.oci.image.layer.v1.tar+gzip"
INDEX = "application/vnd.oci.image.index.v1+json"
ENTRYPOINT = ["/bin/parallax-agent", "service", "/run/parallax-agent"]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def tar(entries):
    target = io.BytesIO()
    with tarfile.open(fileobj=target, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, data, mode in entries:
            item = tarfile.TarInfo(name)
            item.size = len(data)
            item.mode = mode
            archive.addfile(item, io.BytesIO(data))
    return target.getvalue()


def check_binary(agent):
    # Reject another architecture and executables with an ELF interpreter.
    if len(agent) < 64 or agent[:6] != b"\x7fELF\x02\x01":
        raise ValueError("expected little-endian ELF64")
    kind, machine = struct.unpack_from("<HH", agent, 16)
    offset, = struct.unpack_from("<Q", agent, 32)
    size, count = struct.unpack_from("<HH", agent, 54)
    if kind not in (2, 3) or machine != 62 or size != 56 or count == 0 or offset + size * count > len(agent):
        raise ValueError("expected an x86-64 executable with valid program headers")
    segments = [struct.unpack_from("<I", agent, offset + n * size)[0] for n in range(count)]
    if 1 not in segments or 3 in segments:
        raise ValueError("expected a static executable without PT_INTERP")
    for n, kind in enumerate(segments):
        if kind != 2:  # PT_DYNAMIC (static PIE may have one)
            continue
        start, length = struct.unpack_from("<Q16xQ", agent, offset + n * size + 8)
        if start + length > len(agent) or length % 16:
            raise ValueError("invalid ELF dynamic segment")
        for tag, _ in struct.iter_unpack("<qQ", agent[start:start + length]):
            if tag == 0:
                break
            if tag == 1:
                raise ValueError("unexpected ELF DT_NEEDED entry")


def build(agent):
    check_binary(agent)
    files = {}

    def blob(kind, data):
        digest = sha(data)
        files["blobs/sha256/" + digest] = data
        return {"mediaType": kind, "digest": "sha256:" + digest, "size": len(data)}

    layer_tar = tar([("bin/parallax-agent", agent, 0o755)])
    layer = blob(LAYER, gzip.compress(layer_tar, compresslevel=9, mtime=0))
    config = blob(CONFIG, canonical({"architecture": "amd64", "os": "linux",
                  "config": {"Entrypoint": ENTRYPOINT},
                  "rootfs": {"type": "layers", "diff_ids": ["sha256:" + sha(layer_tar)]}}))
    manifest = blob(MANIFEST, canonical({"schemaVersion": 2, "mediaType": MANIFEST,
                                        "config": config, "layers": [layer]}))
    manifest["platform"] = {"architecture": "amd64", "os": "linux"}
    manifest["annotations"] = {"org.opencontainers.image.ref.name": "phase-2b2"}
    files["index.json"] = canonical({"schemaVersion": 2, "mediaType": INDEX, "manifests": [manifest]})
    files["oci-layout"] = canonical({"imageLayoutVersion": "1.0.0"})
    return tar([(name, data, 0o644) for name, data in sorted(files.items())]), manifest["digest"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    agent = args.agent.read_bytes()
    archive, digest = build(agent)
    args.output.write_bytes(archive)
    print(f"agent sha256:{sha(agent)}")
    print(f"image manifest {digest}")
    print(f"archive sha256:{sha(archive)}")


if __name__ == "__main__":
    main()
