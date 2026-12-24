import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "check_lives.py")


class Handler(BaseHTTPRequestHandler):
    seq = 0

    def log_message(self, *_args):
        pass

    def _send(self, code, body: bytes, ctype="application/vnd.apple.mpegurl", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        path = self.path.split("?")[0]
        ua = self.headers.get("User-Agent", "")
        if path in ("/ua.m3u8", "/ua-seg.ts"):
            if ua != "AptvPlayer-UA":
                self._send(403, b"forbidden", "text/plain")
                return
        if path == "/ok.m3u8" or path == "/live.m3u8":
            Handler.seq += 1
            body = f"#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:{Handler.seq}\n#EXTINF:2,\n/seg.ts\n".encode()
            self._send(200, body)
        elif path == "/master.m3u8":
            self._send(200, b"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\n/ok.m3u8\n")
        elif path == "/ua.m3u8":
            Handler.seq += 1
            body = f"#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:{Handler.seq}\n#EXTINF:2,\n/ua-seg.ts\n".encode()
            self._send(200, body)
        elif path == "/vod.m3u8":
            self._send(200, b"#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:2,\n/seg.ts\n#EXT-X-ENDLIST\n")
        elif path == "/frozen.m3u8":
            self._send(200, b"#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:2,\n/seg.ts\n")
        elif path in ("/seg.ts", "/ua-seg.ts"):
            self._send(200, b"G" * 4096, "video/mp2t")
        elif path == "/flv":
            self._send(200, b"FLV\x01" + b"\x00" * 8192, "video/x-flv")
        else:
            self._send(404, b"not found", "text/plain")


class CheckLivesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_parse_headers_and_metadata(self):
        spec = importlib.util.spec_from_file_location("check_lives", SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        text = (
            '#EXTM3U x-tvg-url="http://epg/x.xml"\n'
            '#EXTINF:-1 tvg-id="CCTV1" tvg-logo="http://logo.png" group-title="央视" '
            'http-user-agent="AptvPlayer-UA" http-referrer="http://ref/" catchup="append" '
            'catchup-source="http://c?start=${(b)yyyyMMddHHmmss}" catchup-days="7",CCTV-1\n'
            '#EXTVLCOPT:http-user-agent=OverrideUA\n'
            'http://x/live.m3u8\n'
        )
        parsed = mod.parse_m3u(text)
        self.assertEqual(parsed["meta"]["epg"], "http://epg/x.xml")
        e = parsed["entries"][0]
        self.assertEqual(e["epgId"], "CCTV1")
        self.assertEqual(e["logo"], "http://logo.png")
        self.assertEqual(e["catchupDays"], "7")
        self.assertEqual(e["headers"]["User-Agent"], "OverrideUA")
        self.assertEqual(e["headers"]["Referer"], "http://ref/")

    def test_check_and_merge(self):
        base = f"http://127.0.0.1:{self.port}"
        with tempfile.TemporaryDirectory() as td:
            inp = os.path.join(td, "in.m3u")
            out = os.path.join(td, "out.m3u")
            status = os.path.join(td, "status.json")
            with open(inp, "w", encoding="utf-8") as f:
                f.write(
                    "#EXTM3U\n"
                    f'#EXTINF:-1 group-title="测试",正常台\n{base}/master.m3u8\n'
                    f'#EXTINF:-1 group-title="测试" http-user-agent="AptvPlayer-UA",UA台\n{base}/ua.m3u8\n'
                    f'#EXTINF:-1 group-title="测试",VOD台\n{base}/vod.m3u8\n'
                    f'#EXTINF:-1 group-title="测试",冻结台\n{base}/frozen.m3u8\n'
                    f'#EXTINF:-1 group-title="测试",死链台\n{base}/missing.m3u8\n'
                    f'#EXTINF:-1 group-title="测试",FLV台\n{base}/flv\n'
                )
            cp = subprocess.run(
                [
                    sys.executable,
                    SCRIPT,
                    "--input",
                    inp,
                    "--out",
                    out,
                    "--status",
                    status,
                    "--node",
                    "测试节点",
                    "--freeze-sec",
                    "0.3",
                    "--timeout",
                    "2",
                    "--workers",
                    "4",
                ],
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(cp.returncode, 0, cp.stderr)
            data = json.load(open(status, encoding="utf-8"))
            self.assertEqual(data["total"], 6)
            self.assertEqual(data["alive"], 3)
            self.assertEqual(data["nodes"], ["测试节点"])
            states = {c["name"]: c["alive"] for c in data["channels"]}
            self.assertTrue(states["正常台"])
            self.assertTrue(states["UA台"])
            self.assertTrue(states["FLV台"])
            self.assertFalse(states["VOD台"])
            self.assertFalse(states["冻结台"])
            self.assertFalse(states["死链台"])
            ua_line = next(c["lines"][0] for c in data["channels"] if c["name"] == "UA台")
            self.assertEqual(ua_line["state"], "live")
            m3u = open(out, encoding="utf-8").read()
            self.assertIn("正常台", m3u)
            self.assertIn('http-user-agent="AptvPlayer-UA"', m3u)
            self.assertIn("FLV台", m3u)
            self.assertNotIn("VOD台", m3u)
            self.assertNotIn("冻结台", m3u)

            # 多出口合并：A 判死、B 判活的线路保留
            node_a = json.load(open(status, encoding="utf-8"))
            node_b = json.loads(json.dumps(node_a))
            node_b["nodes"] = ["节点B"]
            dead = next(c for c in node_b["channels"] if c["name"] == "死链台")["lines"][0]
            dead["alive"] = True
            dead["state"] = "live"
            dead["nodes"] = {"节点B": {"alive": True, "state": "live", "latencyMs": 10, "error": ""}}
            node_b["lines"] = [dict(l) for l in node_b["lines"] if l["channel"] != "死链台"]
            extra = {
                "channel": "死链台",
                "group": "测试",
                "url": f"{base}/missing.m3u8",
                "alive": True,
                "state": "live",
                "nodes": {"节点B": {"alive": True, "state": "live", "latencyMs": 10, "error": ""}},
            }
            node_b["lines"].append(extra)
            pa = os.path.join(td, "a.json")
            pb = os.path.join(td, "b.json")
            json.dump(node_a, open(pa, "w", encoding="utf-8"), ensure_ascii=False)
            json.dump(node_b, open(pb, "w", encoding="utf-8"), ensure_ascii=False)
            m_out = os.path.join(td, "merged.m3u")
            m_status = os.path.join(td, "merged.json")
            cp2 = subprocess.run(
                [sys.executable, SCRIPT, "--merge", pa, pb, "--out", m_out, "--status", m_status],
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(cp2.returncode, 0, cp2.stderr)
            merged = json.load(open(m_status, encoding="utf-8"))
            self.assertEqual(set(merged["nodes"]), {"测试节点", "节点B"})
            dead_ch = next(c for c in merged["channels"] if c["name"] == "死链台")
            self.assertTrue(dead_ch["alive"])
            self.assertIn("死链台", open(m_out, encoding="utf-8").read())


if __name__ == "__main__":
    unittest.main()