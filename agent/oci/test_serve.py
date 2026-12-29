import hashlib
import http.client
import io
import json
import pathlib
import tarfile
import tempfile
import threading
import unittest

from package import build
from serve import load, server
from test_package import elf


class Serve(unittest.TestCase):
    def setUp(self):
        self.data, self.digest = build(elf(1))
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.archive = pathlib.Path(self.directory.name, "image.tar")
        self.archive.write_bytes(self.data)

    def test_serves_the_archive_unchanged_on_loopback_and_nothing_else(self):
        serving = server(self.archive, 0)
        threading.Thread(target=serving.serve_forever, daemon=True).start()
        self.addCleanup(serving.server_close)
        self.addCleanup(serving.shutdown)
        self.assertEqual(serving.server_address[0], "127.0.0.1")

        def ask(path, method="GET"):
            link = http.client.HTTPConnection("127.0.0.1", serving.server_port, timeout=5)
            link.request(method, path)
            answer = link.getresponse()
            body = answer.read()
            link.close()
            return answer, body

        self.assertEqual(ask("/v2/")[0].status, 200)
        answer, manifest = ask(f"/v2/parallax/agent/manifests/{self.digest}")
        self.assertEqual("sha256:" + hashlib.sha256(manifest).hexdigest(), self.digest)
        self.assertEqual(answer.getheader("Content-Type"), "application/vnd.oci.image.manifest.v1+json")
        parsed = json.loads(manifest)
        for part in [parsed["config"], *parsed["layers"]]:
            _, blob = ask(f"/v2/parallax/agent/blobs/{part['digest']}")
            self.assertEqual("sha256:" + hashlib.sha256(blob).hexdigest(), part["digest"])
            self.assertEqual(len(blob), part["size"])
        head, body = ask(f"/v2/parallax/agent/manifests/{self.digest}", "HEAD")
        self.assertEqual((head.status, body, head.getheader("Content-Length")), (200, b"", str(len(manifest))))
        for path in ("/", "/v2/_catalog", "/v2/parallax/agent/manifests/phase-2b2",
                     "/v2/parallax/agent/blobs/sha256:" + "0" * 64, "/v2/parallax/agent/blobs/../../index.json",
                     f"/v2/parallax/agent/manifests/{parsed['config']['digest']}"):
            self.assertEqual(ask(path)[0].status, 404, path)
        self.assertEqual(ask("/v2/", "PUT")[0].status, 501)

    def test_refuses_an_archive_with_a_changed_blob(self):
        with tarfile.open(fileobj=io.BytesIO(self.data)) as before, tarfile.open(self.archive, "w") as after:
            for member in before:
                data = before.extractfile(member).read()
                if member.name.endswith(self.digest.split(":")[1]):
                    data = data.replace(b"{", b" ", 1)
                after.addfile(member, io.BytesIO(data))
        with self.assertRaisesRegex(SystemExit, "does not match"):
            load(self.archive)


if __name__ == "__main__":
    unittest.main()
