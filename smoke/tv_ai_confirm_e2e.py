#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""TV 真机「假模型 → meow_act → 确认卡 → 点击确认 → 执行」端到端脚本。

- 本地起一个假的 OpenAI 兼容服务（走 TV 后端 /api/llm/relay）；
- 通过 tv_eval 临时写入模型配置与 llmRelay 开关，打开 AI 面板并提交问题；
- 假模型返回 meow_act(sys.clear_search_cache) → 等待确认卡出现 → JS 点击「确认执行」→
  校验结果文案；finally 无条件恢复 prefs / policy / 调试开关并重启 TV 应用。

只在测试设备使用；不会安装/下载更新。需要设备已 root（与 ai_panel_tv_smoke.py 相同）。
用法：python smoke/tv_ai_confirm_e2e.py --serial 192.168.1.78:5555
"""
from __future__ import annotations

import argparse
import json
import socket
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ai_panel_tv_smoke as smoke  # noqa: E402


class MockModel(BaseHTTPRequestHandler):
    requests: list[dict] = []

    def log_message(self, *args):  # noqa: D401
        pass

    def _send(self, code: int, obj: dict):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.end_headers()

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        MockModel.requests.append(body)
        messages = body.get("messages") or []
        tool_returned = any(
            isinstance(m, dict) and m.get("role") == "user" and "工具 meow_act 返回" in str(m.get("content") or "")
            for m in messages
        )
        if body.get("stream"):
            if tool_returned:
                chunks = [
                    {"choices": [{"delta": {"content": "已请求确认，请在卡片上点「确认执行」。"}}]},
                    {"choices": [{"delta": {}, "finish_reason": "stop"}]},
                ]
            else:
                arg = json.dumps({"action": "sys.clear_search_cache"}, ensure_ascii=False)
                chunks = [
                    {
                        "choices": [
                            {
                                "delta": {
                                    "tool_calls": [
                                        {
                                            "index": 0,
                                            "id": "call_tv_confirmsmoke",
                                            "type": "function",
                                            "function": {"name": "meow_act", "arguments": arg},
                                        }
                                    ]
                                }
                            }
                        ]
                    },
                    {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
                ]
            sse = "".join("data: " + json.dumps(c, ensure_ascii=False) + "\n\n" for c in chunks) + "data: [DONE]\n\n"
            data = sse.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(data)
            return
        if tool_returned:
            reply = {
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": "已请求确认，请在卡片上点「确认执行」。"},
                    }
                ]
            }
        else:
            reply = {
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "call_tv_confirmsmoke",
                                    "type": "function",
                                    "function": {
                                        "name": "meow_act",
                                        "arguments": json.dumps(
                                            {"action": "sys.clear_search_cache"}, ensure_ascii=False
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ]
            }
        self._send(200, reply)


def lan_ip_for(target: str) -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect((target.split(":")[0], 9))
        return s.getsockname()[0]
    finally:
        s.close()


def http_json(url: str, payload: dict | None = None, timeout: float = 15.0):
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"} if data is not None else {},
        method="POST" if data is not None else "GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def start_mock() -> tuple[ThreadingHTTPServer, int]:
    srv = ThreadingHTTPServer(("0.0.0.0", 0), MockModel)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, port


def unwrap(text: str):
    """meow_mcp call 打印的是工具结果文本；tv_eval 会带 JSON 字符串引号。"""
    s = (text or "").strip()
    try:
        j = json.loads(s)
        if isinstance(j, str):
            return j
        if isinstance(j, dict) and "data" in j and len(j) <= 5:
            return j["data"]
        return j
    except Exception:
        return s


def ev(token: str, host: str, port: int, js: str) -> str:
    """tv_eval 返回页面 JS 值的文本形式（通常就是字符串原样）。"""
    return smoke.mcp_call(token, host, port, "tv_eval", {"js": js}).strip()


def ev_json(token: str, host: str, port: int, js: str):
    raw = ev(token, host, port, js)
    try:
        return json.loads(raw)
    except Exception:
        return raw


def wait_js(token: str, host: str, port: int, js: str, pred, timeout: float = 20.0):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = ev_json(token, host, port, js)
        if pred(last):
            return last
        time.sleep(0.6)
    return last


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--serial", default="192.168.1.78:5555")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=19779)
    ap.add_argument("--dbg-port", type=int, default=19779)
    args = ap.parse_args()

    adb = smoke.find_adb()
    dev = smoke.Device(args.serial, adb)
    dev.wait_device()
    token = ""
    orig_xml = None
    orig_prefs = None
    orig_chat = None
    chat_saved = False
    prefs_saved = False
    orig_policy = None
    policy_saved = False
    srv = None
    tried_forward = False
    policy_forward = False
    policy_url = f"http://127.0.0.1:{args.port + 1}/api/policy"
    ok = False
    try:
        token = f"e2e{int(time.time()) % 100000000}"
        orig_xml = smoke.enable_debug(dev, token)
        dev.restart_app()
        dev.run("forward", f"tcp:{args.port}", f"tcp:{smoke.REMOTE_PORT}")
        tried_forward = True
        dev.run("forward", f"tcp:{args.port + 1}", "tcp:9978")
        policy_forward = True
        smoke.wait_mcp(token, args.host, args.port)

        # 确保在首页（AI 面板在首页可见）
        ev(token, args.host, args.port, "location.hash = '#/'; 'ok'")
        time.sleep(1.2)
        orig_prefs = ev_json(token, args.host, args.port, "localStorage.getItem('meow.prefs')")
        orig_chat = ev_json(token, args.host, args.port, "localStorage.getItem('meow.ai.chat.v1')")
        # tv_eval 返回 JSON 编码后的值：必须是字符串或 null，不能把响应包装再写回去
        if orig_prefs is not None and not isinstance(orig_prefs, str):
            raise RuntimeError(f"读取 meow.prefs 失败（类型 {type(orig_prefs).__name__}）")
        if orig_chat is not None and not isinstance(orig_chat, str):
            raise RuntimeError(f"读取 AI 会话失败（类型 {type(orig_chat).__name__}）")
        chat_saved = True
        ev(token, args.host, args.port, "localStorage.removeItem('meow.ai.chat.v1'); 'ok'")
        prefs = {}
        if orig_prefs:
            try:
                prefs = json.loads(orig_prefs)
            except Exception:
                prefs = {}
        if not isinstance(prefs, dict):
            prefs = {}

        # policy: 通过 adb 转发的 TV 回环地址读写（页面自身可能不是同源 http）
        orig_policy = http_json(policy_url)
        if not isinstance(orig_policy, dict):
            raise RuntimeError(f"读取 policy 失败：{str(orig_policy)[:200]}")
        new_policy = dict(orig_policy)
        relay = dict(new_policy.get("llmRelay") or {})
        relay["enabled"] = True
        new_policy["llmRelay"] = relay
        set_res = http_json(policy_url, new_policy)
        if not isinstance(set_res, dict):
            raise RuntimeError(f"写入 policy 无响应：{str(set_res)[:200]}")
        policy_saved = True

        ip = lan_ip_for(args.serial)
        srv, mport = start_mock()
        base_url = f"http://{ip}:{mport}/v1"
        prefs.update(
            {
                "llmEnabled": True,
                "llmBaseUrl": base_url,
                "llmApiKey": "smoke-key",
                "llmModel": "fake-model",
                "llmFallbackBaseUrl": "",
                "llmFallbackApiKey": "",
                "llmFallbackModel": "",
                "llmTimeoutMs": 8000,
            }
        )
        ev(
            token,
            args.host,
            args.port,
            "localStorage.setItem('meow.prefs', " + json.dumps(json.dumps(prefs, ensure_ascii=False)) + "); 'ok'",
        )
        prefs_saved = True
        ev(token, args.host, args.port, "location.reload(); 'reloading'")
        time.sleep(2.5)
        ready = wait_js(token, args.host, args.port, "!!window.__meowAiAsk ? 'yes' : 'no'", lambda v: v is True or str(v).strip() in ("yes", "true", "True"), timeout=25)
        if not (ready is True or str(ready).strip() in ("yes", "true", "True")):
            raise RuntimeError(
                f"AI 面板入口未就绪（hash={ev(token,args.host,args.port,'location.hash')}；"
                f"ai={ev(token,args.host,args.port,'typeof window.__meowAiAsk')}；"
                f"body={ev(token,args.host,args.port,'document.body.innerText.slice(0,120)')[:120]}）"
            )
        asked = ev(token, args.host, args.port, "window.__meowAiAsk('请执行清空搜索缓存测试', true)")
        if "true" not in str(asked).lower():
            raise RuntimeError(f"__meowAiAsk 返回：{asked}")
        card = wait_js(
            token,
            args.host,
            args.port,
            "document.body.innerText.includes('确认执行') ? document.body.innerText.slice(-1200) : ''",
            lambda v: isinstance(v, str) and "确认执行" in v,
            timeout=25,
        )
        if not (isinstance(card, str) and "确认执行" in card):
            body_txt = ev(
                token,
                args.host,
                args.port,
                "(()=>{const el=document.querySelector('.ai-panel,[class*=fixed]')||document.body;return (el.innerText||document.body.innerText||'').slice(-900)})()",
            )
            req_brief = [
                [(m.get("role"), str(m.get("content"))[:80]) for m in (r.get("messages") or [])[-3:]]
                for r in MockModel.requests[-2:]
            ]
            raise RuntimeError(
                f"确认卡未出现；模型请求数={len(MockModel.requests)}；页面文本={str(body_txt)[:500]}；请求摘要={req_brief}"
            )
        clicked = ev(
            token,
            args.host,
            args.port,
            "(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='确认执行');if(!b)return 'no-btn';b.click();return 'clicked'})()",
        )
        if "clicked" not in str(clicked):
            raise RuntimeError(f"点击确认失败：{clicked}")
        done = wait_js(
            token,
            args.host,
            args.port,
            "document.body.innerText.includes('已执行') || document.body.innerText.includes('执行失败') ? document.body.innerText.slice(-900) : ''",
            lambda v: isinstance(v, str) and ("已执行" in v or "执行失败" in v),
            timeout=20,
        )
        if not (isinstance(done, str) and ("已执行" in done or "执行失败" in done)):
            raise RuntimeError(f"确认后未出现执行结果：{str(done)[:300]}")
        print("[PASS] 假模型 → meow_act → 确认卡 → 点击确认 → 执行结果")
        print(f"模型请求数={len(MockModel.requests)}；结果片段：{done[-220:]}")
        ok = True
        return 0
    finally:
        try:
            if prefs_saved:
                # 按原始值精确还原：原本不存在就 removeItem，存在就写回同一字符串；
                # 不能用 ev() 的原始响应（已带 JSON 引号），否则会把 meow.prefs 二次编码。
                if isinstance(orig_prefs, str):
                    ev(
                        token,
                        args.host,
                        args.port,
                        "localStorage.setItem('meow.prefs', " + json.dumps(orig_prefs, ensure_ascii=False) + "); 'ok'",
                    )
                else:
                    ev(token, args.host, args.port, "localStorage.removeItem('meow.prefs'); 'ok'")
                if chat_saved:
                    if isinstance(orig_chat, str):
                        ev(
                            token,
                            args.host,
                            args.port,
                            "localStorage.setItem('meow.ai.chat.v1', "
                            + json.dumps(orig_chat, ensure_ascii=False)
                            + "); 'ok'",
                        )
                    else:
                        ev(token, args.host, args.port, "localStorage.removeItem('meow.ai.chat.v1'); 'ok'")
                ev(token, args.host, args.port, "location.reload(); 'reloading'")
                time.sleep(0.8)
        except Exception as e:  # noqa: BLE001
            print(f"恢复 prefs 失败：{e}", file=sys.stderr)
        try:
            if policy_saved and isinstance(orig_policy, dict):
                http_json(policy_url, orig_policy)
        except Exception as e:  # noqa: BLE001
            print(f"恢复 policy 失败：{e}", file=sys.stderr)
        if srv:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass
        try:
            if tried_forward:
                dev.run("forward", "--remove", f"tcp:{args.port}", check=False)
            if policy_forward:
                dev.run("forward", "--remove", f"tcp:{args.port + 1}", check=False)
        except Exception:
            pass
        if orig_xml is not None:
            try:
                smoke.restore_debug(dev, orig_xml, token)
            except Exception as e:  # noqa: BLE001
                print(f"恢复调试配置失败：{e}", file=sys.stderr)
                if ok:
                    raise


if __name__ == "__main__":
    raise SystemExit(main())