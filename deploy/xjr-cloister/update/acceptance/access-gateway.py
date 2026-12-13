"""Access-only gateway mount. Run with python3 -IB update/acceptance/access-gateway.py."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

UPDATE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(UPDATE))
import _runtime as rt


class AccessGateway(unittest.TestCase):
    def test_exact_mount(self):
        original = (UPDATE.parent / "compose.yaml").read_text()
        candidate = rt.gateway_compose(original)
        self.assertEqual(candidate.replace(rt.GATEWAY_BIND + "\n", ""), original)
        self.assertEqual(rt.gateway_compose(candidate), candidate)
        self.assertIn(rt.GATEWAY_BIND, candidate.split("  project:\n")[0])
        for other in (original.replace("  access:\n", "  other:\n"),
                      candidate.replace("access-gateway:ro", "access-gateway:rw"),
                      candidate + rt.GATEWAY_BIND + "\n",
                      original.replace(rt.ACCESS_ANCHOR, "  other:\n" + rt.ACCESS_ANCHOR)):
            with self.assertRaises(ValueError):
                rt.gateway_compose(other)

    def test_site_review(self):
        with tempfile.TemporaryDirectory() as temp:
            d = Path(temp)
            site = UPDATE.parent
            (d / "mcp").mkdir()
            for key in ("compose.yaml", "mcp/compose.yaml", "cloister.conf"):
                (d / key).write_bytes((site / key).read_bytes())
            with patch.object(rt, "live", lambda key: site / key), patch.object(rt, "ROUTE", site / "cloister.conf"), patch.object(rt, "GATEWAY_SECRET", d / "optin"):
                rt.stage_gateway(d)
                path = d / "compose.yaml"
                self.assertEqual(path.read_bytes(), (site / "compose.yaml").read_bytes())
                candidate = rt.gateway_compose(path.read_text())
                path.write_text(candidate)
                with self.assertRaises(ValueError):
                    rt.check_site_files(d)
                (d / "optin").touch(mode=0o600)
                with self.assertRaises(ValueError):
                    rt.stage_gateway(d)
                rt.check_site_files(d)
                for bad in (candidate.replace("access-gateway:ro", "access-gateway:rw"),
                            candidate.replace("18086", "18089"), candidate + rt.GATEWAY_BIND + "\n"):
                    path.write_text(bad)
                    with self.assertRaises(ValueError):
                        rt.check_site_files(d)


if __name__ == "__main__":
    unittest.main()
