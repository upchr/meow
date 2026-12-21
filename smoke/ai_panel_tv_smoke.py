#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""TV 真机 AI 面板自动回归（MCP smoke，可重复执行，异常也会恢复调试配置）。

流程：
1. 通过 adb(root) 备份 meow_tv.xml，临时开启 debug_server 并注入一次性 token；
2. 重启 TV 应用并 adb forward；
3. 依次检查 meow_logs(source=all)、meow_act 列表/确认卡/缺参报错、
   meow_doctor、meow_update、meow_docs（结构化 FAQ）；
4. finally 无条件恢复原 XML 内容/属主，关闭调试服务并重启应用。

只读检查为主；不会点击确认卡，也不会下载或安装更新。
真机验证时不要把 token 写进日志；脚本输出会屏蔽 token。

用法：
  python smoke/ai_panel_tv_smoke.py --serial 192.168.1.78:5555
  python smoke/ai_panel_tv_smoke.py --no-adb --host 127.0.0.1 --port 19778 --token <已有令牌>
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import time
import xml.sax.saxutils as saxutils
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MCP = ROOT / "smoke" / "meow_mcp.py"
PKG = "com.meow.tv"
PREFS = f"/data/data/{PKG}/shared_prefs/meow_tv.xml"
REMOTE_PORT = 9977


def find_adb() -> str:
    env = os.environ.get("ADB", "").strip()
    if env and Path(env).exists():
        return env
    found = shutil.which("adb")
    if found:
        return found
    candidates = [
        Path(os.environ.get("ANDROID_HOME", "")) / "platform-tools" / "adb.exe",
        Path.home() / "AppData/Local/Android/Sdk/platform-tools/adb.exe",
        Path("/usr/bin/adb"),
    ]
    for c in candidates:
        if c.exists():
            return str(c)
    raise SystemExit("找不到 adb，请设置环境变量 ADB")


class Device:
    def __init__(self, serial: str, adb: str):
        self.serial = serial
        self.adb = adb
        self.token = ""

    def run(self, *args: str, input_text: str | None = None, check: bool = True, text: bool = True):
        cmd = [self.adb, "-s", self.serial, *args]
        p = subprocess.run(cmd, input=input_text, capture_output=True, text=text, timeout=60)
        if check and p.returncode != 0:
            raise RuntimeError(f"adb 失败：{' '.join(args)}\n{(p.stderr or '')[:500]}")
        return p

    def shell(self, cmd: str, input_text: str | None = None, check: bool = True):
        return self.run("shell", cmd, input_text=input_text, check=check)

    def wait_device(self):
        self.run("wait-for-device", check=False)
        for _ in range(30):
            p = self.shell("getprop sys.boot_completed", check=False)
            if "1" in (p.stdout or ""):
                return
            time.sleep(0.5)

    def restart_app(self):
        self.shell(f"am force-stop {PKG}", check=False)
        time.sleep(0.8)
        self.shell(
            f"monkey -p {PKG} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || "
            f"am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p {PKG}",
            check=False,
        )


def mask(text: str, token: str) -> str:
    return text.replace(token, "***") if token else text


def mcp_call(token: str, host: str, port: int, tool: str, args: dict | None = None) -> str:
    import json

    cmd = [
        sys.executable,
        str(MCP),
        "call",
        tool,
        "--target",
        "tv",
        "--host",
        host,
        "--port",
        str(port),
        "--token",
        token,
    ]
    if args is not None:
        cmd += ["--args", json.dumps(args, ensure_ascii=False)]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
    out = (p.stdout or "") + (p.stderr or "")
    if p.returncode != 0 and '"ok"' not in out:
        raise RuntimeError(f"MCP {tool} 失败（exit {p.returncode}）：{mask(out, token)[:800]}")
    return out


def wait_mcp(token: str, host: str, port: int) -> None:
    last = ""
    for _ in range(30):
        try:
            out = mcp_call(token, host, port, "tv_health", None)
            if out.strip():
                return
        except Exception as e:  # noqa: BLE001
            last = str(e)
            time.sleep(1)
    raise RuntimeError(f"TV MCP 未就绪：{mask(last, token)[:400]}")


def enable_debug(dev: Device, token: str) -> str:
    """备份并开启调试；返回原始 XML（调用方负责恢复）。"""
    dev.shell("adb root 2>/dev/null || true", check=False)
    dev.wait_device()
    stat = dev.shell(f"stat -c '%u:%g %a' {PREFS}").stdout.strip().split()
    owner, mode = (stat[0], stat[1]) if len(stat) >= 2 else ("", "")
    orig = dev.run("exec-out", "cat", PREFS).stdout
    if not orig or "<map" not in orig:
        raise RuntimeError("读不到 meow_tv.xml（设备需已 root 且应用至少启动过一次）")
    new = orig
    if re.search(r'<boolean\s+name="debug_server"', new):
        new = re.sub(
            r'<boolean\s+name="debug_server"\s+value="(?:true|false)"\s*/>',
            '<boolean name="debug_server" value="true" />',
            new,
        )
    else:
        new = new.replace("</map>", '    <boolean name="debug_server" value="true" />\n</map>')
    new = re.sub(r'\s*<string\s+name="debug_token"\s*>.*?</string>', "", new, flags=re.S)
    escaped = saxutils.escape(token)
    new = new.replace("</map>", f'    <string name="debug_token">{escaped}</string>\n</map>')
    dev.shell(f"cat > {PREFS}", input_text=new)
    if owner:
        dev.shell(f"chown {owner} {PREFS}", check=False)
    if mode:
        dev.shell(f"chmod {mode} {PREFS}", check=False)
    return orig


