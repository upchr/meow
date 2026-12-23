"""群公告 / 主动消息：多群、文本/图片、@全体、定时发送、审计。

为什么独立于 botpy 网关：主动消息不需要事件；直接用官方 HTTP API 发，
面板和定时线程共用一条链路，网关掉线时也能发（只要能取到 access_token）。

官方限制（实测/文档）：
  · 主动消息 20 条/分钟/群、1000 条/天/群；
  · @全体每群每天 1 次，要求 bot 是群管理员 + 群主打开「允许机器人主动发言」；
  · 带 URL 的主动消息要过 ICP 域名白名单。
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from PIL import Image

from . import render

log = logging.getLogger("meowbot.announce")

API = "https://api.sgroup.qq.com"
TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken"
AT_ALL = "<qqbot-at-everyone /> "
MAX_IMAGE = 4 * 1024 * 1024
MATERIAL_MAX = 10 * 1024 * 1024
MAX_IMAGES = 9
MAX_MARKDOWN_W = 720
MAX_MARKDOWN_H = 1080


def _day_start() -> float:
    return time.mktime(time.localtime()[:3] + (0, 0, 0, 0, 0, -1))


def _err(data, code: int) -> str:
    if isinstance(data, dict):
        message = data.get("message") or data.get("msg") or data.get("error")
        if message:
            return f"{message}（HTTP {code}）" if code else str(message)
    return f"HTTP {code}" if code else "网络错误"


def _clean_mentions(values) -> list[str]:
    """去重、去空，最多 50 个；openid 是 [0-9A-Za-z] 串，防止把标签拼进参数。"""
    out: list[str] = []
    for value in values or ():
        text = str(value or "").strip()
        if not text or not re.fullmatch(r"[0-9A-Za-z_-]{8,128}", text):
            continue
        if text not in out:
            out.append(text)
        if len(out) >= 50:
            break
    return out


def _parse_image_paths(raw, fallback: str = "") -> list[str]:
    """兼容旧行（只有 image_path）与新行（image_paths JSON 列表）。"""
    if isinstance(raw, list):
        items = raw
    else:
        try:
            items = json.loads(raw or "[]")
        except (TypeError, ValueError):
            items = []
    if not isinstance(items, list):
        items = []
    paths = [str(item).strip() for item in items if str(item or "").strip()]
    if not paths:
        one = str(fallback or "").strip()
        if one:
            paths = [one]
    return paths


def _markdown_image_size(blob: bytes) -> tuple[int, int]:
    """QQ Markdown 图片必须带 #宽px #高px，否则手机端不渲染；按真实比例限制在建议尺寸内。"""
    try:
        with Image.open(io.BytesIO(blob)) as img:
            width, height = img.size
    except Exception as exc:
        raise RuntimeError(f"图片尺寸读取失败：{exc}") from exc
    if not width or not height:
        raise RuntimeError("图片尺寸无效")
    scale = min(1.0, MAX_MARKDOWN_W / width, MAX_MARKDOWN_H / height)
    return max(1, round(width * scale)), max(1, round(height * scale))


