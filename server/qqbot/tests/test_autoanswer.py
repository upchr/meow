from __future__ import annotations

import asyncio
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from meowbot.autoanswer import (  # noqa: E402
    AutoAnswerer,
    AutoDecisionStore,
    in_quiet,
    is_question,
)
from meowbot.diagnosis import DiagnosisStore  # noqa: E402
from meowbot.engine import Answer  # noqa: E402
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


class FakeEngine:
    def __init__(
        self, status="llm", text="按文档这样操作", score=20.0, docs=2, followup=None
    ):
        self.status = status
        self.text = text
        self.score = score
        self.docs = docs
        self.followup = followup
        self.calls = []
        self.remembered = []

    def remember_exchange(self, *args, **kwargs):
        self.remembered.append((args, kwargs))

    def answer(self, group, user, question, images=None, **kwargs):
        self.calls.append(
            {"group": group, "user": user, "question": question, "images": images, **kwargs}
        )
        meta = {
            "status": self.status,
            "top": "guide/x.md",
            "top_score": self.score,
            "docs": self.docs,
            "hits": 3,
            "llm_ms": 5,
            "total_ms": 10,
        }
        if self.followup:
            meta["followup"] = dict(self.followup)
        return Answer(self.text, meta)


def msg(mid, text, user="u1", mentions=None, reference=None):
    return {
        "id": mid,
        "group_openid": "g1",
        "content": text,
        "author": {"member_openid": user},
        "attachments": [],
        "mentions": mentions or [],
        "message_reference": reference or {},
    }


class QuestionFilterTest(unittest.TestCase):
    def test_positive(self):
        for text in (
            "怎么导入源包",
            "播不了怎么办",
            "片库怎么添加？",
            "转码失败怎么排查",
            "这是源的问题还是软件的问题？两个不同的源，下一集出现各一次",
            "手机端可以用，电脑端不行",
            "docker 里 py 源用不了",
            "导入源包后没反应",
            # 陈述式报障：没有问号/疑问词，但实际在反馈故障，自动答应识别
            "只有肥猫备用2能读取",
            "经过测试，肥猫主地址在壳上是可以用的 但是奇怪的是你自己的那个也不能读取",
            "不管是你的源站还是肥猫，都不能读取配置地址了",
        ):
            ok, why = is_question(text)
            self.assertTrue(ok, f"{text} -> {why}")

    def test_negative(self):
        cases = {
            "点开看看": "too_short",
            "有没有可能是宽带问题": "no_topic",
            "这个怎么弄": "too_short",
            "你现在点一下读取，然后看看有没有新的错误出现": "instruction",
            "哈哈": "too_short",
            "我也遇到过这个问题，重启一下就好了": "no_question",
        }
        for text, expected in cases.items():
            ok, why = is_question(text)
            self.assertFalse(ok, text)
            self.assertEqual(why, expected, text)

    def test_admin_generic_allowed(self):
        ok, why = is_question("这个怎么弄", allow_generic=True)
        self.assertTrue(ok)

    def test_quiet_hours(self):
        late = time.strptime("2026-12-09 23:30", "%Y-%m-%d %H:%M")
        noon = time.strptime("2026-12-09 12:00", "%Y-%m-%d %H:%M")
        early = time.strptime("2026-12-10 07:30", "%Y-%m-%d %H:%M")
        self.assertTrue(in_quiet("23:00-08:00", late))
        self.assertTrue(in_quiet("23:00-08:00", early))
        self.assertFalse(in_quiet("23:00-08:00", noon))
        self.assertFalse(in_quiet("", late))


class AutoAnswerTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.cfg = Cfg()
        self.settings = SettingsStore(root / "settings.sqlite3", self.cfg)
        self.decisions = AutoDecisionStore(root / "auto.sqlite3")
        self.diagnosis = DiagnosisStore(root / "diagnosis.sqlite3", ttl=600)
        self.addCleanup(self.settings.close)
        self.addCleanup(self.decisions.close)
        self.addCleanup(self.diagnosis.close)
        self.sent = []

    def make(self, engine=None, mode="on", images_store=None):
        self.settings.set("auto_answer", mode, "g1")
        self.settings.set("auto_delay", 0, "g1")
        self.settings.set("auto_admin_delay", 0, "g1")
        auto = AutoAnswerer(
            self.cfg, self.settings, engine or FakeEngine(), self.decisions,
            images_store=images_store, diagnosis=self.diagnosis,
        )

        async def sender(raw, text, question, status):
            self.sent.append({"raw": raw, "text": text, "status": status})
            return "image"

        auto.sender = sender
        return auto

    async def test_shadow_records_without_sending(self):
        auto = self.make(mode="shadow")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        actions = [item["action"] for item in self.decisions.recent(10)]
        self.assertIn("shadow", actions)

    async def test_on_sends_passive(self):
        auto = self.make()
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["raw"]["id"], "m1")
        self.assertTrue(self.sent[0]["text"].strip())
        actions = [item["action"] for item in self.decisions.recent(10)]
        self.assertIn("sent", actions)

    async def test_policy_status_sends_refusal_without_docs(self):
        engine = FakeEngine(
            status="policy", text="猫窝不提供源，也不提供盗版内容。", score=0.0, docs=0,
        )
        auto = self.make(engine=engine)
        auto.consider("g1", msg("m1", "请问哪里有片源"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("不提供源", self.sent[0]["text"])
        actions = [item["action"] for item in self.decisions.recent(10)]
        self.assertIn("sent", actions)
        self.assertNotIn("skipped", actions)

    async def test_auto_answer_ask_user_then_short_followup_answers(self):
        engine = FakeEngine(
            status="agent_ask",
            text="你是在哪个端导入的（TV / PC / iOS / 飞牛 / Docker）？",
            score=21.31,
            docs=3,
            followup={
                "topic": "agent",
                "question": "猫源怎么配置",
                "missing": "platform",
            },
        )
        auto = self.make(engine=engine)
        auto.consider("g1", msg("m1", "猫源怎么配置"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("哪个端", self.sent[0]["text"])
        pending = self.diagnosis.get("g1", "u1")
        self.assertIsNotNone(pending)
        self.assertEqual(pending["missing"], "platform")
        # 追问不算完整回答，不占日限/冷却。
        self.assertEqual(self.decisions.count_sent(group="g1", user="u1"), 0)

        engine.status = "llm"
        engine.text = "TV 端在设置 → 搜索与源填 .js.md5 地址，并装 Node 模块。"
        engine.followup = None
        auto.consider("g1", msg("m2", "TV"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 2)
        call = engine.calls[-1]
        self.assertIn("猫源怎么配置", call["question"])
        self.assertIn("TV", call["question"])
        self.assertIn("搜索与源", self.sent[-1]["text"])
        self.assertIsNone(self.diagnosis.get("g1", "u1"))
        sent_items = [
            x for x in self.decisions.recent(10) if x["action"] == "sent"
        ]
        self.assertIn("ask_user", [x["reason"] for x in sent_items])
        self.assertIn("sent", [x["reason"] for x in sent_items])

    async def test_pending_candidate_survives_restart(self):
        engine = FakeEngine()
        self.settings.set("auto_delay", 0.2, "g1")
        auto = self.make(engine=engine)
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        rows = self.decisions.load_pending(max_age=600)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["mid"], "m1")
        # 模拟进程在延迟窗口内退出：内存任务取消，但落盘候选未消费。
        pending = auto._pending.pop("g1")
        pending.task.cancel()
        await asyncio.sleep(0)

        sent2 = []

        async def sender2(raw, text, question, status):
            sent2.append({"raw": raw, "text": text, "status": status})
            return "image", {}

        auto2 = AutoAnswerer(
            self.cfg, self.settings, engine, self.decisions,
            images_store=None, diagnosis=self.diagnosis,
        )
        auto2.sender = sender2
        self.assertEqual(auto2.resume_pending(), 1)
        await asyncio.sleep(0.35)
        self.assertEqual(len(sent2), 1)
        self.assertEqual(sent2[0]["raw"]["id"], "m1")
        self.assertEqual(self.decisions.load_pending(max_age=600), [])

    async def test_shared_session_key_and_remember_after_send(self):
        engine = FakeEngine()
        auto = self.make(engine=engine)
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        await asyncio.sleep(0.05)
        call = engine.calls[-1]
        self.assertEqual(call["session_key"], "g1:u1")
        self.assertFalse(call["remember"])
        self.assertEqual(len(engine.remembered), 1)

    async def test_human_style_toggle_controls_polish(self):
        engine = FakeEngine(text="作为AI助手，按文档这样操作")
        auto = self.make(engine=engine)
        auto.settings.set("human_style", False, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        await asyncio.sleep(0.05)
        self.assertIn("作为AI助手", self.sent[-1]["text"])

    async def test_group_session_mode_remember_uses_same_group_key(self):
        class GroupEngine(FakeEngine):
            def session_key_for(self, group, user):
                return f"{group}:__group__"

        engine = GroupEngine()
        auto = self.make(engine=engine)
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        await asyncio.sleep(0.05)
        self.assertEqual(engine.calls[-1]["session_key"], "g1:__group__")
        self.assertEqual(engine.remembered[-1][1]["session_key"], "g1:__group__")

    async def test_processing_candidate_keeps_pending_and_blocks_duplicate(self):
        started = threading.Event()
        release = threading.Event()
        calls = []

        class BlockingEngine(FakeEngine):
            def answer(self, group, user, question, images=None, **kwargs):
                calls.append(question)
                started.set()
                release.wait(2)
                return super().answer(group, user, question, images=images, **kwargs)

        auto = self.make(engine=BlockingEngine())
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        for _ in range(100):
            if started.is_set():
                break
            await asyncio.sleep(0.01)
        self.assertTrue(started.is_set())
        # 处理期间候选仍在 pending 和落盘行里，避免重启丢候选以及同群并发新候选。
        self.assertIn("g1", auto._pending)
        rows = self.decisions.load_pending(max_age=600)
        self.assertEqual([r["mid"] for r in rows], ["m1"])
        auto.consider("g1", msg("m2", "PC端导入源包失败怎么办", user="u2"))
        release.set()
        await asyncio.sleep(0.1)
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["raw"]["id"], "m1")
        self.assertNotIn("g1", auto._pending)
        self.assertEqual(self.decisions.load_pending(max_age=600), [])
        deferred = [x for x in self.decisions.recent(20) if x["action"] == "deferred"]
        self.assertEqual(len(deferred), 1)
        self.assertEqual(deferred[0]["reason"], "pending_busy")
        # 重放后仍受同群间隔限制，但不再静默丢弃，会记录 blocked。
        blocked = [x for x in self.decisions.recent(20) if x["action"] == "blocked"]
        self.assertTrue(any(x["question"] == "PC端导入源包失败怎么办" and x["reason"] == "group_gap" for x in blocked))

    async def test_processing_message_deferred_and_replayed_after_first_finishes(self):
        self.settings.set("auto_per_minute", 0, "g1")
        self.settings.set("auto_group_gap", 0, "g1")
        self.settings.set("auto_user_cooldown", 0, "g1")
        started = threading.Event()
        release = threading.Event()
        calls = []

        class BlockingEngine(FakeEngine):
            def answer(self, group, user, question, images=None, **kwargs):
                calls.append(question)
                if len(calls) == 1:
                    started.set()
                    release.wait(2)
                return super().answer(group, user, question, images=images, **kwargs)

        auto = self.make(engine=BlockingEngine())
        auto.consider("g1", msg("m1", "导入源包失败怎么办", user="u1"))
        for _ in range(100):
            if started.is_set():
                break
            await asyncio.sleep(0.01)
        self.assertTrue(started.is_set())
        auto.consider("g1", msg("m2", "片库怎么添加？", user="u2"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(calls), 1)
        try:
            release.set()
            for _ in range(100):
                if len(self.sent) >= 2:
                    break
                await asyncio.sleep(0.01)
        finally:
            release.set()
        self.assertEqual([x["raw"]["id"] for x in self.sent], ["m1", "m2"])
        self.assertEqual(len(calls), 2)
        self.assertNotIn("g1", auto._pending)
        self.assertEqual(auto._deferred, {})

    async def test_deferred_message_expired_is_dropped(self):
        auto = self.make()
        item = (time.time() - 61.0, msg("m1", "导入源包失败怎么办"))
        auto._replay_deferred("g1", item)
        self.assertNotIn("g1", auto._pending)
        self.assertEqual(self.sent, [])
        expired = [x for x in self.decisions.recent(10) if x["reason"] == "deferred_expired"]
        self.assertEqual(len(expired), 1)

    async def test_global_rate_reserves_inflight_across_groups(self):
        self.settings.set("auto_groups", "g1,g2")
        self.settings.set("auto_answer", "on", "g2")
        self.settings.set("auto_delay", 0, "g2")
        started = threading.Event()
        release = threading.Event()
        calls = []

        class BlockingEngine(FakeEngine):
            def answer(self, group, user, question, images=None, **kwargs):
                calls.append(group)
                if group == "g1":
                    started.set()
                    release.wait(2)
                return super().answer(group, user, question, images=images, **kwargs)

        auto = self.make(engine=BlockingEngine())
        auto.consider("g1", msg("m1", "导入源包失败怎么办", user="u1"))
        for _ in range(100):
            if started.is_set():
                break
            await asyncio.sleep(0.01)
        self.assertTrue(started.is_set())
        data2 = msg("m2", "片库怎么添加？", user="u2")
        data2["group_openid"] = "g2"
        try:
            auto.consider("g2", data2)
            await asyncio.sleep(0.05)
            blocked = [
                x for x in self.decisions.recent(20)
                if x["action"] == "blocked" and x["group"] == "g2"
            ]
            self.assertEqual([(x["reason"], x["question"]) for x in blocked], [("global_rate", "片库怎么添加？")])
            self.assertEqual(calls, ["g1"])
        finally:
            release.set()
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["raw"]["id"], "m1")
        self.assertEqual(auto._rate_slots, {})

    async def test_global_rate_slot_released_after_skipped_answer(self):
        self.settings.set("auto_group_gap", 0, "g1")
        self.settings.set("auto_user_cooldown", 0, "g1")
        engine = FakeEngine(status="no_hit")
        auto = self.make(engine=engine)
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        self.assertEqual(auto._rate_slots, {})
        engine.status = "llm"
        auto.consider("g1", msg("m2", "片库怎么添加？", user="u2"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["raw"]["id"], "m2")
        self.assertEqual(auto._rate_slots, {})

    async def test_observe_can_cancel_processing_candidate_before_send(self):
        started = threading.Event()
        release = threading.Event()

        class BlockingEngine(FakeEngine):
            def answer(self, group, user, question, images=None, **kwargs):
                started.set()
                release.wait(2)
                return super().answer(group, user, question, images=images, **kwargs)

        auto = self.make(engine=BlockingEngine())
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        for _ in range(100):
            if started.is_set():
                break
            await asyncio.sleep(0.01)
        self.assertTrue(started.is_set())
        auto.observe("g1", msg("m2", "这个我来处理吧", user="admin1"))
        release.set()
        await asyncio.sleep(0.1)
        self.assertEqual(self.sent, [])
        self.assertNotIn("g1", auto._pending)
        self.assertEqual(self.decisions.load_pending(max_age=600), [])
        reasons = [x["reason"] for x in self.decisions.recent(10) if x["action"] == "cancelled"]
        self.assertIn("admin_replied", reasons)

    async def test_observe_does_not_cancel_while_sending(self):
        started = asyncio.Event()
        release = asyncio.Event()

        auto = self.make()

        async def sender(raw, text, question, status):
            self.sent.append({"raw": raw, "text": text, "status": status})
            started.set()
            await release.wait()
            return "image"

        auto.sender = sender
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        await asyncio.wait_for(started.wait(), timeout=1)
        auto.observe("g1", msg("m2", "这个我来处理吧", user="admin1"))
        release.set()
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertNotIn("g1", auto._pending)
        reasons = [x["reason"] for x in self.decisions.recent(10) if x["action"] == "cancelled"]
        self.assertNotIn("admin_replied", reasons)

    async def test_merge_admin_mention_upgrades_pending_delay_and_flag(self):
        engine = FakeEngine()
        auto = self.make(engine=engine)
        auto.settings.set("auto_delay", 5, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        auto.consider(
            "g1",
            msg(
                "m2",
                "<@admin1> PC端",
                mentions=[{"member_openid": "admin1", "is_you": False}],
            ),
        )
        await asyncio.sleep(0.1)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("导入源包失败怎么办", engine.calls[-1]["question"])
        self.assertIn("PC端", engine.calls[-1]["question"])
        self.assertEqual(self.sent[0]["status"], "auto")
        # 升级后延迟改为 auto_admin_delay=0，不应等原来的 5s。
        merged = [x for x in self.decisions.recent(10) if x["reason"] == "merged"]
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["admin"], 1)

    async def test_followup_preserved_when_next_answer_skipped(self):
        engine = FakeEngine(
            status="agent_ask",
            text="你是在哪个端导入的（TV / PC / iOS）？",
            followup={"topic": "agent", "question": "猫源怎么配置", "missing": "platform"},
        )
        auto = self.make(engine=engine)
        auto.consider("g1", msg("m1", "猫源怎么配置"))
        await asyncio.sleep(0.05)
        self.assertIsNotNone(self.diagnosis.get("g1", "u1"))
        engine.status = "no_hit"
        engine.followup = None
        auto.consider("g1", msg("m2", "TV"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        kept = self.diagnosis.get("g1", "u1")
        self.assertIsNotNone(kept)
        self.assertEqual(kept["question"], "猫源怎么配置")

    async def test_queued_send_treated_as_delivered_for_state(self):
        engine = FakeEngine(
            status="agent_ask",
            text="你是在哪个端导入的？",
            followup={"topic": "agent", "question": "猫源怎么配置", "missing": "platform"},
        )
        auto = self.make(engine=engine)
        auto.consider("g1", msg("m1", "猫源怎么配置"))
        await asyncio.sleep(0.05)

        async def queued_sender(raw, text, question, status):
            return "failed", {"outbox_queued": True}

        auto.sender = queued_sender
        engine.status = "llm"
        engine.text = "按文档这样配置。"
        engine.followup = None
        auto.consider("g1", msg("m2", "TV"))
        await asyncio.sleep(0.05)
        self.assertIsNone(self.diagnosis.get("g1", "u1"))
        self.assertIn("g1:u1", engine.remembered[-1][1].get("session_key", "g1:u1"))

    async def test_image_only_is_buffered(self):
        auto = self.make()
        image = msg("m1", "")
        image["attachments"] = [{"content_type": "image/png", "url": "https://x/a.png"}]
        auto.consider("g1", image)
        await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        items = self.decisions.recent(10)
        self.assertTrue(any(item["reason"] == "image_cached" for item in items))

    async def test_image_before_text_is_sent_to_model(self):
        engine = FakeEngine()

        class FakeImages:
            def context_images(self, group, current_author=""):
                return ([{"author": "u1", "ts": time.time(), "attachment": {
                    "content_type": "image/png", "url": "https://x/a.png",
                    "local_path": "", "filename": "a.png", "size": 1,
                }}], False)

        auto = self.make(engine=engine, images_store=FakeImages())
        auto.consider("g1", msg("m2", "这图里的报错怎么修"))
        with mock.patch(
            "meowbot.autoanswer.media.fetch_image_data_urls",
            return_value=["data:image/png;base64,AAA"],
        ):
            await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(engine.calls[-1]["images"], ["data:image/png;base64,AAA"])

    async def test_other_user_cached_image_relevant_is_attached(self):
        engine = FakeEngine()

        class FakeImages:
            def context_images(self, group, current_author=""):
                return ([{"author": "u2", "ts": time.time(), "attachment": {
                    "content_type": "image/png", "url": "https://x/a.png",
                    "local_path": "", "filename": "a.png", "size": 1,
                }}], False)

        auto = self.make(engine=engine, images_store=FakeImages())
        auto.consider("g1", msg("m2", "这个报错怎么修", user="u1"))
        with mock.patch(
            "meowbot.images.context_image_relevant",
            return_value=(True, {"relevant": True, "confidence": 0.92, "reason": "报错对应", "model": "vision"}),
        ) as judge, mock.patch(
            "meowbot.autoanswer.media.fetch_image_data_urls",
            return_value=["data:image/png;base64,AAA"],
        ):
            await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(engine.calls[-1]["images"], ["data:image/png;base64,AAA"])
        judge.assert_called_once()

    async def test_other_user_cached_image_irrelevant_is_ignored(self):
        engine = FakeEngine()

        class FakeImages:
            def context_images(self, group, current_author=""):
                return ([{"author": "u2", "ts": time.time(), "attachment": {
                    "content_type": "image/png", "url": "https://x/a.png",
                    "local_path": "", "filename": "a.png", "size": 1,
                }}], False)

        auto = self.make(engine=engine, images_store=FakeImages())
        auto.consider("g1", msg("m2", "片库怎么添加？", user="u1"))
        with mock.patch(
            "meowbot.images.context_image_relevant",
            return_value=(False, {"relevant": False, "confidence": 0.95, "reason": "无关截图", "model": "vision"}),
        ) as judge, mock.patch(
            "meowbot.autoanswer.media.fetch_image_data_urls",
            return_value=["data:image/png;base64,SHOULD_NOT"],
        ) as fetch:
            await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertFalse(engine.calls[-1]["images"])
        judge.assert_called_once()
        fetch.assert_not_called()

    async def test_welcome_bot_cached_image_is_ignored_without_judge(self):
        engine = FakeEngine()

        class FakeImages:
            def context_images(self, group, current_author=""):
                return ([{"author": "welcomebot", "ts": time.time(), "attachment": {
                    "content_type": "image/png", "url": "https://x/welcome.png",
                    "local_path": "", "filename": "welcome.png", "size": 1,
                }}], False)

        auto = self.make(engine=engine, images_store=FakeImages())
        auto.consider("g1", msg("m2", "片库怎么添加？", user="u1"))
        with mock.patch("meowbot.images.context_image_relevant") as judge:
            await asyncio.sleep(0.05)
        judge.assert_not_called()
        self.assertEqual(len(self.sent), 1)
        self.assertFalse(engine.calls[-1]["images"])

    async def test_pending_candidate_persists_context_attachments(self):
        class FakeImages:
            def context_images(self, group, current_author=""):
                return ([{"author": "u2", "ts": time.time(), "attachment": {
                    "content_type": "image/png", "url": "https://x/a.png",
                    "local_path": "", "filename": "a.png", "size": 1,
                }}], False)

        auto = self.make(images_store=FakeImages())
        auto.settings.set("auto_delay", 5, "g1")
        auto.consider("g1", msg("m1", "这个报错怎么修", user="u1"))
        rows = self.decisions.load_pending(max_age=600)
        self.assertEqual(len(rows), 1)
        self.assertEqual(len(rows[0]["context_attachments"]), 1)
        self.assertEqual(rows[0]["context_attachments"][0]["filename"], "a.png")
        auto._cancel("g1", "test_cleanup")

    async def test_image_after_text_attaches_to_pending(self):
        engine = FakeEngine()
        auto = self.make(engine=engine)
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "这图里的报错怎么修"))
        image = msg("m2", "")
        image["attachments"] = [{"content_type": "image/png", "url": "https://x/a.png"}]
        auto.consider("g1", image)
        with mock.patch(
            "meowbot.autoanswer.media.fetch_image_data_urls",
            return_value=["data:image/png;base64,BBB"],
        ):
            await asyncio.sleep(0.3)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(engine.calls[-1]["images"], ["data:image/png;base64,BBB"])

    async def test_image_then_pure_admin_mention_takes_over(self):
        class FakeImages:
            def context_images(self, group, current_author=""):
                return ([{"author": "u1", "ts": time.time(), "attachment": {
                    "content_type": "image/png", "url": "https://x/a.png",
                    "local_path": "", "filename": "a.png", "size": 1,
                }}], False)

        engine = FakeEngine()
        auto = self.make(engine=engine, images_store=FakeImages())
        image = msg("m1", "")
        image["attachments"] = [{"content_type": "image/png", "url": "https://x/a.png"}]
        auto.consider("g1", image)
        auto.consider(
            "g1",
            msg(
                "m2",
                "<@admin1>",
                mentions=[{"member_openid": "admin1", "is_you": False}],
            ),
        )
        with mock.patch(
            "meowbot.autoanswer.media.fetch_image_data_urls",
            return_value=["data:image/png;base64,AAA"],
        ):
            await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(engine.calls[-1]["images"], ["data:image/png;base64,AAA"])
        sent = [x for x in self.decisions.recent(10) if x["action"] == "sent"]
        self.assertEqual(sent[0]["admin"], 1)
        self.assertIn("截图", sent[0]["question"])

    async def test_pure_admin_mention_same_message_with_image_takes_over(self):
        engine = FakeEngine()
        auto = self.make(engine=engine)
        image = msg(
            "m1",
            "<@admin1>",
            mentions=[{"member_openid": "admin1", "is_you": False}],
        )
        image["attachments"] = [{"content_type": "image/png", "url": "https://x/a.png"}]
        auto.consider("g1", image)
        with mock.patch(
            "meowbot.autoanswer.media.fetch_image_data_urls",
            return_value=["data:image/png;base64,CCC"],
        ):
            await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(engine.calls[-1]["images"], ["data:image/png;base64,CCC"])
        sent = [x for x in self.decisions.recent(10) if x["action"] == "sent"]
        self.assertEqual(sent[0]["admin"], 1)

    async def test_pure_admin_mention_without_context_is_filtered(self):
        auto = self.make()
        auto.consider(
            "g1",
            msg(
                "m1",
                "<@admin1>",
                mentions=[{"member_openid": "admin1", "is_you": False}],
            ),
        )
        await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        filtered = [x for x in self.decisions.recent(10) if x["action"] == "filtered"]
        self.assertTrue(any(x["reason"] == "admin_no_context" for x in filtered))

    async def test_pure_admin_mention_promotes_pending_candidate(self):
        engine = FakeEngine()
        auto = self.make(engine=engine)
        auto.settings.set("auto_delay", 5, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        auto.consider(
            "g1",
            msg(
                "m2",
                "<@admin1>",
                mentions=[{"member_openid": "admin1", "is_you": False}],
            ),
        )
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("导入源包失败怎么办", engine.calls[-1]["question"])
        promoted = [
            x for x in self.decisions.recent(10) if x["reason"] == "admin_promoted"
        ]
        self.assertEqual(len(promoted), 1)
        self.assertEqual(promoted[0]["admin"], 1)

    async def test_unrelated_long_message_does_not_cancel(self):
        auto = self.make()
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        auto.observe("g1", msg("m2", "我也遇到过这个问题，重启一下就好了", user="u2"))
        await asyncio.sleep(0.3)
        self.assertEqual(len(self.sent), 1)
        actions = [item["action"] for item in self.decisions.recent(10)]
        self.assertNotIn("cancelled", actions)

    async def test_mention_reply_cancels(self):
        auto = self.make()
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        auto.observe(
            "g1",
            msg(
                "m2",
                "可以，先看最新版",
                user="u2",
                mentions=[{"member_openid": "u1", "is_you": False}],
            ),
        )
        await asyncio.sleep(0.3)
        self.assertEqual(self.sent, [])
        cancelled = [item for item in self.decisions.recent(10) if item["action"] == "cancelled"]
        self.assertEqual(cancelled[0]["reason"], "someone_replied")

    async def test_mention_greeting_does_not_cancel(self):
        auto = self.make()
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        auto.observe(
            "g1",
            msg(
                "m2",
                "<@u1> 大哥",
                user="u2",
                mentions=[{"member_openid": "u1", "is_you": False}],
            ),
        )
        await asyncio.sleep(0.3)
        self.assertEqual(len(self.sent), 1)
        actions = [item["action"] for item in self.decisions.recent(10)]
        self.assertNotIn("cancelled", actions)

    async def test_quote_reference_cancels(self):
        auto = self.make()
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        auto.observe(
            "g1",
            msg("m2", "可以，先看最新版", user="u2", reference={"message_id": "m1"}),
        )
        await asyncio.sleep(0.3)
        self.assertEqual(self.sent, [])
        cancelled = [item for item in self.decisions.recent(10) if item["action"] == "cancelled"]
        self.assertEqual(cancelled[0]["reason"], "someone_replied")

    async def test_face_emoji_reply_does_not_cancel(self):
        auto = self.make()
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        face = '<faceType=1,faceId="76",ext="eyJ0ZXh0Ijoi6LWeIn0=">'
        auto.observe(
            "g1",
            msg(
                "m2",
                face,
                user="u2",
                mentions=[{"member_openid": "u1", "is_you": False}],
                reference={"message_id": "m1"},
            ),
        )
        await asyncio.sleep(0.3)
        self.assertEqual(len(self.sent), 1)
        actions = [item["action"] for item in self.decisions.recent(10)]
        self.assertNotIn("cancelled", actions)

    async def test_admin_face_emoji_does_not_cancel(self):
        auto = self.make()
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "转码失败怎么办"))
        auto.observe("g1", msg("m2", '<faceType=1,faceId="76">', user="admin1"))
        await asyncio.sleep(0.3)
        self.assertEqual(len(self.sent), 1)

    async def test_admin_text_cancels(self):
        auto = self.make()
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        auto.observe("g1", msg("m2", "这个我知道，我来看看", user="admin1"))
        await asyncio.sleep(0.3)
        self.assertEqual(self.sent, [])
        cancelled = [item for item in self.decisions.recent(10) if item["action"] == "cancelled"]
        self.assertEqual(cancelled[0]["reason"], "admin_replied")

    async def test_admin_reply_to_other_does_not_cancel(self):
        auto = self.make()
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        auto.observe(
            "g1",
            msg(
                "m2",
                "<@u2> 这个我看看",
                user="admin1",
                mentions=[{"member_openid": "u2", "is_you": False}],
            ),
        )
        auto.observe(
            "g1",
            msg(
                "m3",
                "这个我看看",
                user="admin1",
                reference={"message_id": "m_other"},
            ),
        )
        await asyncio.sleep(0.3)
        self.assertEqual(len(self.sent), 1)
        actions = [item["action"] for item in self.decisions.recent(10)]
        self.assertNotIn("cancelled", actions)

    async def test_asker_solved_cancels(self):
        auto = self.make()
        auto.settings.set("auto_delay", 0.2, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        auto.observe("g1", msg("m2", "好了", user="u1"))
        await asyncio.sleep(0.3)
        self.assertEqual(self.sent, [])
        cancelled = [item for item in self.decisions.recent(10) if item["action"] == "cancelled"]
        self.assertEqual(cancelled[0]["reason"], "solved")

    async def test_admin_mentioned_takeover(self):
        auto = self.make()
        auto.consider(
            "g1",
            msg(
                "m1",
                "@群主 这个怎么弄",
                mentions=[{"member_openid": "admin1", "is_you": False}],
            ),
        )
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        item = [x for x in self.decisions.recent(10) if x["action"] == "sent"][0]
        self.assertEqual(item["admin"], 1)

    async def test_admin_mention_skipped_when_takeover_off(self):
        auto = self.make()
        auto.settings.set("auto_admin_takeover", False, "g1")
        auto.consider(
            "g1",
            msg(
                "m1",
                "@群主 这个怎么弄",
                mentions=[{"member_openid": "admin1", "is_you": False}],
            ),
        )
        await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])

    async def test_admin_message_skipped_by_default(self):
        auto = self.make()
        auto.consider("g1", msg("m1", "导入源包失败怎么办", user="admin1"))
        await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        # 测试/特殊群可关掉“跳过管理员”
        auto.settings.set("auto_skip_admins", False, "g1")
        auto.consider("g1", msg("m2", "转码失败怎么办", user="admin1"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)

    async def test_welcome_replies_to_qbot(self):
        auto = self.make(mode="off")
        auto.settings.set("welcome_reply", "on", "g1")
        auto.settings.set("welcome_gap", 0, "g1")
        data = msg("w1", "<@new1> 欢迎同学入群", user="welcomebot")
        self.assertTrue(await auto.welcome("g1", data))
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["status"], "welcome")
        self.assertIn("新人", self.sent[0]["text"])
        # 同一条欢迎消息只回一次
        self.assertTrue(await auto.welcome("g1", data))
        self.assertEqual(len(self.sent), 1)

    async def test_welcome_ignores_human(self):
        auto = self.make(mode="off")
        auto.settings.set("welcome_reply", "on", "g1")
        self.assertFalse(await auto.welcome("g1", msg("w1", "<@new1> 欢迎", user="u1")))
        self.assertEqual(self.sent, [])

    async def test_welcome_shadow(self):
        auto = self.make(mode="off")
        auto.settings.set("welcome_reply", "shadow", "g1")
        self.assertTrue(
            await auto.welcome("g1", msg("w1", "<@new1> 欢迎同学入群", user="welcomebot"))
        )
        self.assertEqual(self.sent, [])
        actions = [item["action"] for item in self.decisions.recent(10)]
        self.assertIn("welcome_shadow", actions)

    async def test_welcome_without_mention(self):
        # 新模板只有「欢迎同学入群🎉」，不再带 <@新人>
        auto = self.make(mode="off")
        auto.settings.set("welcome_reply", "on", "g1")
        auto.settings.set("welcome_gap", 0, "g1")
        self.assertTrue(
            await auto.welcome("g1", msg("w1", "欢迎同学入群🎉", user="welcomebot"))
        )
        self.assertEqual(len(self.sent), 1)

    async def test_welcome_text_matches_config(self):
        auto = self.make(mode="off")
        auto.settings.set("welcome_reply", "on", "g1")
        auto.settings.set("welcome_gap", 0, "g1")
        auto.settings.set("welcome_text", "欢迎加入测试群 🎉", "g1")
        self.assertTrue(
            await auto.welcome("g1", msg("w1", "欢迎同学入群🎉", user="welcomebot"))
        )
        self.assertEqual(self.sent[0]["text"], "欢迎加入测试群 🎉")
        self.assertEqual(self.sent[0]["status"], "welcome")

    async def test_low_confidence_skipped(self):
        auto = self.make(FakeEngine(score=3.0, docs=1))
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        item = [x for x in self.decisions.recent(10) if x["action"] == "skipped"][0]
        self.assertEqual(item["reason"], "low_confidence")

    async def test_fallback_docs_answer_not_hedged(self):
        # 模型超时后的确定性降级答带了文档证据，不应被 hedge 词静默吞掉。
        engine = FakeEngine(
            status="fallback",
            text=(
                "（模型暂时不可用，我先按刚才查到的资料给你：）\n"
                "【安装与启动】先确认后端健康检查：curl http://127.0.0.1:9979/api/health"
            ),
            score=42.2,
            docs=7,
        )
        auto = self.make(engine=engine)
        auto.consider("g1", msg("m1", "Mac 安装后端插件启动失败怎么办"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("我先按刚才查到的资料给你", self.sent[0]["text"])

    async def test_fallback_retry_only_still_hedged(self):
        engine = FakeEngine(
            status="fallback",
            text="（模型暂时不可用，稍后再试）\n可以先看常见问题：https://meow.example/faq",
            score=42.2,
            docs=7,
        )
        auto = self.make(engine=engine)
        auto.consider("g1", msg("m1", "Mac 安装后端插件启动失败怎么办"))
        await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        item = [x for x in self.decisions.recent(10) if x["action"] == "skipped"][0]
        self.assertEqual(item["reason"], "hedged")

    async def test_daily_group_cap(self):
        auto = self.make()
        auto.settings.set("auto_daily_group", 1, "g1")
        auto.settings.set("auto_group_gap", 0, "g1")
        auto.settings.set("auto_user_cooldown", 0, "g1")
        auto.consider("g1", msg("m1", "导入源包失败怎么办"))
        await asyncio.sleep(0.05)
        auto.consider("g1", msg("m2", "转码失败怎么办"))
        await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        blocked = [x for x in self.decisions.recent(10) if x["action"] == "blocked"]
        self.assertEqual(blocked[0]["reason"], "daily_group")

    async def test_semantic_gate_accepts_statement_question(self):
        auto = self.make()
        result = {"answer": True, "confidence": 0.9, "reason": "源读取故障", "model": "m"}
        with mock.patch("meowbot.autoanswer.llm.classify_auto_question", return_value=result):
            auto.consider("g1", msg("m1", "只有肥猫备用2能读取"))
            await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)

    async def test_semantic_gate_filters_chat_without_keyword_rules(self):
        auto = self.make()
        result = {"answer": False, "confidence": 0.95, "reason": "闲聊", "model": "m"}
        with mock.patch("meowbot.autoanswer.llm.classify_auto_question", return_value=result):
            auto.consider("g1", msg("m1", "今天天气还不错"))
            await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        filtered = [x for x in self.decisions.recent(10) if x["action"] == "filtered"]
        self.assertTrue(any(x["reason"] == "semantic_non_question" for x in filtered))

    async def test_semantic_gate_filters_personal_chitchat(self):
        auto = self.make()
        result = {"answer": True, "confidence": 0.8, "reason": "问电视软件", "model": "m"}
        with mock.patch("meowbot.autoanswer.llm.classify_auto_question", return_value=result):
            auto.consider("g1", msg("m1", "你电视下载APP吗？"))
            await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        filtered = [x for x in self.decisions.recent(10) if x["action"] == "filtered"]
        self.assertTrue(any(x["reason"] == "semantic_personal_chitchat" for x in filtered))

    async def test_semantic_gate_keeps_personal_question_about_product(self):
        auto = self.make()
        result = {"answer": True, "confidence": 0.8, "reason": "问源", "model": "m"}
        with mock.patch("meowbot.autoanswer.llm.classify_auto_question", return_value=result):
            auto.consider("g1", msg("m1", "你用的什么源啊？"))
            await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)

    async def test_semantic_gate_passes_context_to_model(self):
        auto = self.make()
        calls = []

        def provider(group, user, **kwargs):
            return {"text": "群友：源站不能读取"}

        auto.context_provider = provider
        with mock.patch(
            "meowbot.autoanswer.llm.classify_auto_question",
            return_value={"answer": True, "confidence": 0.9, "reason": "报障", "model": "m"},
        ) as mocked:
            auto.consider("g1", msg("m1", "只有肥猫备用2能读取"))
            await asyncio.sleep(0.05)
        kwargs = mocked.call_args.kwargs
        self.assertIn("源站不能读取", kwargs.get("context") or "")

    async def test_semantic_gate_uncertain_followup_clarifies_with_bot_context(self):
        auto = self.make()
        auto.context_provider = lambda group, user, **kwargs: {
            "text": "- 10:06 MeowBot：猫窝 v1.6.1 已发布"
        }
        result = {"answer": False, "confidence": 0.4, "reason": "对象不明", "model": "m"}
        with mock.patch("meowbot.autoanswer.llm.classify_auto_question", return_value=result):
            auto.consider("g1", msg("m1", "怎么用呀"))
            await asyncio.sleep(0.05)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("刚才", self.sent[0]["text"])
        sent = [x for x in self.decisions.recent(10) if x["action"] == "sent"]
        self.assertEqual(sent[0]["reason"], "clarify")

    async def test_semantic_gate_uncertain_without_bot_context_still_filters(self):
        auto = self.make()
        auto.context_provider = lambda group, user, **kwargs: {
            "text": "- 10:05 群友A：今天吃什么"
        }
        result = {"answer": False, "confidence": 0.4, "reason": "对象不明", "model": "m"}
        with mock.patch("meowbot.autoanswer.llm.classify_auto_question", return_value=result):
            auto.consider("g1", msg("m1", "怎么用呀"))
            await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        filtered = [x for x in self.decisions.recent(10) if x["action"] == "filtered"]
        self.assertTrue(any(x["reason"] == "semantic_non_question" for x in filtered))

    async def test_semantic_gate_confident_non_question_with_bot_context_filters(self):
        auto = self.make()
        auto.context_provider = lambda group, user, **kwargs: {
            "text": "- 10:06 MeowBot：猫窝 v1.6.1 已发布"
        }
        result = {"answer": False, "confidence": 0.95, "reason": "无关闲聊", "model": "m"}
        with mock.patch("meowbot.autoanswer.llm.classify_auto_question", return_value=result):
            auto.consider("g1", msg("m1", "怎么用呀"))
            await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])

    async def test_semantic_gate_uncertain_followup_shadow_only_records(self):
        auto = self.make(mode="shadow")
        auto.context_provider = lambda group, user, **kwargs: {
            "text": "- 10:06 MeowBot：猫窝 v1.6.1 已发布"
        }
        result = {"answer": False, "confidence": 0.4, "reason": "对象不明", "model": "m"}
        with mock.patch("meowbot.autoanswer.llm.classify_auto_question", return_value=result):
            auto.consider("g1", msg("m1", "怎么用呀"))
            await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        shadow = [x for x in self.decisions.recent(10) if x["action"] == "shadow"]
        self.assertTrue(any(x["reason"] == "would_clarify" for x in shadow))

    async def test_plain_chat_not_considered(self):
        auto = self.make()
        auto.consider("g1", msg("m1", "点开看看"))
        await asyncio.sleep(0.05)
        self.assertEqual(self.sent, [])
        self.assertEqual(auto.stats()["candidates"], 0)

    def test_command_requires_privilege(self):
        auto = self.make()
        denied = auto.command("g1", "u9", "自动答 开")
        self.assertIn("只有管理员", denied)
        self.assertEqual(self.settings.value("auto_answer", "g1"), "on")  # 未被 u9 改
        reply = auto.command("g1", "admin1", "自动答 关")
        self.assertIn("已关闭", reply)
        self.assertEqual(self.settings.value("auto_answer", "g1"), "off")
        reply = auto.command("g1", "admin1", "自动答 延迟 30")
        self.assertEqual(self.settings.value("auto_delay", "g1"), 30)
        self.assertIn("延迟：30s", reply)

    def test_command_reset(self):
        auto = self.make()
        self.settings.set("auto_daily_group", 3, "g1")
        reply = auto.command("g1", "admin1", "自动答 重置")
        self.assertIn("已清除", reply)
        self.assertEqual(self.settings.value("auto_daily_group", "g1"), 10)


if __name__ == "__main__":
    unittest.main()
