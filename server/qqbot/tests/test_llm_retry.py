from __future__ import annotations

import io
import json
import sys
import time
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from meowbot import llm  # noqa: E402


class _Resp:
    def __init__(self, data):
        self._data = data

    def read(self):
        return json.dumps(self._data).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _SseResp:
    headers = {"Content-Type": "text/event-stream; charset=utf-8"}

    def __init__(self, events):
        lines = []
        for event in events:
            if event == "[DONE]":
                lines.append(b"data: [DONE]\n")
            else:
                lines.append(
                    ("data: " + json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8")
                )
        self._lines = lines

    def __iter__(self):
        return iter(self._lines)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _http_error(url: str, code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(url, code, "boom", {}, io.BytesIO(b"err"))


class LlmRetryTest(unittest.TestCase):
    def setUp(self):
        self.config = SimpleNamespace(
            llm_api_key="k",
            llm_base_url="http://127.0.0.1:1/v1",
            llm_model="m",
            llm_timeout=1,
            llm_max_tokens=32,
        )
        self.messages = [{"role": "user", "content": "hi"}]

    def test_retry_5xx_then_success(self):
        ok = {"choices": [{"message": {"content": "ok", "tool_calls": []}}]}
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(req)
            if len(calls) <= 2:
                raise _http_error(req.full_url, 500)
            return _Resp(ok)

        with patch("meowbot.llm.urllib.request.urlopen", side_effect=fake_urlopen), patch(
            "meowbot.llm.time.sleep"
        ) as sleep:
            msg = llm.chat(self.config, self.messages)

        self.assertEqual(msg["content"], "ok")
        self.assertEqual(len(calls), 3)
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [1.0, 3.0])

    def test_accept_reasoning_returns_reasoning_only(self):
        ok = {"choices": [{"message": {
            "content": "",
            "reasoning_content": '先分析一下。\n{"ok": true, "issues": [], "reason": "回答可靠"}',
        }}]}
        with patch("meowbot.llm.urllib.request.urlopen", return_value=_Resp(ok)), patch(
            "meowbot.llm.time.sleep"
        ) as sleep:
            msg = llm.chat(self.config, self.messages, retry=False, accept_reasoning=True)
        self.assertIn("回答可靠", msg["reasoning_content"])
        self.assertFalse(sleep.called)

    def test_short_json_tasks_parse_reasoning_content(self):
        with patch(
            "meowbot.llm.chat",
            return_value={
                "content": "",
                "reasoning_content": '{"answer": true, "confidence": 0.8, "reason": "求助"}',
            },
        ):
            gate = llm.classify_auto_question(self.config, "源播放失败怎么办")
        self.assertTrue(gate["answer"])
        self.assertEqual(gate["reason"], "求助")

        with patch(
            "meowbot.llm.chat",
            return_value={
                "content": "",
                "reasoning_content": '{"topic": "源配置", "memory_candidates": []}',
            },
        ):
            merged = llm.consolidate_session(self.config, "用户：源配置读不出来")
        self.assertEqual(merged["topic"], "源配置")

        with patch(
            "meowbot.llm.chat",
            return_value={
                "content": "",
                "reasoning_content": '{"title": "源配置讨论", "summary": "排查源读取"}',
            },
        ):
            topic = llm.summarize_topic(self.config, "g1", [{"text": "排查源读取"}])
        self.assertEqual(topic["title"], "源配置讨论")

    def test_parse_json_prefers_required_key(self):
        msg = {
            "content": '示例 {"foo": 1}\n结果：{"answer": false, "confidence": 0.9, "reason": "闲聊"}'
        }
        data = llm._parse_json_object(msg, ("answer",))
        self.assertFalse(data["answer"])
        self.assertEqual(data["reason"], "闲聊")

    def test_judge_parses_json_from_reasoning_content(self):
        msg = {
            "content": "",
            "reasoning_content": '分析：资料一致。\n```json\n{"ok": true, "issues": [], "reason": "步骤一致"}\n```',
        }
        with patch("meowbot.llm.chat", return_value=msg):
            result = llm.judge_answer(self.config, "问题", "回答", "资料")
        self.assertEqual(result, {"ok": True, "issues": [], "reason": "步骤一致"})

    def test_total_timeout_passes_deadline_to_post(self):
        seen = []

        def fake_post(url, payload, headers, timeout, retries=(), deadline=None):
            seen.append({"timeout": timeout, "deadline": deadline, "retries": retries})
            raise TimeoutError("deadline")

        with patch("meowbot.llm._post_chat", side_effect=fake_post), patch(
            "meowbot.llm.time.sleep"
        ):
            msg = llm.chat(self.config, self.messages, total_timeout=3.0, retry=False)
        self.assertIsNone(msg)
        self.assertEqual(len(seen), 1)
        self.assertIsNotNone(seen[0]["deadline"])

    def test_total_timeout_stops_retries_before_deadline(self):
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(timeout)
            raise TimeoutError("slow")

        deadline = time.monotonic() + 0.01
        with patch("meowbot.llm.urllib.request.urlopen", side_effect=fake_urlopen), patch(
            "meowbot.llm.time.sleep"
        ):
            with self.assertRaises(TimeoutError):
                llm._post_chat(
                    "http://x/v1/chat/completions", {}, {}, timeout=1,
                    retries=(1.0, 3.0), deadline=deadline,
                )
        self.assertEqual(len(calls), 1)

    def test_401_not_retried(self):
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(req)
            raise _http_error(req.full_url, 401)

        with patch("meowbot.llm.urllib.request.urlopen", side_effect=fake_urlopen), patch(
            "meowbot.llm.time.sleep"
        ) as sleep:
            msg = llm.chat(self.config, self.messages)

        self.assertIsNone(msg)
        self.assertEqual(len(calls), 1)
        self.assertFalse(sleep.called)

    def test_reasoning_only_backoff_then_success(self):
        empty = {"choices": [{"message": {"content": "", "reasoning_content": "thinking..."}}]}
        ok = {"choices": [{"message": {"content": "ok", "tool_calls": []}}]}
        payloads = []

        def fake_urlopen(req, timeout=None):
            payloads.append(json.loads(req.data))
            return _Resp(empty if len(payloads) == 1 else ok)

        with patch("meowbot.llm.urllib.request.urlopen", side_effect=fake_urlopen), patch(
            "meowbot.llm.time.sleep"
        ) as sleep:
            msg = llm.chat(self.config, self.messages)

        self.assertEqual(msg["content"], "ok")
        self.assertEqual(len(payloads), 2)
        self.assertEqual(payloads[0]["max_tokens"], 32)
        self.assertEqual(payloads[1]["max_tokens"], 64)
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [llm.REASONING_BACKOFF])

    def test_streaming_request_accumulates_content_reasoning_and_tool_calls(self):
        events = [
            {"choices": [{"index": 0, "delta": {
                "role": "assistant", "content": "", "reasoning_content": "想"
            }}]},
            {"choices": [{"index": 0, "delta": {"reasoning_content": "一下"}}]},
            {"choices": [{"index": 0, "delta": {"content": "好"}}]},
            {"choices": [{"index": 0, "delta": {"content": "的"}}]},
            {"choices": [{"index": 0, "delta": {"tool_calls": [{
                "index": 0, "id": "call_1", "type": "function",
                "function": {"name": "search_docs", "arguments": '{"query":'},
            }]}}]},
            {"choices": [{"index": 0, "delta": {"tool_calls": [{
                "index": 0, "function": {"arguments": '"转码"}'},
            }]}}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
            {"choices": [], "usage": {"prompt_tokens": 10}},
            "[DONE]",
        ]
        seen = []

        def fake_urlopen(req, timeout=None):
            seen.append(json.loads(req.data))
            return _SseResp(events)

        with patch("meowbot.llm.urllib.request.urlopen", side_effect=fake_urlopen):
            msg = llm.chat(self.config, self.messages)

        self.assertTrue(seen[0]["stream"])
        self.assertEqual(msg["content"], "好的")
        self.assertEqual(msg["reasoning_content"], "想一下")
        self.assertEqual(msg["tool_calls"][0]["id"], "call_1")
        self.assertEqual(msg["tool_calls"][0]["function"]["name"], "search_docs")
        self.assertEqual(msg["tool_calls"][0]["function"]["arguments"], '{"query":"转码"}')

    def test_reasoning_only_twice_degrades_to_next_candidate(self):
        empty = {"choices": [{"message": {"content": "", "reasoning_content": "thinking..."}}]}
        chain = [
            {"provider": "p1", "base_url": "http://p1/v1", "api_key": "k", "model": "m1",
             "max_tokens": 16, "timeout": 5},
            {"provider": "p2", "base_url": "http://p2/v1", "api_key": "k", "model": "m2",
             "max_tokens": 16, "timeout": 5},
        ]
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(json.loads(req.data)["model"])
            return _Resp(empty)

        with patch("meowbot.llm.deployments", return_value=chain), patch(
            "meowbot.llm.urllib.request.urlopen", side_effect=fake_urlopen
        ), patch("meowbot.llm.time.sleep") as sleep:
            msg = llm.chat(self.config, self.messages)

        self.assertIsNone(msg)
        self.assertEqual(calls, ["m1", "m1", "m2", "m2"])
        # 每个候选只在第一次空回复后退避一次
        self.assertEqual([c.args[0] for c in sleep.call_args_list],
                         [llm.REASONING_BACKOFF, llm.REASONING_BACKOFF])


if __name__ == "__main__":
    unittest.main()