class AnnouncementStore:
    KEEP_DAYS = 30
    MAX_ROWS = 5000

    def __init__(self, path: Path | str):
        self._lock = threading.Lock()
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, timeout=10)
        self._db.executescript(
            """
            CREATE TABLE IF NOT EXISTS announcements (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                batch        TEXT NOT NULL DEFAULT '',
                created_ts   REAL NOT NULL,
                send_at      REAL NOT NULL,
                group_openid TEXT NOT NULL DEFAULT '',
                text         TEXT NOT NULL DEFAULT '',
                image_path   TEXT NOT NULL DEFAULT '',
                image_paths  TEXT NOT NULL DEFAULT '[]',
                image_mode   TEXT NOT NULL DEFAULT '',
                at_all       INTEGER NOT NULL DEFAULT 0,
                status       TEXT NOT NULL DEFAULT 'scheduled',
                error        TEXT NOT NULL DEFAULT '',
                sent_ts      REAL,
                operator     TEXT NOT NULL DEFAULT '',
                mentions     TEXT NOT NULL DEFAULT '[]'
            );
            CREATE INDEX IF NOT EXISTS idx_announce_due
                ON announcements(status, send_at);
            CREATE INDEX IF NOT EXISTS idx_announce_ts ON announcements(created_ts);
            """
        )
        self._db.commit()
        # 老库补列：image_mode 区分「卡片正文已画进图」与「上传图 + 配文」；
        # mentions 存本群要 @ 的 member_openid 列表（QQ 群只有 openid，没有昵称）。
        try:
            cols = {row[1] for row in self._db.execute("PRAGMA table_info(announcements)")}
            if "image_mode" not in cols:
                self._db.execute(
                    "ALTER TABLE announcements ADD COLUMN image_mode TEXT NOT NULL DEFAULT ''"
                )
            if "mentions" not in cols:
                self._db.execute(
                    "ALTER TABLE announcements ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]'"
                )
            if "image_paths" not in cols:
                self._db.execute(
                    "ALTER TABLE announcements ADD COLUMN image_paths TEXT NOT NULL DEFAULT '[]'"
                )
            self._db.commit()
        except sqlite3.Error:
            pass
        # 进程重启时把中断的 sending 标成失败，避免永久卡住
        try:
            self._db.execute(
                "UPDATE announcements SET status='failed',"
                " error='进程重启，发送中断' WHERE status='sending'"
            )
            self._db.commit()
        except sqlite3.Error:
            pass

    def create_batch(
        self,
        *,
        batch: str,
        send_at: float,
        groups: list[str],
        text: str,
        image_path: str,
        at_all: bool,
        operator: str,
        image_paths: list[str] | None = None,
        image_mode: str = "",
        mentions: dict[str, list[str]] | None = None,
    ) -> list[int]:
        now = time.time()
        paths = [
            str(item).strip()
            for item in (image_paths or [])
            if str(item).strip()
        ]
        if not paths:
            one = str(image_path or "").strip()
            if one:
                paths = [one]
        primary = paths[0] if paths else ""
        ids: list[int] = []
        with self._lock:
            for group in groups:
                targets = _clean_mentions((mentions or {}).get(group) or [])
                cur = self._db.execute(
                    "INSERT INTO announcements(batch, created_ts, send_at, group_openid,"
                    " text, image_path, image_paths, image_mode, at_all, status, operator, mentions)"
                    " VALUES(?,?,?,?,?,?,?,?,?, 'scheduled', ?, ?)",
                    (
                        batch,
                        now,
                        float(send_at),
                        group,
                        (text or "")[:2000],
                        primary,
                        json.dumps(paths, ensure_ascii=False),
                        image_mode if image_mode in ("card", "upload") else "",
                        1 if at_all else 0,
                        operator or "",
                        json.dumps(targets, ensure_ascii=False),
                    ),
                )
                ids.append(int(cur.lastrowid))
            self._db.commit()
        return ids

    def record_sent(
        self,
        *,
        group: str,
        text: str,
        at_all: bool = False,
        batch: str = "",
        operator: str = "notify",
        image_path: str = "",
        image_mode: str = "",
        mentions: list[str] | None = None,
    ) -> int:
        """把机器人自己发出的消息补进群发审计（例如发版通知）。

        发版通知走 Notifier 的直发通道，不经过 create_batch；没有这一步，
        「群发」页只显示手动群发，用户会以为版本通知没发。状态直接写 sent。
        """
        now = time.time()
        with self._lock:
            cur = self._db.execute(
                "INSERT INTO announcements(batch, created_ts, send_at, group_openid,"
                " text, image_path, image_mode, at_all, status, error, sent_ts, operator,"
                " mentions) VALUES(?,?,?,?,?,?,?,?, 'sent', '', ?, ?, ?)",
                (
                    batch or "",
                    now,
                    now,
                    group,
                    (text or "")[:2000],
                    image_path or "",
                    image_mode if image_mode in ("card", "upload") else "",
                    1 if at_all else 0,
                    now,
                    operator or "",
                    json.dumps(_clean_mentions(mentions or []), ensure_ascii=False),
                ),
            )
            self._db.commit()
            return int(cur.lastrowid or 0)

    def due(self, now: float, limit: int = 20) -> list[dict]:
        try:
            with self._lock:
                rows = self._db.execute(
                    "SELECT id, batch, group_openid, text, image_path, image_paths,"
                    " image_mode, at_all, send_at, mentions"
                    " FROM announcements WHERE status='scheduled' AND send_at<=?"
                    " ORDER BY send_at ASC LIMIT ?",
                    (now, max(1, min(100, limit))),
                ).fetchall()
        except sqlite3.Error:
            return []
        keys = ("id", "batch", "group", "text", "image_path", "image_paths", "image_mode",
                "at_all", "send_at", "mentions")
        out = []
        for row in rows:
            item = dict(zip(keys, row))
            try:
                item["mentions"] = json.loads(item.get("mentions") or "[]")
            except (TypeError, ValueError):
                item["mentions"] = []
            item["image_paths"] = _parse_image_paths(
                item.get("image_paths"), item.get("image_path")
            )
            out.append(item)
        return out

    def mark(
        self,
        announce_id: int,
        status: str,
        *,
        error: str = "",
        sent_ts: float | None = None,
    ) -> None:
        try:
            with self._lock:
                self._db.execute(
                    "UPDATE announcements SET status=?, error=?, sent_ts=?"
                    " WHERE id=?",
                    (status, (error or "")[:500], sent_ts, int(announce_id)),
                )
                self._db.commit()
        except sqlite3.Error as exc:
            log.warning("公告状态写入失败：%s", exc)

    def cancel(self, announce_id: int) -> bool:
        try:
            with self._lock:
                cur = self._db.execute(
                    "UPDATE announcements SET status='cancelled'"
                    " WHERE id=? AND status='scheduled'",
                    (int(announce_id),),
                )
                self._db.commit()
            return cur.rowcount > 0
        except sqlite3.Error:
            return False

    def retry(self, announce_id: int) -> bool:
        """失败/取消的公告重新排到 30 秒后发送（可反复重试）。"""
        try:
            with self._lock:
                cur = self._db.execute(
                    "UPDATE announcements SET status='scheduled', send_at=?,"
                    " error='', sent_ts=NULL WHERE id=? AND status IN ('failed','cancelled')",
                    (time.time() + 30, int(announce_id)),
                )
                self._db.commit()
            return cur.rowcount > 0
        except sqlite3.Error:
            return False

    def at_all_used(self, group: str, since: float) -> bool:
        try:
            with self._lock:
                row = self._db.execute(
                    "SELECT 1 FROM announcements WHERE group_openid=? AND at_all=1"
                    " AND status='sent' AND sent_ts>=? LIMIT 1",
                    (group, since),
                ).fetchone()
            return bool(row)
        except sqlite3.Error:
            return False

    def recent(self, limit: int = 50) -> list[dict]:
        try:
            with self._lock:
                rows = self._db.execute(
                    "SELECT id, batch, created_ts, send_at, group_openid, text,"
                    " image_path, image_paths, image_mode, at_all, status, error, sent_ts,"
                    " operator, mentions"
                    " FROM announcements ORDER BY created_ts DESC LIMIT ?",
                    (max(1, min(200, limit)),),
                ).fetchall()
        except sqlite3.Error:
            return []
        keys = (
            "id", "batch", "created_ts", "send_at", "group", "text", "image_path",
            "image_paths", "image_mode", "at_all", "status", "error", "sent_ts",
            "operator", "mentions",
        )
        out = []
        for row in rows:
            item = dict(zip(keys, row))
            try:
                item["mentions"] = json.loads(item.get("mentions") or "[]")
            except (TypeError, ValueError):
                item["mentions"] = []
            item["image_paths"] = _parse_image_paths(
                item.get("image_paths"), item.get("image_path")
            )
            out.append(item)
        return out

    def stats(self) -> dict:
        try:
            with self._lock:
                rows = self._db.execute(
                    "SELECT status, COUNT(*) FROM announcements GROUP BY status"
                ).fetchall()
        except sqlite3.Error:
            return {}
        return {key: int(value) for key, value in rows}

    def prune(self) -> None:
        cutoff = time.time() - self.KEEP_DAYS * 86400
        try:
            with self._lock:
                self._db.execute(
                    "DELETE FROM announcements WHERE created_ts<? AND status<>'scheduled'",
                    (cutoff,),
                )
                count = self._db.execute(
                    "SELECT COUNT(*) FROM announcements"
                ).fetchone()[0]
                if count > self.MAX_ROWS:
                    self._db.execute(
                        "DELETE FROM announcements WHERE id IN ("
                        " SELECT id FROM announcements ORDER BY created_ts ASC LIMIT ?)",
                        (count - self.MAX_ROWS,),
                    )
                self._db.commit()
        except sqlite3.Error:
            pass

    def close(self) -> None:
        with self._lock:
            self._db.close()


