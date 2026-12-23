from __future__ import annotations

import base64
import io
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from meowbot import intents, llm, media  # noqa: E402


class _Resp:
    def __init__(self, data):
        self._data = data

    def read(self):
        return json.dumps(self._data).encode("utf-8")


class _RespCtx(_Resp):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class MediaImageOptimizationTest(unittest.TestCase):
    def test_sniff_and_force_jpeg_with_transparency(self):
        from PIL import Image

        img = Image.new("RGBA", (40, 30), (255, 0, 0, 128))
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        raw = buf.getvalue()
        self.assertEqual(media._sniff_image_mime(raw), "image/png")
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "a.png"
            path.write_bytes(raw)
            urls = media.fetch_image_data_urls(
                [{"content_type": "image/png", "local_path": str(path)}]
            )
        self.assertEqual(len(urls), 1)
        self.assertTrue(urls[0].startswith("data:image/jpeg;base64,"))
        out = base64.b64decode(urls[0].split(",", 1)[1])
        self.assertTrue(out.startswith(b"\xff\xd8\xff"))
        decoded = Image.open(io.BytesIO(out))
        self.assertEqual(decoded.format, "JPEG")
        # 透明铺白：中间像素不应带红色透明混黑，而是偏浅
        px = decoded.convert("RGB").getpixel((10, 10))
        self.assertGreater(px[0], 200)
        self.assertGreater(min(px[1], px[2]), 100)

    def test_sniff_webp_and_extreme_dimensions_are_bounded(self):
        from PIL import Image

        img = Image.new("RGB", (3000, 120), (10, 20, 30))
        buf = io.BytesIO()
        img.save(buf, format="WEBP", quality=80)
        raw = buf.getvalue()
        self.assertEqual(media._sniff_image_mime(raw), "image/webp")
        out_bytes, out_mime = media._compress_image(raw, "image/webp", max_side=1600)
        self.assertEqual(out_mime, "image/jpeg")
        decoded = Image.open(io.BytesIO(out_bytes))
        self.assertEqual(max(decoded.size), 1600)


class LlmImageRetryOptimizationTest(unittest.TestCase):
    def setUp(self):
        self.config = SimpleNamespace(
            llm_api_key="k",
            llm_base_url="http://127.0.0.1:1/v1",
            llm_model="m",
            llm_timeout=180,
            llm_max_tokens=32,
        )
        self.messages = [{
            "role": "user",
            "content": [
                {"type": "text", "text": "看截图"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}},
            ],
        }]

    def test_unsupported_image_format_retries_once_without_images(self):
        ok = {"choices": [{"message": {"content": "没有图片也能答", "tool_calls": []}}]}
        seen = []

        def fake_urlopen(req, timeout=None):
            payload = json.loads(req.data.decode("utf-8"))
            seen.append(payload)
            if len(seen) == 1:
                body = b'{"error":{"code":11133,"message":"unsupported_image_format"}}'
                raise urllib.error.HTTPError(req.full_url, 400, "bad", {}, io.BytesIO(body))
            return _RespCtx(ok)

        with patch("meowbot.llm.urllib.request.urlopen", side_effect=fake_urlopen), patch(
            "meowbot.llm.time.sleep"
        ):
            msg = llm.chat(self.config, self.messages)

        self.assertEqual(msg["content"], "没有图片也能答")
        self.assertEqual(len(seen), 2)
        first_content = seen[0]["messages"][0]["content"]
        self.assertIsInstance(first_content, list)
        second_content = seen[1]["messages"][0]["content"]
        self.assertIsInstance(second_content, str)
        self.assertIn("看截图", second_content)
        self.assertIn("图片", second_content)
        self.assertNotIn("image_url", second_content)

    def test_timeout_is_clamped_to_180(self):
        self.assertEqual(llm._env_deployment(self.config)["timeout"], 180)
        cfg = SimpleNamespace(**{**self.config.__dict__, "llm_timeout": 999})
        seen_timeouts = []

        def fake_post(url, payload, headers, timeout, retries=(), deadline=None):
            seen_timeouts.append(timeout)
            return {"choices": [{"message": {"content": "ok", "tool_calls": []}}]}

        with patch("meowbot.llm._post_chat", side_effect=fake_post):
            msg = llm.chat(cfg, [{"role": "user", "content": "hi"}])
        self.assertEqual(msg["content"], "ok")
        self.assertEqual(seen_timeouts, [180])


class StartupLogIntentTest(unittest.TestCase):
    def test_log_noise_question_hits_direct_intent(self):
        hit = intents.match("我没有播放，关闭弹幕，为什么会跳这么多警告")
        self.assertIsNotNone(hit)
        self.assertEqual(hit.name, "startup_log_noise")
        self.assertTrue(hit.direct)
        self.assertIn("不影响", hit.answer)


if __name__ == "__main__":
    unittest.main()