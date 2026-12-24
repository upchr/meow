#!/usr/bin/env python3
"""猫窝直播源每日验活 / 多出口合并（纯标准库）。

用法：
  # 单出口检测并生成可用清单 + 状态
  python3 check_lives.py --input live.m3u --out live.m3u.checked --status live-status.json

  # 多个出口各自出 raw 状态后合并（任一出出口判活即保留）
  python3 check_lives.py --input live.m3u --status node-a.json --node 北京
  python3 check_lives.py --input live.m3u --status node-b.json --node 东京
  python3 check_lives.py --merge node-a.json node-b.json --out live.m3u --status live-status.json

检查逻辑：
  - 逐线路请求头（#EXTINF http-user-agent/http-referrer 或 #EXTVLCOPT）
  - HLS：清单 #EXTM3U → master 选码率最高变体 → 媒体清单 → 首个分片可拉
  - 拒绝 VOD（#EXT-X-ENDLIST / PLAYLIST-TYPE:VOD）与冻结流（--freeze-sec 后
    MEDIA-SEQUENCE/分片列表不变）
  - HTTP-FLV 检查 FLV 文件头或足够字节；网页频道标记 page 保留
  - 写出的 live.m3u 只保留 alive 线路，live-status.json 给出每台/每线状态与多出口结果
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from typing import Any

UA_DEFAULT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
HEADER_ALIASES = {
    "http-user-agent": "User-Agent",
    "user-agent": "User-Agent",
    "http-referrer": "Referer",
    "http-referer": "Referer",
    "referer": "Referer",
    "referrer": "Referer",
    "http-origin": "Origin",
    "origin": "Origin",
    "http-cookie": "Cookie",
    "cookie": "Cookie",
}
ATTR_RE = re.compile(r'([A-Za-z0-9_-]+)="([^"]*)"')


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def canonical_header(key: str) -> str:
    k = (key or "").strip()
    low = k.lower()
    if low in HEADER_ALIASES:
        return HEADER_ALIASES[low]
    if low == "accept":
        return "Accept"
    if low == "authorization":
        return "Authorization"
    return k


def add_header(headers: dict[str, str], key: str, value: str) -> None:
    if not key or not value:
        return
    v = value.strip()
    if not v or "\r" in v or "\n" in v:
        return
    ck = canonical_header(key)
    if not ck or ":" in ck or len(ck) > 64 or len(headers) >= 24:
        return
    for existing in list(headers.keys()):
        if existing.lower() == ck.lower():
            del headers[existing]
            break
    headers[ck] = v


def parse_header_pairs(raw: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in (raw or "").split("|"):
        if ":" not in part:
            continue
        k, v = part.split(":", 1)
        add_header(out, k.strip(), v.strip())
    return out


def parse_m3u(text: str) -> dict[str, Any]:
    """解析 M3U，保留逐线路请求头 / 台标 / EPG / catchup。"""
    lines = text.replace("\ufeff", "").splitlines()
    meta: dict[str, Any] = {}
    entries: list[dict[str, Any]] = []
    pending: dict[str, Any] | None = None
    pending_headers: dict[str, str] = {}
    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXTM3U"):
            attrs = dict(ATTR_RE.findall(line))
            epg = attrs.get("x-tvg-url") or attrs.get("url-tvg") or attrs.get("tvg-url") or ""
            epg = next((p.strip() for p in epg.split(",") if p.strip().startswith("http")), "")
            if epg:
                meta["epg"] = epg
            continue
        if line.startswith("#EXTINF"):
            attrs = dict(ATTR_RE.findall(line))
            name = line.rsplit(",", 1)[-1].strip() if "," in line else ""
            pending = {
                "name": name,
                "group": attrs.get("group-title") or "未分组",
                "logo": attrs.get("tvg-logo") or "",
                "epgId": attrs.get("tvg-id") or "",
                "catchup": attrs.get("catchup") or "",
                "catchupSource": attrs.get("catchup-source") or "",
                "catchupDays": attrs.get("catchup-days") or "",
            }
            pending_headers = {}
            for k, v in attrs.items():
                kl = k.lower()
                if kl in HEADER_ALIASES:
                    add_header(pending_headers, k, v)
                elif kl in ("http-header", "http-headers"):
                    for hk, hv in parse_header_pairs(v).items():
                        add_header(pending_headers, hk, hv)
            continue
        if line.startswith("#EXTVLCOPT:"):
            opt = line.split(":", 1)[1].strip()
            if "=" in opt:
                k, v = opt.split("=", 1)
                kl = k.strip().lower()
                if kl in HEADER_ALIASES:
                    add_header(pending_headers, k, v)
                elif kl == "http-header":
                    for hk, hv in parse_header_pairs(v).items():
                        add_header(pending_headers, hk, hv)
            continue
        if line.startswith("#EXTGRP:"):
            if pending is not None:
                pending["group"] = line.split(":", 1)[1].strip() or pending["group"]
            continue
        if line.startswith("#"):
            continue
        if not line.startswith("http://") and not line.startswith("https://"):
            continue
        if pending is None:
            pending = {"name": f"频道 {len(entries) + 1}", "group": "未分组"}
        entry = dict(pending)
        entry["url"] = line
        entry["headers"] = dict(pending_headers)
        entries.append(entry)
        pending = None
        pending_headers = {}
    return {"meta": meta, "entries": entries}


def render_m3u(entries: list[dict[str, Any]], meta: dict[str, Any] | None = None) -> str:
    meta = meta or {}
    lines = ["#EXTM3U"]
    if meta.get("epg"):
        lines[0] += f' x-tvg-url="{meta["epg"]}" url-tvg="{meta["epg"]}"'
    lines.append(f"# 猫窝直播验活 · 生成于 {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}")
    for e in entries:
        attrs = [f'group-title="{escape_attr(e.get("group") or "未分组")}"']
        if e.get("logo"):
            attrs.append(f'tvg-logo="{escape_attr(e["logo"])}"')
        if e.get("epgId"):
            attrs.append(f'tvg-id="{escape_attr(e["epgId"])}"')
        if e.get("catchup"):
            attrs.append(f'catchup="{escape_attr(e["catchup"])}"')
        if e.get("catchupSource"):
            attrs.append(f'catchup-source="{escape_attr(e["catchupSource"])}"')
        if e.get("catchupDays"):
            attrs.append(f'catchup-days="{escape_attr(str(e["catchupDays"]))}"')
        headers = e.get("headers") or {}
        for k, v in headers.items():
            kl = k.lower()
            if kl == "user-agent":
                attrs.append(f'http-user-agent="{escape_attr(v)}"')
            elif kl == "referer":
                attrs.append(f'http-referrer="{escape_attr(v)}"')
            elif kl == "origin":
                attrs.append(f'http-origin="{escape_attr(v)}"')
            elif kl == "cookie":
                attrs.append(f'http-cookie="{escape_attr(v)}"')
        lines.append(f"#EXTINF:-1 {' '.join(attrs)},{e.get('name') or ''}")
        lines.append(e["url"])
    return "\n".join(lines) + "\n"


def escape_attr(s: str) -> str:
    return str(s or "").replace('"', "'").replace("\r", " ").replace("\n", " ")


class FetchError(Exception):
    def __init__(self, msg: str, status: int = 0):
        super().__init__(msg)
        self.status = status


def fetch(url: str, headers: dict[str, str], timeout: float, max_bytes: int = 512_000) -> tuple[int, dict[str, str], bytes]:
    h = dict(headers)
    h.setdefault("User-Agent", UA_DEFAULT)
    h.setdefault("Accept", "*/*")
    h.setdefault("Accept-Encoding", "identity")
    req = urllib.request.Request(url, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read(max_bytes)
    except urllib.error.HTTPError as e:
        raise FetchError(f"HTTP {e.code}", e.code) from None
    except Exception as e:  # noqa: BLE001
        raise FetchError(f"{type(e).__name__}: {str(e)[:100]}") from None


def playlist_variant(text: str, base_url: str) -> tuple[str, str]:
    """master → 选 BANDWIDTH 最高的变体；普通媒体清单原样返回。"""
    if "#EXT-X-STREAM-INF" not in text:
        return base_url, text
    lines = [l.strip() for l in text.splitlines()]
    best_url = ""
    best_bw = -1
    for i, line in enumerate(lines):
        if not line.startswith("#EXT-X-STREAM-INF"):
            continue
        m = re.search(r"BANDWIDTH=(\d+)", line)
        bw = int(m.group(1)) if m else 0
        nxt = ""
        for j in range(i + 1, len(lines)):
            if lines[j] and not lines[j].startswith("#"):
                nxt = lines[j]
                break
        if nxt and bw > best_bw:
            best_url = urllib.parse.urljoin(base_url, nxt)
            best_bw = bw
    if not best_url:
        cand = next((l for l in lines if l and not l.startswith("#")), "")
        best_url = urllib.parse.urljoin(base_url, cand) if cand else base_url
    return best_url, ""


def fetch_playlist(url: str, headers: dict[str, str], timeout: float) -> tuple[str, str, str, dict[str, str]]:
    """返回 (final_url, playlist_text, variant_url, resp_headers)。"""
    cur = url
    text = ""
    for _ in range(4):
        status, rh, body = fetch(cur, headers, timeout)
        if status != 200:
            raise FetchError(f"HTTP {status}", status)
        text = body.decode("utf-8", "ignore")
        if "#EXTM3U" not in text:
            raise FetchError("not m3u8")
        vurl, vtext = playlist_variant(text, cur)
        if not vtext:
            cur = vurl
            continue
        return cur, text, cur, rh
    raise FetchError("too many playlist levels")


def media_seq(text: str) -> str:
    m = re.search(r"#EXT-X-MEDIA-SEQUENCE:(\d+)", text)
    segs = [l.strip() for l in text.splitlines() if l.strip() and not l.startswith("#")]
    return f"{m.group(1) if m else ''}:{segs[0] if segs else ''}:{len(segs)}"


def check_entry(entry: dict[str, Any], timeout: float, freeze_sec: float) -> dict[str, Any]:
    t0 = time.time()
    url = entry["url"]
    headers = dict(entry.get("headers") or {})
    result: dict[str, Any] = {
        "channel": entry.get("name") or "",
        "group": entry.get("group") or "未分组",
        "url": url,
        "headers": headers,
        "logo": entry.get("logo") or "",
        "epgId": entry.get("epgId") or "",
        "catchup": entry.get("catchup") or "",
        "catchupSource": entry.get("catchupSource") or "",
        "catchupDays": entry.get("catchupDays") or "",
        "alive": False,
        "state": "dead",
        "latencyMs": 0,
        "error": "",
        "checkedAt": now_iso(),
    }
    try:
        low = url.lower()
        if low.endswith(".flv") or low.endswith(".ts"):
            status, _rh, body = fetch(url, headers, timeout, 64_000)
            if status == 200 and (body.startswith(b"FLV") or len(body) > 4096):
                result.update(alive=True, state="live")
            else:
                result["error"] = "FLV/TS 响应无效"
            return finish(result, t0)

        status, rh, body = fetch(url, headers, timeout, 262_144)
        if status != 200:
            result["error"] = f"HTTP {status}"
            return finish(result, t0)
        text = body.decode("utf-8", "ignore")
        ctype = rh.get("content-type", "")
        if "#EXTM3U" not in text:
            if text.lstrip().startswith("FLV") or "flv" in ctype:
                result.update(alive=True, state="live")
            elif "text/html" in ctype or text.lstrip().lower().startswith("<!doctype html"):
                result.update(alive=True, state="page")
            else:
                result["error"] = "不是 M3U8/FLV"
            return finish(result, t0)

        base = url
        pl_text = text
        for _ in range(4):
            vurl, vtext = playlist_variant(pl_text, base)
            if vtext:
                break
            base = vurl
            status, rh, body = fetch(base, headers, timeout, 262_144)
            if status != 200:
                raise FetchError(f"variant HTTP {status}", status)
            pl_text = body.decode("utf-8", "ignore")
            if "#EXTM3U" not in pl_text:
                raise FetchError("variant not m3u8")
        else:
            raise FetchError("too many playlist levels")

        is_vod = "#EXT-X-ENDLIST" in pl_text or "PLAYLIST-TYPE:VOD" in pl_text
        if is_vod:
            result.update(alive=False, state="vod", error="VOD/ENDLIST")
            return finish(result, t0)

        if freeze_sec > 0:
            seq1 = media_seq(pl_text)
            time.sleep(freeze_sec)
            _s, _rh2, body2 = fetch(base, headers, timeout, 262_144)
            pl2 = body2.decode("utf-8", "ignore")
            if "#EXTM3U" in pl2 and media_seq(pl2) == seq1:
                result.update(alive=False, state="frozen", error="分片序号未推进")
                return finish(result, t0)
            if "#EXTM3U" in pl2:
                pl_text = pl2

        segs = [
            urllib.parse.urljoin(base, l.strip())
            for l in pl_text.splitlines()
            if l.strip() and not l.startswith("#")
        ]
        segs = [s for s in segs if not s.lower().split("?")[0].endswith(".m3u8")]
        if not segs:
            result["error"] = "清单没有分片"
            return finish(result, t0)
        seg_ok = False
        last_err = ""
        for seg in segs[:2]:
            try:
                s_status, _s_rh, s_body = fetch(seg, headers, min(timeout, 10), 65_536)
                if s_status == 200 and len(s_body) > 0:
                    seg_ok = True
                    break
                last_err = f"segment HTTP {s_status}"
            except FetchError as e:
                last_err = f"segment {e}"
        if seg_ok:
            result.update(alive=True, state="live")
        else:
            result["error"] = last_err or "分片拉取失败"
        finish(result, t0)
    except FetchError as e:
        result["error"] = str(e)
        finish(result, t0)
    except Exception as e:  # noqa: BLE001
        result["error"] = f"{type(e).__name__}: {str(e)[:100]}"
        finish(result, t0)
    return result


def finish(result: dict[str, Any], t0: float) -> dict[str, Any]:
    result["latencyMs"] = int((time.time() - t0) * 1000)
    return result


def summarize(lines: list[dict[str, Any]], nodes: list[str], meta: dict[str, Any] | None = None) -> dict[str, Any]:
    by_channel: dict[tuple[str, str], list[dict[str, Any]]] = {}
    order: list[tuple[str, str]] = []
    for line in lines:
        key = (line.get("group") or "未分组", line.get("channel") or "未命名频道")
        if key not in by_channel:
            by_channel[key] = []
            order.append(key)
        by_channel[key].append(line)
    channels = []
    alive_channels = 0
    alive_lines = 0
    for key in order:
        group, name = key
        ls = by_channel[key]
        any_alive = any(bool(x.get("alive")) for x in ls)
        if any_alive:
            alive_channels += 1
        alive_lines += sum(1 for x in ls if x.get("alive"))
        first = ls[0]
        channels.append(
            {
                "name": name,
                "group": group,
                "logo": next((x.get("logo") for x in ls if x.get("logo")), ""),
                "alive": any_alive,
                "totalLines": len(ls),
                "aliveLines": sum(1 for x in ls if x.get("alive")),
                "lines": [
                    {
                        "url": x.get("url"),
                        "alive": bool(x.get("alive")),
                        "state": x.get("state") or "dead",
                        "latencyMs": x.get("latencyMs", 0),
                        "error": x.get("error") or "",
                        "nodes": x.get("nodes") or {},
                    }
                    for x in ls
                ],
            }
        )
        _ = first
    return {
        "schema": "meow-live-status/1",
        "updated": now_iso(),
        "nodes": nodes,
        "total": len(channels),
        "alive": alive_channels,
        "totalLines": len(lines),
        "aliveLines": alive_lines,
        "epg": (meta or {}).get("epg", ""),
        "channels": channels,
        "lines": lines,
    }


def run_check(args: argparse.Namespace) -> int:
    text = open(args.input, encoding="utf-8", errors="replace").read()
    parsed = parse_m3u(text)
    entries = parsed["entries"]
    if not entries:
        print("输入里没有 http(s) 直播线路", file=sys.stderr)
        return 2
    node = args.node or "local"
    results: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futs = {pool.submit(check_entry, e, args.timeout, args.freeze_sec): e for e in entries}
        for fut in as_completed(futs):
            r = fut.result()
            r["nodes"] = {node: {"alive": r["alive"], "state": r["state"], "latencyMs": r["latencyMs"], "error": r["error"]}}
            results.append(r)
    # 保持输入顺序
    order = {id(e): i for i, e in enumerate(entries)}
    url_order = {e["url"] + "\0" + e.get("name", ""): i for i, e in enumerate(entries)}
    results.sort(key=lambda r: url_order.get(r["url"] + "\0" + r.get("channel", ""), 999999))
    status = summarize(results, [node], parsed.get("meta"))
    if args.status:
        with open(args.status, "w", encoding="utf-8") as f:
            json.dump(status, f, ensure_ascii=False, indent=1)
    if args.out:
        alive_entries = [entry_like(r) for r in results if r.get("alive")]
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(render_m3u(alive_entries, parsed.get("meta")))
    print(
        f"[{node}] channels={status['alive']}/{status['total']} "
        f"lines={status['aliveLines']}/{status['totalLines']} out={args.out or '-'}"
    )
    return 0


def entry_like(line: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": line.get("channel") or "",
        "group": line.get("group") or "未分组",
        "url": line.get("url") or "",
        "headers": line.get("headers") or {},
        "logo": line.get("logo") or "",
        "epgId": line.get("epgId") or "",
        "catchup": line.get("catchup") or "",
        "catchupSource": line.get("catchupSource") or "",
        "catchupDays": line.get("catchupDays") or "",
    }


def run_merge(args: argparse.Namespace) -> int:
    merged: dict[tuple[str, str, str], dict[str, Any]] = {}
    order: list[tuple[str, str, str]] = []
    nodes: list[str] = []
    meta: dict[str, Any] = {}
    for path in args.merge:
        data = json.load(open(path, encoding="utf-8"))
        if not meta and data.get("epg"):
            meta["epg"] = data["epg"]
        for n in data.get("nodes") or []:
            if n not in nodes:
                nodes.append(n)
        for line in data.get("lines") or []:
            key = (line.get("group") or "未分组", line.get("channel") or "未命名频道", line.get("url") or "")
            if key not in merged:
                merged[key] = dict(line)
                merged[key]["nodes"] = {}
                order.append(key)
            target = merged[key]
            l_nodes = line.get("nodes") or {}
            if not l_nodes:
                l_nodes = {
                    (data.get("nodes") or ["node"])[0]: {
                        "alive": line.get("alive"),
                        "state": line.get("state"),
                        "latencyMs": line.get("latencyMs"),
                        "error": line.get("error") or "",
                    }
                }
            for name, info in l_nodes.items():
                if name not in nodes:
                    nodes.append(name)
                target["nodes"][name] = info
            target["alive"] = any(bool(v.get("alive")) for v in target["nodes"].values())
            if target["alive"]:
                first_ok = next((v for v in target["nodes"].values() if v.get("alive")), {})
                target["state"] = first_ok.get("state") or "live"
                target["error"] = ""
                target["latencyMs"] = min(
                    [v.get("latencyMs", 0) for v in target["nodes"].values() if v.get("alive")] or [0]
                )
            else:
                target["state"] = next(
                    (v.get("state") for v in target["nodes"].values() if v.get("state")), "dead"
                )
                target["error"] = next(
                    (v.get("error") for v in target["nodes"].values() if v.get("error")), ""
                )
    lines = [merged[k] for k in order]
    status = summarize(lines, nodes, meta)
    if args.status:
        with open(args.status, "w", encoding="utf-8") as f:
            json.dump(status, f, ensure_ascii=False, indent=1)
    if args.out:
        alive_entries = [entry_like(r) for r in lines if r.get("alive")]
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(render_m3u(alive_entries, meta))
    print(
        f"[merge nodes={','.join(nodes)}] channels={status['alive']}/{status['total']} "
        f"lines={status['aliveLines']}/{status['totalLines']} out={args.out or '-'}"
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="猫窝直播源验活 / 多出口合并")
    ap.add_argument("--input", help="输入 live.m3u")
    ap.add_argument("--out", help="输出过滤后的 live.m3u")
    ap.add_argument("--status", help="输出 live-status.json")
    ap.add_argument("--node", default="local", help="当前检测节点名称")
    ap.add_argument("--timeout", type=float, default=8.0)
    ap.add_argument("--workers", type=int, default=12)
    ap.add_argument("--freeze-sec", type=float, default=0.0, help=">0 时复验分片序号是否推进")
    ap.add_argument("--merge", nargs="+", help="合并多个节点状态文件（多出口）")
    args = ap.parse_args(argv)
    if args.merge:
        return run_merge(args)
    if not args.input:
        ap.error("--input required (or --merge)")
    return run_check(args)


if __name__ == "__main__":
    sys.exit(main())