from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from meowbot.settings import SettingsStore  # noqa: E402


class Cfg:
    admin_openids = frozenset({"admin1"})
    group_allowlist = frozenset({"g1"})
    auto_answer = "off"
    auto_groups = frozenset()
    auto_delay = 90
    auto_admin_delay = 180
    auto_admin_takeover = True
    auto_skip_admins = True
    auto_min_score = 12.0
    auto_min_docs = 2
    auto_max_chars = 600
    auto_user_cooldown = 600
    auto_group_gap = 180
    auto_daily_group = 10
    auto_daily_user = 2
    auto_per_minute = 1
    auto_quiet = ""
    welcome_reply = "off"
    welcome_bot = "welcomebot"
    welcome_text = "新人可以直接问我"
    welcome_daily_group = 20
    welcome_gap = 30
    image_reply = "always"
    image_min_chars = 350
    segment_len = 700
    max_segments = 3
    max_chars = 1200
    min_score = 8.0
    top_k = 4
    rewrite_enabled = True
    daily_group_limit = 300
    daily_user_limit = 30
    issue_enabled = False
    issue_daily = 5
    notify_enabled = True
    notify_groups = frozenset({"g1"})
    notify_at_all = True
    notify_links = False
    notify_quiet = ""


class SettingsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "settings.sqlite3"
        self.cfg = Cfg()
        self.store = SettingsStore(self.path, self.cfg)
        self.addCleanup(self.store.close)

    def test_defaults_come_from_env(self):
        self.assertEqual(self.store.value("auto_answer"), "off")
        self.assertEqual(self.store.value("auto_delay"), 90)
        self.assertEqual(self.store.source("auto_delay"), "env")

    def test_global_then_group_override(self):
        self.store.set("auto_delay", 120)
        self.assertEqual(self.store.value("auto_delay"), 120)
        self.assertEqual(self.store.source("auto_delay"), "global")
        self.store.set("auto_delay", 30, "g1")
        self.assertEqual(self.store.value("auto_delay", "g1"), 30)
        self.assertEqual(self.store.source("auto_delay", "g1"), "group")
        self.assertEqual(self.store.value("auto_delay", "g2"), 120)
        self.store.unset("auto_delay", "g1")
        self.assertEqual(self.store.value("auto_delay", "g1"), 120)
        self.store.unset("auto_delay")
        self.assertEqual(self.store.value("auto_delay", "g1"), 90)

    def test_validation(self):
        with self.assertRaises(ValueError):
            self.store.set("auto_answer", "loud")
        with self.assertRaises(ValueError):
            self.store.set("auto_delay", 99999)
        with self.assertRaises(ValueError):
            self.store.set("auto_groups", "g1", "g1")  # 不支持按群

    def test_auto_quota_high_limits(self):
        self.store.set("auto_daily_group", 500)
        self.store.set("auto_daily_user", 50)
        self.store.set("auto_user_cooldown", 300)
        self.assertEqual(self.store.value("auto_daily_group"), 500)
        self.assertEqual(self.store.value("auto_daily_user"), 50)
        self.assertEqual(self.store.value("auto_user_cooldown"), 300)
        with self.assertRaises(ValueError):
            self.store.set("auto_daily_group", 501)

    def test_bool_and_float_coercion(self):
        self.store.set("auto_admin_takeover", "关")
        self.assertFalse(self.store.value("auto_admin_takeover"))
        self.store.set("auto_admin_takeover", "开")
        self.assertTrue(self.store.value("auto_admin_takeover"))
        self.store.set("auto_min_score", "14.5")
        self.assertEqual(self.store.value("auto_min_score"), 14.5)

    def test_persistence(self):
        self.store.set("auto_answer", "shadow", "g1")
        self.store.set_owner("g1", "owner1")
        self.store.close()
        reopened = SettingsStore(self.path, self.cfg)
        self.addCleanup(reopened.close)
        self.assertEqual(reopened.value("auto_answer", "g1"), "shadow")
        self.assertEqual(reopened.owner("g1"), "owner1")

    def test_privileged(self):
        self.assertTrue(self.store.is_privileged("g1", "admin1"))
        self.assertFalse(self.store.is_privileged("g1", "u1"))
        self.store.set_owner("g1", "owner1")
        self.assertTrue(self.store.is_privileged("g1", "owner1"))
        self.assertIn("owner1", self.store.privileged_openids("g1"))

    def test_effective_and_schema(self):
        data = self.store.effective("g1")
        self.assertEqual(data["auto_answer"]["value"], "off")
        self.assertEqual(data["auto_answer"]["source"], "env")
        keys = {item["key"] for item in self.store.schema_json()}
        self.assertIn("auto_delay", keys)
        self.assertIn("image_reply", keys)
        self.assertIn("model_cooldown_sec", keys)
        self.assertEqual(self.store.value("model_cooldown_sec"), 180)

    def test_reset_group(self):
        self.store.set("auto_delay", 30, "g1")
        self.store.set("auto_daily_group", 3, "g1")
        self.store.set("min_score", 5, "g1")
        count = self.store.reset_group("g1", prefix="auto_")
        self.assertEqual(count, 2)
        self.assertEqual(self.store.value("auto_delay", "g1"), 90)
        self.assertEqual(self.store.value("min_score", "g1"), 5)

    def test_audit_masks_api_key(self):
        raw = json.dumps(
            {
                "strategy": "provider_first",
                "providers": [
                    {
                        "name": "主站",
                        "base_url": "https://x.example/v1",
                        "api_key": "sk-secret-123",
                        "models": [{"name": "m1"}],
                    }
                ],
            },
            ensure_ascii=False,
        )
        self.store.set("llm_config", raw)
        rows = self.store.history(limit=5)
        text = json.dumps(rows, ensure_ascii=False)
        self.assertNotIn("sk-secret-123", text)
        self.assertIn("***", text)
        self.assertIn("主站", text)

    def test_llm_config_encrypted_at_rest(self):
        raw = json.dumps(
            {"providers": [{"name": "主站", "api_key": "sk-plain-xyz", "models": []}]},
            ensure_ascii=False,
        )
        self.store.set("llm_config", raw)
        row = self.store._db.execute(
            "SELECT value FROM settings WHERE key='llm_config'"
        ).fetchone()
        self.assertTrue(row[0].startswith("enc:v1:"))
        self.assertNotIn("sk-plain-xyz", row[0])
        self.assertIn("sk-plain-xyz", self.store.value("llm_config"))


if __name__ == "__main__":
    unittest.main()