def restore_debug(dev: Device, orig: str, token: str) -> None:
    stat = dev.shell(f"stat -c '%u:%g %a' {PREFS}", check=False).stdout.strip().split()
    owner, mode = (stat[0], stat[1]) if len(stat) >= 2 else ("", "")
    dev.shell(f"am force-stop {PKG}", check=False)
    dev.shell(f"cat > {PREFS}", input_text=orig)
    if owner:
        dev.shell(f"chown {owner} {PREFS}", check=False)
    if mode:
        dev.shell(f"chmod {mode} {PREFS}", check=False)
    # 二次确认调试开关和令牌都已消失
    check = dev.run("exec-out", "cat", PREFS, check=False).stdout
    if token and token in check:
        raise RuntimeError("恢复后 XML 仍包含临时调试令牌！")
    dev.shell(f"am force-stop {PKG}", check=False)
    time.sleep(0.5)
    dev.restart_app()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--serial", default="192.168.1.78:5555")
    ap.add_argument("--no-adb", action="store_true", help="使用已有令牌/转发，不改设备配置")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=19778)
    ap.add_argument("--token", default="")
    ap.add_argument("--dbg-port", type=int, default=19778)
    args = ap.parse_args()

    dev = None
    orig = None
    token = args.token
    forward = False
    ok = False
    try:
        if args.no_adb:
            if not token:
                raise SystemExit("--no-adb 模式必须提供 --token")
        else:
            dev = Device(args.serial, find_adb())
            dev.wait_device()
            token = token or f"smoke{int(time.time()) % 100000000}"
            orig = enable_debug(dev, token)
            dev.restart_app()
            dev.run("forward", f"tcp:{args.port}", f"tcp:{REMOTE_PORT}")
            forward = True
        wait_mcp(token, args.host, args.port)

        checks: list[tuple[str, str, str]] = []
        out = mcp_call(token, args.host, args.port, "meow_logs", {"source": "all", "limit": 6})
        unified_ok = False
        try:
            import json as _json

            j = _json.loads(out.strip())
            src = (j.get("data") or {}).get("sources") or {}
            unified_ok = int(src.get("client", 0)) > 0 and "availableTags" in (j.get("data") or {})
        except Exception:
            unified_ok = False
        checks.append(("统一日志 source=all", out if unified_ok else out[:800], "" if unified_ok else "___never___"))
        out_list = mcp_call(token, args.host, args.port, "meow_act", None)
        checks.append(("动作列表含导出诊断包", out_list, "sys.export_diagnostics"))
        out_dup = mcp_call(token, args.host, args.port, "meow_act", {"action": "sys.recheck_update"})
        checks.append(("写动作返回确认卡", out_dup, "确认"))
        out_missing = mcp_call(token, args.host, args.port, "meow_act", {"action": "sys.clear_guard"})
        checks.append(("确认动作缺参明确报错", out_missing, "site"))
        out_docs = mcp_call(token, args.host, args.port, "meow_docs", {"query": "插件安装失败"})
        checks.append(("结构化 FAQ 命中", out_docs, "插件"))
        out_doctor = mcp_call(token, args.host, args.port, "meow_doctor", None)
        checks.append(("体检可运行", out_doctor, "体检"))
        out_update = mcp_call(token, args.host, args.port, "meow_update", None)
        checks.append(("更新状态可读", out_update, "应用"))

        failed = []
        for name, text, expect in checks:
            good = bool(text.strip()) and (not expect or expect.lower() in text.lower())
            print(f"[{'PASS' if good else 'FAIL'}] {name}")
            if not good:
                failed.append(name)
                print(mask(text, token)[:800])
        if failed:
            raise RuntimeError("失败项：" + "、".join(failed))
        ok = True
        print(f"TV AI 面板 smoke 通过（{len(checks)} 项）")
        return 0
    finally:
        try:
            if forward:
                subprocess.run(
                    [find_adb(), "-s", args.serial, "forward", "--remove", f"tcp:{args.port}"],
                    capture_output=True,
                    timeout=30,
                )
        except Exception:
            pass
        if dev and orig is not None:
            try:
                restore_debug(dev, orig, token)
            except Exception as e:  # noqa: BLE001
                print(f"恢复调试配置失败：{e}", file=sys.stderr)
                if ok:
                    raise
        elif dev and not orig and not args.no_adb:
            try:
                dev.restart_app()
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())