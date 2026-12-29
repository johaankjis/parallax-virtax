import gzip
import io
import json
import struct
import tarfile
import unittest

from package import build, ENTRYPOINT, sha


def elf(*segments):
    data = bytearray(64 + 56 * len(segments))
    data[:6] = b"\x7fELF\x02\x01"
    struct.pack_into("<HH", data, 16, 2, 62)
    struct.pack_into("<Q", data, 32, 64)
    struct.pack_into("<HH", data, 54, 56, len(segments))
    for n, code in enumerate(segments):
        struct.pack_into("<I", data, 64 + n * 56, code)
    return bytes(data)


class Package(unittest.TestCase):
    def test_deterministic_oci_layout_and_all_descriptors(self):
        agent = elf(1)
        archive, digest = build(agent)
        self.assertEqual(build(agent), (archive, digest))
        with tarfile.open(fileobj=io.BytesIO(archive)) as bundle:
            def descriptor(desc):
                name = desc["digest"].replace(":", "/")
                data = bundle.extractfile("blobs/" + name).read()
                self.assertEqual(name, "sha256/" + sha(data))
                self.assertEqual(desc["size"], len(data))
                return data

            index = json.load(bundle.extractfile("index.json"))
            self.assertEqual(index["manifests"][0]["digest"], digest)
            manifest = json.loads(descriptor(index["manifests"][0]))
            config = json.loads(descriptor(manifest["config"]))
            layer = gzip.decompress(descriptor(manifest["layers"][0]))
            self.assertEqual(config["config"]["Entrypoint"], ENTRYPOINT)
            self.assertEqual(config["rootfs"]["diff_ids"], ["sha256:" + sha(layer)])
            with tarfile.open(fileobj=io.BytesIO(layer)) as image:
                binary = image.getmember("bin/parallax-agent")
                self.assertEqual((binary.mode, binary.uid, binary.gid, binary.mtime), (0o755, 0, 0, 0))
                self.assertEqual(image.extractfile(binary).read(), agent)

    def test_rejects_nonexecutables_and_interpreters(self):
        for bad in (b"not ELF", elf(), elf(1, 3)):
            with self.assertRaises(ValueError):
                build(bad)

    def test_rejects_dynamic_dependency(self):
        data = bytearray(elf(1, 2))
        struct.pack_into("<Q16xQ", data, 64 + 56 + 8, len(data), 32)
        data.extend(struct.pack("<qQqQ", 1, 123, 0, 0))
        with self.assertRaisesRegex(ValueError, "DT_NEEDED"):
            build(data)