class AnnouncementService:
    def __init__(
        self,
        config,
        store: AnnouncementStore,
        settings=None,
        http=None,
        put=None,
        delete=None,
    ):
        self.config = config
        self.store = store
        self.settings = settings
        self._http = http or self._post_json
        self._put = put or self._put_bytes
        self._delete = delete or self._delete_material_request
        self._token = ""
        self._token_exp = 0.0
        self._token_lock = threading.Lock()
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: threading.Thread | None = None
        self.image_dir = Path(config.state_dir) / "announce"
        self.image_dir.mkdir(parents=True, exist_ok=True)

    # -- HTTP ---------------------------------------------------------------

    @staticmethod
    def _post_json(url: str, payload: dict, headers: dict) -> tuple[int, dict]:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=25) as resp:
                raw = resp.read().decode("utf-8", "ignore")
                return resp.status, json.loads(raw or "{}")
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", "ignore")
            try:
                return exc.code, json.loads(raw or "{}")
            except ValueError:
                return exc.code, {"message": raw[:200]}
        except Exception as exc:
            return 0, {"message": str(exc)}

    def _put_bytes(self, url: str, data: bytes, content_type: str) -> str:
        """把图片二进制 PUT 到素材预签名地址，返回 ETag。"""
        req = urllib.request.Request(
            url,
            data=data,
            headers={"Content-Type": content_type},
            method="PUT",
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                if resp.status not in (200, 201, 204):
                    body = resp.read().decode("utf-8", "ignore")[:200]
                    raise RuntimeError(f"素材上传 PUT 失败：{resp.status} {body}")
                return str(resp.headers.get("ETag") or "").strip().strip('"')
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "ignore")[:200]
            raise RuntimeError(f"素材上传 PUT 失败：{exc.code} {body}") from exc
        except Exception as exc:
            raise RuntimeError(f"素材上传 PUT 失败：{exc}") from exc

    def _delete_material_request(self, image_id: str) -> bool:
        url = f"{API}/v2/media-images/{image_id}/delete"
        req = urllib.request.Request(url, headers=self._headers(), method="DELETE")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return 200 <= resp.status < 300
        except Exception:
            return False

    def _access_token(self) -> str:
        now = time.time()
        with self._token_lock:
            if self._token and now < self._token_exp - 60:
                return self._token
            code, data = self._http(
                TOKEN_URL,
                {"appId": self.config.appid, "clientSecret": self.config.secret},
                {"Content-Type": "application/json"},
            )
            token = str((data or {}).get("access_token") or "")
            if not token:
                raise RuntimeError(_err(data, code))
            self._token = token
            try:
                expires = int((data or {}).get("expires_in") or 7200)
            except (TypeError, ValueError):
                expires = 7200
            self._token_exp = now + max(300, expires)
            return token

    def _headers(self) -> dict:
        return {
            "Authorization": f"QQBot {self._access_token()}",
            "X-Union-Appid": self.config.appid,
            "Content-Type": "application/json",
        }

    # -- 发送 ---------------------------------------------------------------

    def upload_image(self, group: str, image_path: str) -> str:
        path = Path(image_path)
        try:
            blob = path.read_bytes()
        except OSError as exc:
            raise RuntimeError(f"图片读取失败：{exc}") from exc
        if len(blob) > MAX_IMAGE:
            raise RuntimeError("图片超过 4MB")
        payload = {
            "file_type": 1,
            "file_data": base64.b64encode(blob).decode("ascii"),
            "srv_send_msg": False,
        }
        code, data = self._http(
            f"{API}/v2/groups/{group}/files", payload, self._headers()
        )
        info = str((data or {}).get("file_info") or "")
        if code != 200 or not info:
            raise RuntimeError(f"图片上传失败：{_err(data, code)}")
        return info

    def upload_material(self, image_path: str) -> tuple[str, str, int, int]:
        """上传 Markdown 图片素材，返回 (image_id, qqbot-media://..., 展示宽, 展示高)。

        主动群发图文/多图同条走官方 qqbot-media 素材；发送后由调用方删除释放配额。
        """
        path = Path(image_path)
        try:
            blob = path.read_bytes()
        except OSError as exc:
            raise RuntimeError(f"图片读取失败：{exc}") from exc
        if not blob:
            raise RuntimeError("图片内容为空")
        if len(blob) > MATERIAL_MAX:
            raise RuntimeError("图片超过 10MB")
        if blob.startswith(b"\x89PNG\r\n\x1a\n"):
            ext, content_type = ".png", "image/png"
        elif blob.startswith(b"\xff\xd8\xff"):
            ext, content_type = ".jpg", "image/jpeg"
        else:
            raise RuntimeError("图片只支持 PNG/JPG")
        width, height = _markdown_image_size(blob)
        md5 = hashlib.md5(blob).hexdigest()
        sha1 = hashlib.sha1(blob).hexdigest()
        prepare_payload = {
            "file_name": f"meow-announce{ext}",
            "file_size": len(blob),
            "content_type": content_type,
            "md5": md5,
            "sha1": sha1,
        }
        code, data = self._http(
            f"{API}/v2/media-images/prepare", prepare_payload, self._headers()
        )
        upload_id = str((data or {}).get("upload_id") or "")
        presigned_url = str((data or {}).get("presigned_url") or "")
        if code != 200 or not upload_id or not presigned_url:
            raise RuntimeError(f"图片素材上传失败：{_err(data, code)}")
        etag = self._put(presigned_url, blob, content_type)
        complete_md5 = (etag or md5).strip('"').lower()
        if len(complete_md5) != 32:
            complete_md5 = md5
        code, data = self._http(
            f"{API}/v2/media-images/complete",
            {"upload_id": upload_id, "md5": complete_md5},
            self._headers(),
        )
        image_id = str((data or {}).get("image_id") or "")
        image_url = str((data or {}).get("url") or "")
        if code != 200 or not image_url:
            raise RuntimeError(f"图片素材上传失败：{_err(data, code)}")
        return image_id, image_url, width, height

    def delete_material(self, image_id: str) -> bool:
        iid = str(image_id or "").strip()
        if not iid:
            return False
        ok = False
        try:
            ok = bool(self._delete(iid))
        except Exception as exc:
            log.warning("回收素材失败 image_id=%s：%s", iid, exc)
            return False
        if not ok:
            log.warning("回收素材失败 image_id=%s", iid)
        return ok

    def send_text(
        self, group: str, content: str, mentions: list[str] | None = None
    ) -> tuple[bool, str]:
        """发文本；带 mentions 时必须走 markdown。

        实测（2026-12-14）：纯文本消息里的 `<@openid>` / `<qqbot-at-user>` 都只显示
        原文，只有 markdown 消息（msg_type=2）会渲染成真正的 @。
        """
        targets = _clean_mentions(mentions or [])
        if targets:
            tags = "".join(f'<qqbot-at-user id="{m}" /> ' for m in targets)
            payload = {"msg_type": 2, "markdown": {"content": tags + content}}
        else:
            payload = {"msg_type": 0, "content": content}
        code, data = self._http(
            f"{API}/v2/groups/{group}/messages", payload, self._headers()
        )
        if code == 200:
            return True, ""
        return False, _err(data, code)

    @staticmethod
    def _markdown_prefix(mentions: list[str] | None) -> str:
        targets = _clean_mentions(mentions or [])
        return "".join(f'<qqbot-at-user id="{m}" /> ' for m in targets)

    def send_markdown(self, group: str, content: str) -> tuple[bool, str]:
        code, data = self._http(
            f"{API}/v2/groups/{group}/messages",
            {"msg_type": 2, "markdown": {"content": content}},
            self._headers(),
        )
        if code == 200:
            return True, ""
        return False, _err(data, code)

    def send_image(
        self, group: str, file_info: str, content: str = ""
    ) -> tuple[bool, str]:
        # 原生富媒体：仅用于单张图片（无配文）和自动卡片图。
        # Markdown 内嵌 qqbot-media:// 图片必须带 `#宽px #高px`，否则手机端不显示。
        code, data = self._http(
            f"{API}/v2/groups/{group}/messages",
            {"msg_type": 7, "content": content or "", "media": {"file_info": file_info}},
            self._headers(),
        )
        if code == 200:
            return True, ""
        return False, _err(data, code)

    def _send_markdown_images(
        self,
        group: str,
        text: str,
        images: list[str],
        at_all: bool,
        mentions: list[str] | None,
    ) -> tuple[bool, str]:
        """把正文 + 引用的单张/多张图片放进同一条 markdown，避免多图散落到多条消息。"""
        uploaded: list[tuple[str, str, int, int]] = []
        try:
            for image_path in images:
                try:
                    image_id, media_url, width, height = self.upload_material(image_path)
                except RuntimeError as exc:
                    return False, str(exc)
                uploaded.append((image_id, media_url, width, height))
            parts: list[str] = []
            prefix = self._markdown_prefix(mentions)
            body = (AT_ALL if at_all else "") + text
            if prefix or body:
                parts.append(prefix + body)
            for i, (_, media_url, width, height) in enumerate(uploaded, 1):
                alt = "配图" if len(uploaded) == 1 else f"配图{i}"
                parts.append(f"![{alt} #{width}px #{height}px]({media_url})")
            ok, error = self.send_markdown(group, "\n\n".join(parts))
            if not ok:
                kind = "图文消息发送失败" if text else "图片发送失败"
                return False, f"{kind}：{error}"
            return True, ""
        finally:
            for image_id, *_ in uploaded:
                if image_id:
                    self.delete_material(image_id)

    def _send_native_images(
        self,
        group: str,
        images: list[str],
        caption: str = "",
        *,
        with_text: bool = False,
    ) -> tuple[bool, str]:
        """原生富媒体单图发送（多图走 markdown 同条；这里只应传入 1 张）。"""
        for idx, image_path in enumerate(images):
            try:
                info = self.upload_image(group, image_path)
            except RuntimeError as exc:
                if idx:
                    return False, f"已发送 {idx} 张，第 {idx + 1} 张图片上传失败：{exc}"
                return False, str(exc)
            ok, error = self.send_image(
                group, info, content=(caption if idx == 0 else "")
            )
            if not ok:
                if idx:
                    return False, f"已发送 {idx} 张，第 {idx + 1} 张图片发送失败：{error}"
                prefix = "图文消息发送失败" if with_text else "图片发送失败"
                return False, f"{prefix}：{error}"
        return True, ""

    def send_one(self, row: dict) -> tuple[bool, str]:
        group = row["group"]
        text = (row.get("text") or "").strip()
        images = _parse_image_paths(
            row.get("image_paths"), row.get("image_path") or ""
        )
        image_mode = str(row.get("image_mode") or "")
        at_all = bool(row.get("at_all"))
        mentions = _clean_mentions(row.get("mentions") or [])
        if len(images) > MAX_IMAGES:
            return False, f"图片最多 {MAX_IMAGES} 张"
        if at_all and not text:
            return False, "@全体成员需要同时提供文字内容"
        if at_all and self.store.at_all_used(group, _day_start()):
            return False, "今天这个群的 @全体成员 已经用过了"
        if mentions and not text:
            return False, "@群成员需要同时提供文字内容"
        if not text and not images:
            return False, "内容为空"
        sent_any = False
        if images:
            # 上传图片：正文和单张/多张图合并成一条带尺寸的 markdown（手机/电脑都能渲染，
            # 多图也不会跳出消息外）；仅单张无配文、自动卡片图仍走原生富媒体。
            if image_mode != "card" and (text or len(images) > 1):
                return self._send_markdown_images(
                    group, text, images, at_all, mentions
                )
            target_images = images[:1] if image_mode == "card" else images
            ok, error = self._send_native_images(group, target_images)
            if not ok:
                return False, error
            sent_any = True
            if image_mode != "card":
                return True, ""
        # 自动卡片图正文已画进图里：没有 @ 时不再发文字；要 @ 全体/@成员 时单独发一条
        need_text = bool(text) and not (
            image_mode == "card" and not at_all and not mentions
        )
        if need_text:
            content = (AT_ALL if at_all else "") + text
            if image_mode == "card":
                content = (AT_ALL if at_all else "") + "见上图"
            ok, error = self.send_text(group, content, mentions=mentions)
            if not ok:
                return False, ("图片已发，" if sent_any else "") + f"文字发送失败：{error}"
            sent_any = True
        return (True, "") if sent_any else (False, "内容为空")

    # -- 队列 / 定时 --------------------------------------------------------

    def enqueue(
        self,
        *,
        groups: list[str],
        text: str,
        image_path: str = "",
        image_paths: list[str] | None = None,
        image_mode: str = "",
        at_all: bool = False,
        send_at: float | None = None,
        operator: str = "",
        mentions: dict[str, list[str]] | None = None,
    ) -> tuple[str, list[int]]:
        batch = f"{int(time.time())}-{uuid.uuid4().hex[:8]}"
        when = time.time() + 1 if send_at is None else float(send_at)
        ids = self.store.create_batch(
            batch=batch,
            send_at=when,
            groups=groups,
            text=text,
            image_path=image_path,
            image_paths=image_paths,
            at_all=at_all,
            operator=operator,
            image_mode=image_mode,
            mentions=mentions,
        )
        self.wake()
        return batch, ids

    def run_once(self, now: float | None = None) -> int:
        rows = self.store.due(time.time() if now is None else now)
        count = 0
        for row in rows:
            self.store.mark(row["id"], "sending")
            try:
                ok, error = self.send_one(row)
            except Exception as exc:
                ok, error = False, f"{type(exc).__name__}: {exc}"
            self.store.mark(
                row["id"],
                "sent" if ok else "failed",
                error=error,
                sent_ts=time.time() if ok else None,
            )
            log.info(
                "公告发送 group=%s ok=%s error=%s", row["group"][-6:], ok, error or "-"
            )
            count += 1
            time.sleep(0.8)
        if count:
            self.store.prune()
        return count

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._loop, name="announce-sender", daemon=True
        )
        self._thread.start()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.run_once()
            except Exception:
                log.exception("公告发送循环异常")
            self._wake.wait(5)
            self._wake.clear()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def wake(self) -> None:
        self._wake.set()

    # -- 图片/卡片 ----------------------------------------------------------

    def save_upload(self, data: bytes, filename: str = "") -> Path:
        if not data:
            raise ValueError("空文件")
        if len(data) > MAX_IMAGE:
            raise ValueError("图片超过 4MB")
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            ext = ".png"
        elif data.startswith(b"\xff\xd8\xff"):
            ext = ".jpg"
        else:
            raise ValueError("只支持 PNG/JPG")
        digest = hashlib.sha1(data).hexdigest()[:16]
        path = self.image_dir / f"{digest}{ext}"
        path.write_bytes(data)
        return path

    def render_card(self, text: str) -> Path:
        png = render.render_png(
            text,
            font_path=getattr(self.config, "card_font", ""),
            mono_path=getattr(self.config, "card_mono", ""),
            icon_path=getattr(self.config, "card_icon", ""),
            footer_note="",
        )
        digest = hashlib.sha1(png).hexdigest()[:16]
        path = self.image_dir / f"card-{digest}.png"
        path.write_bytes(png)
        return path

    # -- 查询 ---------------------------------------------------------------

    def recent(self, limit: int = 50) -> list[dict]:
        return self.store.recent(limit)

    def stats(self) -> dict:
        return self.store.stats()

    def cancel(self, announce_id: int) -> bool:
        return self.store.cancel(announce_id)
