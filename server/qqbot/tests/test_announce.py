from __future__ import annotations

import base64
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from meowbot import announce  # noqa: E402

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8"
    "/5+hHgAHggJ/PzWvWQAAAABJRU5ErkJggg=="
)


class FakeHTTP:
    def __init__(self):
        self.calls = []
        self.put_calls = []
        self.delete_calls = []
        self.media_seq = 0
        self.fail = False

    def __call__(self, url, payload, headers):
        self.calls.append((url, payload, dict(headers)))
        if url == announce.TOKEN_URL:
            return 200, {"access_token": "token", "expires_in": 7200}
        if url.endswith("/files"):
            return 200, {"file_info": "FILE1"}
        if url.endswith("/v2/media-images/prepare"):
            return 200, {
                "upload_id": "UP1",
                "presigned_url": "https://upload.example/put",
            }
        if url.endswith("/v2/media-images/complete"):
            self.media_seq += 1
            n = self.media_seq
            return 200, {
                "image_id": "IMG1" if n == 1 else f"IMG{n}",
                "url": (
                    "qqbot-media://image/v1/token"
                    if n == 1
                    else f"qqbot-media://image/v1/token{n}"
                ),
            }
        if url.endswith("/messages"):
            if self.fail:
                return 400, {"message": "no permission"}
            return 200, {"id": "m1"}
        return 200, {}

    def put(self, url, data, content_type):
        self.put_calls.append((url, data, content_type))
        return "etag"

    def delete(self, image_id):
        self.delete_calls.append(image_id)
        return True


class Cfg:
    appid = "app"
    secret = "secret"


class AnnouncementTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.cfg = Cfg()
        self.cfg.state_dir = self.root
        self.store = announce.AnnouncementStore(self.root / "announce.sqlite3")
        self.addCleanup(self.store.close)
        self.http = FakeHTTP()
        self.service = announce.AnnouncementService(
            self.cfg,
            self.store,
            http=self.http,
            put=self.http.put,
            delete=self.http.delete,
        )

    def _messages(self):
        return [call for call in self.http.calls if call[0].endswith("/messages")]

    def test_send_text(self):
        ok, error = self.service.send_text("g1", "公告正文")
        self.assertTrue(ok, error)
        payload = self._messages()[0][1]
        self.assertEqual(payload, {"msg_type": 0, "content": "公告正文"})
        headers = self._messages()[0][2]
        self.assertEqual(headers["Authorization"], "QQBot token")

    def test_send_mentions_uses_markdown(self):
        member = "A" * 32
        ok, error = self.service.send_text("g1", "公告正文", mentions=[member, member])
        self.assertTrue(ok, error)
        payload = self._messages()[0][1]
        self.assertEqual(payload["msg_type"], 2)
        self.assertEqual(
            payload["markdown"]["content"],
            f'<qqbot-at-user id="{member}" /> 公告正文',
        )

    def test_batch_stores_mentions_per_group(self):
        member = "B" * 32
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1", "g2"], text="公告",
            image_path="", at_all=False, operator="test",
            mentions={"g1": [member]},
        )
        rows = self.store.due(time.time() + 1)
        by_group = {row["group"]: row for row in rows}
        self.assertEqual(by_group["g1"]["mentions"], [member])
        self.assertEqual(by_group["g2"]["mentions"], [])

    def test_send_one_mentions_payload(self):
        member = "C" * 32
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="公告",
            image_path="", at_all=False, operator="test",
            mentions={"g1": [member]},
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        payload = self._messages()[0][1]
        self.assertEqual(payload["msg_type"], 2)
        self.assertIn(f'<qqbot-at-user id="{member}" />', payload["markdown"]["content"])

    def test_mentions_require_text(self):
        member = "D" * 32
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="",
            image_path="", at_all=False, operator="test",
            mentions={"g1": [member]},
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertFalse(ok)
        self.assertIn("@群成员", error)

    def test_at_all_prefix(self):
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="公告",
            image_path="", at_all=True, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        content = self._messages()[0][1]["content"]
        self.assertTrue(content.startswith(announce.AT_ALL))
        self.assertIn("公告", content)

    def test_at_all_daily_limit(self):
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="第一次",
            image_path="", at_all=True, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        self.store.mark(row["id"], "sent", sent_ts=time.time())
        self.store.create_batch(
            batch="b2", send_at=0, groups=["g1"], text="第二次",
            image_path="", at_all=True, operator="test",
        )
        row2 = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row2)
        self.assertFalse(ok)
        self.assertIn("已经用过", error)

    def test_image_with_text_single_markdown_with_size(self):
        image = self.root / "a.png"
        image.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="配文",
            image_path=str(image), image_mode="upload", at_all=False, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        messages = self._messages()
        self.assertEqual([call[1].get("msg_type") for call in messages], [2])
        content = messages[0][1]["markdown"]["content"]
        self.assertIn("配文", content)
        self.assertIn("![配图 #1px #1px](qqbot-media://image/v1/token)", content)
        self.assertFalse(any(call[0].endswith("/files") for call in self.http.calls))
        self.assertEqual(len([c for c in self.http.calls if c[0].endswith("/media-images/prepare")]), 1)
        self.assertEqual(len(self.http.put_calls), 1)
        self.assertEqual(self.http.delete_calls, ["IMG1"])

    def test_markdown_image_size_scaled_to_recommended_max(self):
        from PIL import Image as PILImage

        image = self.root / "large.png"
        PILImage.new("RGB", (1000, 2000), "white").save(image)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="配文",
            image_path=str(image), image_mode="upload", at_all=False, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        content = self._messages()[0][1]["markdown"]["content"]
        self.assertIn("![配图 #540px #1080px](qqbot-media://image/v1/token)", content)

    def test_image_with_text_at_all_single_markdown(self):
        image = self.root / "a.png"
        image.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="配文",
            image_path=str(image), image_mode="upload", at_all=True, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        messages = self._messages()
        self.assertEqual([call[1].get("msg_type") for call in messages], [2])
        content = messages[0][1]["markdown"]["content"]
        self.assertTrue(content.startswith(announce.AT_ALL))
        self.assertIn("配文", content)
        self.assertIn("![配图 #1px #1px](qqbot-media://image/v1/token)", content)

    def test_image_with_text_and_mentions_single_markdown(self):
        member = "E" * 32
        image = self.root / "a.png"
        image.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="配文",
            image_path=str(image), image_mode="upload", at_all=True, operator="test",
            mentions={"g1": [member]},
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        messages = self._messages()
        self.assertEqual([call[1].get("msg_type") for call in messages], [2])
        content = messages[0][1]["markdown"]["content"]
        self.assertTrue(content.startswith(f'<qqbot-at-user id="{member}" /> '))
        self.assertIn(announce.AT_ALL, content)
        self.assertIn("配文", content)
        self.assertIn("![配图 #1px #1px](qqbot-media://image/v1/token)", content)

    def test_multi_image_with_text_single_markdown(self):
        image1 = self.root / "a.png"
        image2 = self.root / "b.png"
        image1.write_bytes(PNG)
        image2.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="配文",
            image_path=str(image1), image_paths=[str(image1), str(image2)],
            image_mode="upload", at_all=False, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        self.assertEqual(row["image_paths"], [str(image1), str(image2)])
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        messages = self._messages()
        self.assertEqual([call[1].get("msg_type") for call in messages], [2])
        content = messages[0][1]["markdown"]["content"]
        self.assertEqual(content.count("配文"), 1)
        self.assertIn("![配图1 #1px #1px](qqbot-media://image/v1/token)", content)
        self.assertIn("![配图2 #1px #1px](qqbot-media://image/v1/token2)", content)
        self.assertFalse(any(call[0].endswith("/files") for call in self.http.calls))
        self.assertEqual(len([c for c in self.http.calls if c[0].endswith("/media-images/prepare")]), 2)
        self.assertEqual(len(self.http.put_calls), 2)
        self.assertEqual(self.http.delete_calls, ["IMG1", "IMG2"])

    def test_multi_image_only_single_markdown(self):
        image1 = self.root / "a.png"
        image2 = self.root / "b.png"
        image1.write_bytes(PNG)
        image2.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="",
            image_path=str(image1), image_paths=[str(image1), str(image2)],
            image_mode="upload", at_all=False, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        messages = self._messages()
        self.assertEqual([call[1].get("msg_type") for call in messages], [2])
        content = messages[0][1]["markdown"]["content"]
        self.assertIn("![配图1 #1px #1px](qqbot-media://image/v1/token)", content)
        self.assertIn("![配图2 #1px #1px](qqbot-media://image/v1/token2)", content)

    def test_multi_image_with_mentions_single_markdown(self):
        member = "F" * 32
        image1 = self.root / "a.png"
        image2 = self.root / "b.png"
        image1.write_bytes(PNG)
        image2.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="配文",
            image_path=str(image1), image_paths=[str(image1), str(image2)],
            image_mode="upload", at_all=False, operator="test",
            mentions={"g1": [member]},
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        messages = self._messages()
        self.assertEqual([call[1].get("msg_type") for call in messages], [2])
        content = messages[0][1]["markdown"]["content"]
        self.assertTrue(content.startswith(f'<qqbot-at-user id="{member}" /> '))
        self.assertIn("![配图1 #1px #1px](qqbot-media://image/v1/token)", content)
        self.assertIn("![配图2 #1px #1px](qqbot-media://image/v1/token2)", content)
        self.assertEqual(self.http.delete_calls, ["IMG1", "IMG2"])

    def test_upload_image_only_stays_native_image(self):
        image = self.root / "a.png"
        image.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="",
            image_path=str(image), image_mode="upload", at_all=False, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        self.assertEqual([call[1].get("msg_type") for call in self._messages()], [7])
        self.assertFalse(any("/media-images/" in call[0] for call in self.http.calls))

    def test_image_with_text_failure_does_not_split(self):
        image = self.root / "a.png"
        image.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="配文",
            image_path=str(image), image_mode="upload", at_all=False, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        self.http.fail = True
        ok, error = self.service.send_one(row)
        self.assertFalse(ok)
        self.assertIn("图文消息发送失败", error)
        self.assertEqual([call[1].get("msg_type") for call in self._messages()], [2])
        self.assertFalse(any(call[0].endswith("/files") for call in self.http.calls))
        self.assertEqual(self.http.delete_calls, ["IMG1"])

    def test_card_sends_image_only(self):
        image = self.root / "card.png"
        image.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="卡片正文",
            image_path=str(image), image_mode="card", at_all=False, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        kinds = [call[1].get("msg_type") for call in self._messages()]
        self.assertEqual(kinds, [7])

    def test_card_with_at_all_sends_short_text(self):
        image = self.root / "card.png"
        image.write_bytes(PNG)
        self.store.create_batch(
            batch="b1", send_at=0, groups=["g1"], text="卡片正文",
            image_path=str(image), image_mode="card", at_all=True, operator="test",
        )
        row = self.store.due(time.time() + 1)[0]
        ok, error = self.service.send_one(row)
        self.assertTrue(ok, error)
        contents = [call[1].get("content") for call in self._messages() if call[1].get("msg_type") == 0]
        self.assertEqual(len(contents), 1)
        self.assertTrue(contents[0].startswith(announce.AT_ALL))
        self.assertNotIn("卡片正文", contents[0])

    def test_store_due_and_cancel(self):
        ids = self.store.create_batch(
            batch="b1", send_at=time.time() + 3600, groups=["g1", "g2"],
            text="稍后", image_path="", at_all=False, operator="test",
        )
        self.assertEqual(len(ids), 2)
        self.assertEqual(self.store.due(time.time()), [])
        self.assertTrue(self.store.cancel(ids[0]))
        self.assertFalse(self.store.cancel(ids[0]))
        due = self.store.due(time.time() + 7200)
        self.assertEqual([row["id"] for row in due], [ids[1]])

    def test_old_db_gets_image_paths_and_fallback(self):
        path = self.root / "old.sqlite3"
        db = sqlite3.connect(str(path))
        db.executescript(
            """
            CREATE TABLE announcements (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                batch TEXT NOT NULL DEFAULT '',
                created_ts REAL NOT NULL,
                send_at REAL NOT NULL,
                group_openid TEXT NOT NULL DEFAULT '',
                text TEXT NOT NULL DEFAULT '',
                image_path TEXT NOT NULL DEFAULT '',
                image_mode TEXT NOT NULL DEFAULT '',
                at_all INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'scheduled',
                error TEXT NOT NULL DEFAULT '',
                sent_ts REAL,
                operator TEXT NOT NULL DEFAULT '',
                mentions TEXT NOT NULL DEFAULT '[]'
            );
            """
        )
        db.execute(
            "INSERT INTO announcements(batch, created_ts, send_at, group_openid,"
            " text, image_path, image_mode, at_all, status, operator, mentions)"
            " VALUES('b',0,0,'g1','旧公告','/tmp/old.png','upload',0,'scheduled','test','[]')"
        )
        db.commit()
        db.close()
        store = announce.AnnouncementStore(path)
        self.addCleanup(store.close)
        cols = {row[1] for row in store._db.execute("PRAGMA table_info(announcements)")}
        self.assertIn("image_paths", cols)
        rows = store.due(1)
        self.assertEqual(rows[0]["image_paths"], ["/tmp/old.png"])
        self.assertEqual(rows[0]["image_path"], "/tmp/old.png")

    def test_save_upload(self):
        path = self.service.save_upload(PNG, "a.png")
        self.assertTrue(path.exists())
        with self.assertRaises(ValueError):
            self.service.save_upload(b"<svg></svg>", "a.svg")

    def test_record_sent_visible_in_history(self):
        row_id = self.store.record_sent(
            group="g1", text="猫窝 v1.5.7 已发布", at_all=False,
            batch="notify-1.5.7", operator="发版通知",
        )
        self.assertGreater(row_id, 0)
        rows = self.store.recent(limit=5)
        self.assertEqual(rows[0]["text"], "猫窝 v1.5.7 已发布")
        self.assertEqual(rows[0]["status"], "sent")
        self.assertEqual(rows[0]["operator"], "发版通知")
        self.assertEqual(rows[0]["batch"], "notify-1.5.7")

    def test_send_failure_reports_error(self):
        self.http.fail = True
        ok, error = self.service.send_text("g1", "公告")
        self.assertFalse(ok)
        self.assertIn("no permission", error)


if __name__ == "__main__":
    unittest.main()
