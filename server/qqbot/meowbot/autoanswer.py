"""非 @ 自动答疑：判定 → 延迟观察 → 置信度闸门 → 被动回复。

为什么是这套顺序（而不是看到问号就答）：
  · 群里大量消息是在互相说话，误触发一次比漏答十次更伤；
  · QQ 不提供“按 id 取历史消息”，只能靠延迟窗口观察“有没有人接话”；
  · 非 @ 消息的 msg_id 实测可以被动回复（2026-12-09，返回 200），
    所以自动答不消耗主动消息额度，也不需要群主开“允许主动发言”。

模式：
  off    关闭（默认）
  shadow 全跑判定，只记录“会答/不答 + 原因”，不发消息（灰度用）
  on     真发，受冷却/日限/全局每分钟/夜间静默约束
"""

from __future__ import annotations

import asyncio
import json
import logging
import random
import re
import sqlite3
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import intents, llm, media
from .payload import msg_idx, reference

log = logging.getLogger("meowbot.autoanswer")

# 处理中排队的消息最多等这么久；当前候选耗时过长时旧消息不再重放，避免答非所问。
DEFERRED_MAX_AGE = 60.0

QUESTION_WORDS = (
    "怎么", "如何", "为什么", "为啥", "哪", "能不能", "可以吗", "有没有", "是不是",
    "求助", "请问", "大佬", "有人知道", "求问", "咋办", "咋整", "怎么办",
)
FAULT_WORDS = (
    "报错", "错误", "失败", "打不开", "播不了", "不能播", "播放不了", "黑屏", "闪退",
    "崩溃", "卡住", "卡死", "没声音", "连不上", "连不了", "登录不上", "导入失败",
    "安装失败", "不显示", "搜不到", "加载不出", "没反应", "花屏", "缓冲",
)
# 陈述式故障：没有问号/疑问词，但确实是报故障（“手机端可以用，电脑端不行”）。
SYMPTOM_WORDS = FAULT_WORDS + (
    "不行", "不能用", "用不了", "不可用", "不生效", "没生效", "不正常", "有问题",
    # 源/配置读取类故障（群友常写成陈述句：“只有备用2能读取”“源站也不能读取”）
    "不能读取", "读取不了", "读不了", "读不到", "读取失败", "无法读取", "不能获取",
    "获取不了", "拿不到", "无法打开", "打不开", "解析失败", "不是JSON", "不是json",
    "不是 JSON", "返回HTML", "返回html", "返回 HTML", "不兼容", "兼容不了", "跳转",
)
PLATFORM_WORDS = (
    "手机", "手机端", "电脑", "电脑端", "pc", "nas", "tv", "电视", "电视端",
    "docker", "容器", "安卓", "ios", "mac", "windows",
)
PRODUCT_WORDS = (
    "猫窝", "meow", "tv", "片库", "转码", "源包", "弹幕", "遥控器", "导入", "安装",
    "配置", "设置", "更新", "升级", "备份", "webdav", "docker", "飞牛", "nas",
    "ios", "安卓", "mac", "windows", "播放器", "直播", "缓存", "字幕", "画质",
    "登录", "连接", "搜索", "接口", "插件", "python", "node",
    "源", "软件", "版本", "线路", "片源", "资源", "报错", "app", "客户端",
    "源站", "源地址", "源仓", "聚合源", "配置地址", "肥猫", "主地址", "备用",
    "多仓", "单仓", "壳", "脚本",
)
CHAT_WORDS = (
    "哈哈", "hhh", "草", "666", "牛", "收到", "谢谢", "感谢", "辛苦了", "晚安",
    "早安", "在吗", "好的", "可以", "行", "对", "是的", "确实", "+1", "支持", "顶",
)
SOLVED_WORDS = (
    "解决了", "好了", "可以了", "已解决", "搞定", "弄好了", "没事了", "ok了",
    "OK了", "谢谢", "找到了", "恢复了",
)
# 模型不可用时，引擎的确定性降级文案也会以「模型暂时不可用」开头，但后面可能带着
# 手册答案或已查到的文档证据；只过滤纯「稍后再试」兜底，避免把有用降级答静默吞掉。
HEDGE_WORDS = (
    "没找到", "没有找到", "不确定", "无法确定", "不太清楚", "建议咨询",
    "文档没写", "文档里没", "无法回答", "稍后再试",
)
INSTRUCTION_TAIL = re.compile(r"(一下|看看|试试|试试看)$")
# 语义门卫不确定时的兜底：仅当消息像追问且上下文里有机器人刚发的消息，才补一句引导。
_FOLLOWUP_HINT_RE = re.compile(
    r"(怎么|咋|如何|为什么|为啥|什么|啥|哪|谁|能不能|可不可以|可以吗|"
    r"行不行|是不是|有没有|吗|呢|？|\?)"
)
_BOT_CONTEXT_RE = re.compile(r"(?:^|\n)- \d{1,2}:\d{2} MeowBot：")
CLARIFY_TEXT = (
    "你是在问刚才 Meow 相关的内容吗？可以说下具体想了解哪一步"
    "（比如更新、安装或某个功能），或者直接 @我，我按你的端帮你查。"
)

_EMOJI_TAG_RE = re.compile(r"</?(?:face(?:Type|Id)?|emoji|sticker)[^>]*>", re.I)
_TEXT_RE = re.compile(r"[\u4e00-\u9fffA-Za-z0-9]")


def _clean(text) -> str:
    # @ 提及和 QQ 表情/贴纸标签不进问题文本，也避免表情标签被当成正文长度。
    raw = re.sub(r"<@[^>]+>", " ", str(text or ""))
    raw = _EMOJI_TAG_RE.sub(" ", raw)
    return " ".join(raw.replace("\u3000", " ").split())


def _has_text(text: str) -> bool:
    """清洗后是否还有真正的文字（纯表情、贴纸、标点不算）。"""
    return bool(_TEXT_RE.search(text or ""))


_GREETING_ONLY_RE = re.compile(
    r"^(?:大?哥|大佬|兄弟|老哥|在吗|在么|在不在|你好|您好|hi|hello|谢谢|感谢|多谢|"
    r"收到|好的|好|行|可以|是的|对|ok|嗯+|哦+|哈+|啊+|咋|啥)(?:[的了呀啊呢哈么嘛～~!！。.,，?？]+)?$",
    re.I,
)


def _is_substantive_reply(text: str) -> bool:
    """去掉 @ 后是否是可当“接话/回答”的实质文字，而不是纯寒暄或标点。"""
    t = str(text or "").strip()
    if not _has_text(t):
        return False
    compact = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]+", "", t)
    if not compact:
        return False
    if _GREETING_ONLY_RE.match(compact):
        return False
    return True


def _reply_to_candidate(data, candidate: Candidate) -> bool:
    """这条消息是否引用了待回答的那条提问（兼容 message_id 与 msg_idx 两种形状）。"""
    ref_id, ref_idx = reference(data)
    if ref_id and ref_id == candidate.mid:
        return True
    if ref_idx:
        idx = msg_idx(candidate.raw)
        if idx and ref_idx == idx:
            return True
    return False


_ONLY_WORKS_RE = re.compile(r"只有.{1,40}(?:能|可以|可用|正常)")
_NEGATIVE_RE = re.compile(
    r"(不能|无法|没法|用不了|打不开|读不了|读取不了|读不到|获取不了|拿不到|"
    r"不行|失败|报错|异常|有问题|没反应|不显示|不兼容)"
)


def _symptom_report(text: str) -> bool:
    """陈述式故障：有故障/否定信号 + 平台/产品词，即使没有问号也当提问。

    群友报障常是陈述句，例如“只有肥猫备用2能读取”“源站也不能读取配置地址了”。
    """
    t = _clean(text)
    lowered = t.lower()
    has_topic = (
        any(word in lowered for word in PLATFORM_WORDS)
        or any(word in lowered for word in PRODUCT_WORDS)
    )
    if len(t) < 6 or not has_topic:
        return False
    if any(word in t for word in SYMPTOM_WORDS):
        return True
    if _ONLY_WORKS_RE.search(t):
        return True
    return bool(_NEGATIVE_RE.search(t) and len(t) >= 8)


def _norm(text: str) -> str:
    out = re.sub(r"\s+", "", (text or "").lower())
    out = re.sub(r"[^\w\u4e00-\u9fff]+", "", out)
    return out[:120]


def _day_start() -> float:
    return time.mktime(time.localtime()[:3] + (0, 0, 0, 0, 0, -1))


def is_question(text: str, allow_generic: bool = False) -> tuple[bool, str]:
    """返回 (是否像在问问题, 原因)。原因用于 shadow 期调阈值。"""
    t = _clean(text)
    if not t or not re.search(r"[\u4e00-\u9fffA-Za-z0-9]", t):
        return False, "no_text"
    has_mark = "?" in t or "？" in t
    has_q = has_mark or any(word in t for word in QUESTION_WORDS)
    if allow_generic:
        # @管理员的问题不要求产品词，也不卡长度（“这个怎么弄”也算），交给检索置信度兜底
        if has_q:
            return True, "ok"
        if _symptom_report(t):
            return True, "symptom_report"
        return False, "no_question"
    if len(t) < 6:
        return False, "too_short"
    if not has_q:
        # “手机端可以用，电脑端不行”没有问号，但确实是故障描述。
        if _symptom_report(t):
            return True, "symptom_report"
        return False, "no_question"
    lowered = t.lower()
    has_topic = any(word in lowered for word in PRODUCT_WORDS) or any(
        word in t for word in FAULT_WORDS
    )
    if not has_topic:
        return False, "no_topic"
    if not has_mark and (
        INSTRUCTION_TAIL.search(t) or "看看有没有" in t or "看一下有没有" in t
    ) and not any(word in t for word in ("怎么", "如何", "为什么", "请问", "能不能")):
        return False, "instruction"
    if any(word in t for word in CHAT_WORDS) and len(t) < 12 and not has_mark:
        return False, "chat"
    return True, "ok"


def mentioned_members(data) -> set[str]:
    """消息里 @ 了谁（排除 @bot 与 @全体）。"""
    out: set[str] = set()
    for item in (data or {}).get("mentions") or []:
        if not isinstance(item, dict) or item.get("is_you"):
            continue
        if str(item.get("scope") or "") == "all":
            continue
        for key in ("member_openid", "id"):
            value = str(item.get(key) or "")
            if value:
                out.add(value)
    for value in re.findall(r"<@([^>]+)>", str((data or {}).get("content") or "")):
        if value and value != "all":
            out.add(value)
    return out


def in_quiet(spec: str, now: time.struct_time | None = None) -> bool:
    match = re.match(r"^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$", str(spec or "").strip())
    if not match:
        return False
    current = now or time.localtime()
    cur = current.tm_hour * 60 + current.tm_min
    start = int(match.group(1)) * 60 + int(match.group(2))
    end = int(match.group(3)) * 60 + int(match.group(4))
    if start == end:
        return False
    return start <= cur < end if start < end else (cur >= start or cur < end)


def _limit(text: str, limit: int) -> str:
    text = text or ""
    if len(text) <= limit:
        return text
    idx = text.rfind("参考：")
    if idx > 0:
        ref = text[idx:].strip()
        body = text[:idx].rstrip()
        if len(ref) + 40 < limit:
            return body[: max(0, limit - len(ref) - 20)].rstrip() + "…\n\n" + ref
    return text[:limit].rstrip() + "…"


_NEW_QUESTION_RE = re.compile(
    r"(怎么|如何|为什么|为啥|能不能|可不可以|是否|有没有|在哪|哪个|报错|失败|打不开|播不了)"
)


def _pending_is_new_question(text: str) -> bool:
    """短回复（tv/飞牛/地址/报错片段）算补充；够长且像完整问句才算新问题。"""
    t = (text or "").strip()
    if len(t) < 60:
        return False
    return bool(_NEW_QUESTION_RE.search(t))


@dataclass
class Candidate:
    group: str
    mid: str
    user: str
    content: str
    raw: dict
    admin: bool = False
    delay: int = 45
    attachments: list = field(default_factory=list)
    # 来自群缓存、但属于他人发送的图片：使用前需做与当前提问的关联判定。
    context_attachments: list = field(default_factory=list)
    created: float = field(default_factory=time.time)
    task: asyncio.Task | None = None
    followup: bool = False
    processing: bool = False
    sending: bool = False
    rate_token: int | None = None


class AutoDecisionStore:
    """自动答决策流水：候选/取消/影子/实答/跳过，全部落 SQLite。"""

    KEEP_DAYS = 7
    MAX_ROWS = 3000

    def __init__(self, path: Path | str):
        self._lock = threading.Lock()
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, timeout=10)
        self._db.executescript(
            """
            CREATE TABLE IF NOT EXISTS auto_decisions (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                ts           REAL NOT NULL,
                group_openid TEXT NOT NULL DEFAULT '',
                user_openid  TEXT NOT NULL DEFAULT '',
                question     TEXT NOT NULL DEFAULT '',
                norm         TEXT NOT NULL DEFAULT '',
                action       TEXT NOT NULL DEFAULT '',
                reason       TEXT NOT NULL DEFAULT '',
                top          TEXT NOT NULL DEFAULT '',
                score        REAL NOT NULL DEFAULT 0,
                hits         INTEGER NOT NULL DEFAULT 0,
                docs         INTEGER NOT NULL DEFAULT 0,
                delay        INTEGER NOT NULL DEFAULT 0,
                admin        INTEGER NOT NULL DEFAULT 0,
                note         TEXT NOT NULL DEFAULT '',
                answer       TEXT NOT NULL DEFAULT '',
                reply_id     TEXT NOT NULL DEFAULT '',
                delivery     TEXT NOT NULL DEFAULT '',
                card_path    TEXT NOT NULL DEFAULT '',
                interaction_id INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_auto_ts ON auto_decisions(ts);
            CREATE INDEX IF NOT EXISTS idx_auto_norm ON auto_decisions(group_openid, norm, ts);
            CREATE INDEX IF NOT EXISTS idx_auto_group ON auto_decisions(group_openid, ts);
            CREATE TABLE IF NOT EXISTS auto_pending (
                group_openid TEXT NOT NULL,
                message_id TEXT NOT NULL,
                user_openid TEXT NOT NULL,
                content TEXT NOT NULL,
                raw_json TEXT NOT NULL DEFAULT '{}',
                admin INTEGER NOT NULL DEFAULT 0,
                delay REAL NOT NULL DEFAULT 0,
                attachments_json TEXT NOT NULL DEFAULT '[]',
                context_attachments_json TEXT NOT NULL DEFAULT '[]',
                created_ts REAL NOT NULL,
                followup INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(group_openid, message_id)
            );
            CREATE INDEX IF NOT EXISTS idx_auto_pending_created ON auto_pending(created_ts);
            """
        )
        self._db.commit()
        # 老库补列：详情抽屉需要回答全文与回复 id
        for ddl in (
            "ALTER TABLE auto_decisions ADD COLUMN answer TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE auto_decisions ADD COLUMN reply_id TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE auto_decisions ADD COLUMN delivery TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE auto_decisions ADD COLUMN card_path TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE auto_decisions ADD COLUMN interaction_id INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE auto_pending ADD COLUMN context_attachments_json TEXT NOT NULL DEFAULT '[]'",
        ):
            try:
                self._db.execute(ddl)
                self._db.commit()
            except sqlite3.Error:
                pass

    def record(
        self,
        *,
        group: str,
        user: str,
        question: str,
        action: str,
        reason: str = "",
        top: str = "",
        score: float = 0.0,
        hits: int = 0,
        docs: int = 0,
        delay: int = 0,
        admin: bool = False,
        note: str = "",
        norm: str = "",
        answer: str = "",
        reply_id: str = "",
        delivery: str = "",
        card_path: str = "",
        interaction_id: int = 0,
    ) -> None:
        try:
            with self._lock:
                self._db.execute(
                    "INSERT INTO auto_decisions(ts, group_openid, user_openid, question, norm,"
                    " action, reason, top, score, hits, docs, delay, admin, note,"
                    " answer, reply_id, delivery, card_path, interaction_id)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        time.time(), group or "", user or "", (question or "")[:1000],
                        norm or _norm(question), action or "", reason or "", top or "",
                        float(score or 0), int(hits or 0), int(docs or 0),
                        int(delay or 0), 1 if admin else 0, (note or "")[:600],
                        (answer or "")[:2000], reply_id or "", delivery or "",
                        card_path or "", int(interaction_id or 0),
                    ),
                )
                self._db.commit()
                if self._db.total_changes % 64 == 0:
                    self._prune()
        except sqlite3.Error as exc:
            log.warning("自动答决策入库失败：%s", exc)

    def _prune(self) -> None:
        cutoff = time.time() - self.KEEP_DAYS * 86400
        self._db.execute("DELETE FROM auto_decisions WHERE ts < ?", (cutoff,))
        count = self._db.execute("SELECT COUNT(*) FROM auto_decisions").fetchone()[0]
        if count > self.MAX_ROWS:
            self._db.execute(
                "DELETE FROM auto_decisions WHERE id IN ("
                " SELECT id FROM auto_decisions ORDER BY ts ASC LIMIT ?)",
                (count - self.MAX_ROWS,),
            )
        self._db.commit()

    def save_pending(
        self,
        *,
        group: str,
        mid: str,
        user: str,
        content: str,
        raw: dict,
        admin: bool = False,
        delay: float = 0.0,
        attachments=(),
        context_attachments=(),
        created: float = 0.0,
        followup: bool = False,
    ) -> None:
        if not group or not mid or not user:
            return
        try:
            raw_json = json.dumps(raw or {}, ensure_ascii=False)
            attachments_json = json.dumps(list(attachments or ()), ensure_ascii=False)
            context_attachments_json = json.dumps(
                list(context_attachments or ()), ensure_ascii=False
            )
        except (TypeError, ValueError):
            raw_json, attachments_json, context_attachments_json = "{}", "[]", "[]"
        try:
            with self._lock:
                self._db.execute(
                    "INSERT OR REPLACE INTO auto_pending(group_openid, message_id, user_openid,"
                    " content, raw_json, admin, delay, attachments_json,"
                    " context_attachments_json, created_ts, followup)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        group, mid, user, (content or "")[:4000], raw_json,
                        1 if admin else 0, float(delay or 0), attachments_json,
                        context_attachments_json,
                        float(created or time.time()), 1 if followup else 0,
                    ),
                )
                self._db.commit()
        except sqlite3.Error as exc:
            log.warning("自动答待处理候选落盘失败：%s", exc)

    def delete_pending(self, group: str, mid: str) -> None:
        if not group or not mid:
            return
        try:
            with self._lock:
                self._db.execute(
                    "DELETE FROM auto_pending WHERE group_openid=? AND message_id=?",
                    (group, mid),
                )
                self._db.commit()
        except sqlite3.Error:
            pass

    def load_pending(self, max_age: float = 600.0, now: float | None = None) -> list[dict]:
        ts = time.time() if now is None else float(now)
        cutoff = ts - max(30.0, float(max_age or 600.0))
        try:
            with self._lock:
                rows = self._db.execute(
                    "SELECT group_openid, message_id, user_openid, content, raw_json,"
                    " admin, delay, attachments_json, created_ts, followup,"
                    " context_attachments_json"
                    " FROM auto_pending WHERE created_ts>=? ORDER BY created_ts DESC",
                    (cutoff,),
                ).fetchall()
                self._db.execute("DELETE FROM auto_pending WHERE created_ts<?", (cutoff,))
                self._db.commit()
        except sqlite3.Error:
            return []
        out: list[dict] = []
        for row in rows:
            try:
                raw = json.loads(row[4] or "{}")
                attachments = json.loads(row[7] or "[]")
                context_attachments = json.loads(row[10] or "[]")
            except (TypeError, ValueError):
                raw, attachments, context_attachments = {}, [], []
            if not isinstance(raw, dict):
                raw = {}
            if not isinstance(attachments, list):
                attachments = []
            if not isinstance(context_attachments, list):
                context_attachments = []
            out.append({
                "group": row[0],
                "mid": row[1],
                "user": row[2],
                "content": row[3] or "",
                "raw": raw,
                "admin": bool(row[5]),
                "delay": float(row[6] or 0),
                "attachments": attachments,
                "context_attachments": context_attachments,
                "created": float(row[8] or 0),
                "followup": bool(row[9]),
            })
        return out

    def has_recent(self, group: str, norm: str, since: float) -> bool:
        if not norm:
            return False
        try:
            with self._lock:
                row = self._db.execute(
                    "SELECT 1 FROM auto_decisions WHERE group_openid=? AND norm=?"
                    " AND action IN ('sent','shadow') AND reason!='ask_user'"
                    " AND ts>=? LIMIT 1",
                    (group, norm, since),
                ).fetchone()
            return bool(row)
        except sqlite3.Error:
            return False

    def has_norm(self, group: str, norm: str, since: float) -> bool:
        if not norm:
            return False
        try:
            with self._lock:
                row = self._db.execute(
                    "SELECT 1 FROM auto_decisions WHERE group_openid=? AND norm=? AND ts>=?"
                    " LIMIT 1",
                    (group, norm, since),
                ).fetchone()
            return bool(row)
        except sqlite3.Error:
            return False

    def count_action(self, action: str, group: str = "", since: float = 0.0) -> int:
        sql = "SELECT COUNT(*) FROM auto_decisions WHERE action=? AND ts>=?"
        args: list = [action, since]
        if group:
            sql += " AND group_openid=?"
            args.append(group)
        try:
            with self._lock:
                row = self._db.execute(sql, args).fetchone()
            return int(row[0]) if row else 0
        except sqlite3.Error:
            return 0

    def last_action(self, action: str, group: str = "") -> float:
        sql = "SELECT MAX(ts) FROM auto_decisions WHERE action=?"
        args: list = [action]
        if group:
            sql += " AND group_openid=?"
            args.append(group)
        try:
            with self._lock:
                row = self._db.execute(sql, args).fetchone()
            return float(row[0]) if row and row[0] else 0.0
        except sqlite3.Error:
            return 0.0

    def count_sent(self, group: str = "", user: str = "", since: float = 0.0) -> int:
        # 自动答追问（ask_user）不算一次完整回答：不占日限/冷却，避免用户刚补充就被限流。
        sql = (
            "SELECT COUNT(*) FROM auto_decisions"
            " WHERE action='sent' AND reason!='ask_user' AND ts>=?"
        )
        args: list = [since]
        if group:
            sql += " AND group_openid=?"
            args.append(group)
        if user:
            sql += " AND user_openid=?"
            args.append(user)
        try:
            with self._lock:
                row = self._db.execute(sql, args).fetchone()
            return int(row[0]) if row else 0
        except sqlite3.Error:
            return 0

    def last_sent(self, group: str = "", user: str = "") -> float:
        sql = (
            "SELECT MAX(ts) FROM auto_decisions"
            " WHERE action='sent' AND reason!='ask_user'"
        )
        args: list = []
        if group:
            sql += " AND group_openid=?"
            args.append(group)
        if user:
            sql += " AND user_openid=?"
            args.append(user)
        try:
            with self._lock:
                row = self._db.execute(sql, args).fetchone()
            return float(row[0]) if row and row[0] else 0.0
        except sqlite3.Error:
            return 0.0

    def today_stats(self, group: str = "") -> dict:
        start = _day_start()
        sql = "SELECT action, COUNT(*) FROM auto_decisions WHERE ts>=?"
        args: list = [start]
        if group:
            sql += " AND group_openid=?"
            args.append(group)
        sql += " GROUP BY action"
        try:
            with self._lock:
                rows = self._db.execute(sql, args).fetchall()
        except sqlite3.Error:
            rows = []
        counts = dict(rows)
        return {
            "candidates": counts.get("candidate", 0),
            "total": sum(int(v or 0) for v in counts.values()),
            "sent": counts.get("sent", 0),
            "shadow": counts.get("shadow", 0),
            "cancelled": counts.get("cancelled", 0),
            "skipped": counts.get("skipped", 0),
            "blocked": counts.get("blocked", 0),
            "filtered": counts.get("filtered", 0),
            "welcome_sent": counts.get("welcome_sent", 0),
            "welcome_shadow": counts.get("welcome_shadow", 0),
        }

    def funnel(self, group: str = "", since: float = 0.0, until: float = 0.0) -> dict:
        """面板漏斗：候选 → 实答/影子/取消/拦截/跳过，以及跳过原因分布。"""
        sql = "SELECT action, COUNT(*) FROM auto_decisions WHERE ts>=?"
        args: list = [since]
        if until:
            sql += " AND ts<?"
            args.append(until)
        if group:
            sql += " AND group_openid=?"
            args.append(group)
        sql += " GROUP BY action"
        try:
            with self._lock:
                actions = dict(self._db.execute(sql, args).fetchall())
                rsql = (
                    "SELECT reason, COUNT(*) FROM auto_decisions"
                    " WHERE ts>=? AND action IN ('skipped','cancelled','blocked','filtered')"
                )
                rargs: list = [since]
                if until:
                    rsql += " AND ts<?"
                    rargs.append(until)
                if group:
                    rsql += " AND group_openid=?"
                    rargs.append(group)
                rsql += " GROUP BY reason ORDER BY COUNT(*) DESC"
                reasons = self._db.execute(rsql, rargs).fetchall()
        except sqlite3.Error:
            actions, reasons = {}, []
        return {
            "actions": {k: int(v) for k, v in actions.items()},
            "reasons": [{"reason": r[0], "count": int(r[1])} for r in reasons],
            "total": int(sum(actions.values())),
        }

    def recent(self, limit: int = 50, group: str = "", action: str = "", q: str = "") -> list[dict]:
        return self.query(limit=limit, group=group, action=action, q=q)

    def _where(self, group: str, action: str, q: str) -> tuple[str, list]:
        where: list[str] = []
        args: list = []
        if group:
            where.append("group_openid=?")
            args.append(group)
        if action:
            where.append("action=?")
            args.append(action)
        text = " ".join((q or "").split())
        if text:
            like = f"%{text}%"
            where.append("(question LIKE ? OR answer LIKE ? OR note LIKE ?)")
            args.extend([like, like, like])
        return (" WHERE " + " AND ".join(where)) if where else "", args

    def count(self, *, group: str = "", action: str = "", q: str = "") -> int:
        sql_where, args = self._where(group, action, q)
        try:
            with self._lock:
                row = self._db.execute(
                    "SELECT COUNT(*) FROM auto_decisions" + sql_where, args
                ).fetchone()
            return int(row[0]) if row else 0
        except sqlite3.Error:
            return 0

    def query(
        self,
        *,
        limit: int = 50,
        offset: int = 0,
        group: str = "",
        action: str = "",
        q: str = "",
    ) -> list[dict]:
        sql_where, args = self._where(group, action, q)
        sql = (
            "SELECT id, ts, group_openid, user_openid, question, action, reason, top,"
            " score, hits, docs, delay, admin, note, answer, reply_id, delivery,"
            " card_path, interaction_id FROM auto_decisions" + sql_where
        )
        sql += " ORDER BY ts DESC LIMIT ? OFFSET ?"
        args.extend([max(1, min(200, limit)), max(0, int(offset))])
        try:
            with self._lock:
                rows = self._db.execute(sql, args).fetchall()
        except sqlite3.Error:
            return []
        keys = (
            "id", "ts", "group", "user", "question", "action", "reason", "top",
            "score", "hits", "docs", "delay", "admin", "note", "answer", "reply_id",
            "delivery", "card_path", "interaction_id",
        )
        return [dict(zip(keys, row)) for row in rows]

    def get(self, decision_id: int) -> dict | None:
        try:
            with self._lock:
                row = self._db.execute(
                    "SELECT id, ts, group_openid, user_openid, question, action, reason, top,"
                    " score, hits, docs, delay, admin, note, answer, reply_id, delivery,"
                    " card_path, interaction_id FROM auto_decisions WHERE id=?",
                    (int(decision_id),),
                ).fetchone()
        except (sqlite3.Error, TypeError, ValueError):
            return None
        if not row:
            return None
        keys = (
            "id", "ts", "group", "user", "question", "action", "reason", "top",
            "score", "hits", "docs", "delay", "admin", "note", "answer", "reply_id",
            "delivery", "card_path", "interaction_id",
        )
        return dict(zip(keys, row))

    def close(self) -> None:
        with self._lock:
            self._db.close()


class AutoAnswerer:
    def __init__(
        self,
        config,
        settings,
        engine,
        decisions: AutoDecisionStore,
        *,
        interactions=None,
        feedback=None,
        status=None,
        images_store=None,
        diagnosis=None,
    ):
        self.config = config
        self.settings = settings
        self.engine = engine
        self.decisions = decisions
        self.interactions = interactions
        self.feedback = feedback
        self.status = status
        self.images_store = images_store
        # 与 @ 路径共用 DiagnosisStore：bot 主动追问后，下一条非 @ 补充也能接回原问题。
        self.diagnosis = diagnosis
        self._local_followups: dict[tuple[str, str], dict] = {}
        # 由 MeowClient 注入：async (raw, text, question, status) -> delivery
        self.sender = None
        # 由 MeowClient 注入：读取最近群消息上下文，供语义门卫判断陈述式报障
        self.context_provider = None
        self._gate_times: dict[str, list[float]] = {}
        self._pending: dict[str, Candidate] = {}
        # 同群处理中到达的最新一条消息，当前候选结束后再重放一次 consider。
        self._deferred: dict[str, tuple[float, dict]] = {}
        # 跨群全局每分钟限流的 in-flight 占位：从准入到本轮结束始终计入，避免多群并发突破上限。
        self._rate_seq = 0
        self._rate_slots: dict[int, float] = {}
        self._lock = threading.RLock()

    # -- 观察与取消 ---------------------------------------------------------

    def observe(self, group: str, data: dict) -> None:
        """每条群消息都过一遍：延迟窗口内只有真人实质接话才取消。"""
        with self._lock:
            candidate = self._pending.get(group)
        if not candidate:
            return
        mid = str((data or {}).get("id") or "")
        if mid and mid == candidate.mid:
            return
        author = str(((data or {}).get("author") or {}).get("member_openid") or "")
        if author == "bot":
            return
        text = _clean((data or {}).get("content"))
        # 提问者又 @bot：即使只发了 @ 也要取消等待，让 @ 问答路径接手。
        for item in (data or {}).get("mentions") or []:
            if isinstance(item, dict) and item.get("is_you") and author == candidate.user:
                self._cancel(group, "bot_mentioned")
                return
        # 纯表情 / 贴纸 / 标点不算“有人接话”，避免 👍 之类误打断。
        if not _has_text(text):
            return
        replies_candidate = _reply_to_candidate(data, candidate)
        mentions = mentioned_members(data)
        mentions_candidate = candidate.user in mentions
        if author and self.settings.is_privileged(group, author):
            if replies_candidate:
                self._cancel(group, "admin_replied")
                return
            ref_id, ref_idx = reference(data)
            # 管理员在回复别人（@ 了其他人或引用了别的消息）时，不能当成接管了当前候选。
            addressed_elsewhere = bool(mentions - {candidate.user}) or bool(ref_id or ref_idx)
            if addressed_elsewhere:
                return
            if _is_substantive_reply(text):
                self._cancel(group, "admin_replied")
            return
        if replies_candidate:
            self._cancel(group, "someone_replied")
            return
        # 顺带 @ 提问者寒暄（如“<@妙手> 大哥”）不算有人接话；要有实质文字才算回答。
        if mentions_candidate and _is_substantive_reply(text):
            self._cancel(group, "someone_replied")
            return
        if author == candidate.user and any(word in text for word in SOLVED_WORDS):
            self._cancel(group, "solved")
            return

    def _session_key(self, group: str, user: str) -> str:
        # 与 @ 问答共用同一会话策略：member/ member_context 按人，group 全群共享；auto 只读不写。
        fn = getattr(self.engine, "session_key_for", None)
        if callable(fn):
            try:
                return fn(group, user)
            except Exception:
                pass
        return f"{group}:{user}"

    def _followup_ttl(self, group: str) -> int:
        try:
            value = int(
                self.settings.value("followup_ttl", group)
                or getattr(self.config, "followup_ttl", 600)
            )
            return max(30, value)
        except Exception:
            return 600

    def _pending_followup(self, group: str, user: str) -> dict | None:
        if not group or not user:
            return None
        ttl = self._followup_ttl(group)
        if self.diagnosis is not None:
            try:
                self.diagnosis.ttl = ttl
                return self.diagnosis.get(group, user)
            except Exception:
                log.debug("读取待补充失败", exc_info=True)
                return None
        now = time.time()
        item = self._local_followups.get((group, user))
        if not item:
            return None
        if now - float(item.get("updated_ts") or 0) > ttl:
            self._local_followups.pop((group, user), None)
            return None
        return item

    def _set_followup(
        self, group: str, user: str, topic: str, question: str, missing: str = ""
    ) -> None:
        if not group or not user:
            return
        if self.diagnosis is not None:
            try:
                self.diagnosis.ttl = self._followup_ttl(group)
                self.diagnosis.set(group, user, topic or "", question or "", missing or "")
            except Exception:
                log.warning("写入待补充失败", exc_info=True)
            return
        now = time.time()
        self._local_followups[(group, user)] = {
            "topic": topic or "",
            "question": question or "",
            "missing": missing or "",
            "created_ts": now,
            "updated_ts": now,
        }

    def _clear_followup(self, group: str, user: str) -> None:
        if not group or not user:
            return
        if self.diagnosis is not None:
            try:
                self.diagnosis.clear(group, user)
            except Exception:
                log.debug("清除待补充失败", exc_info=True)
            return
        self._local_followups.pop((group, user), None)

    def _persist_pending(self, candidate: Candidate) -> None:
        fn = getattr(self.decisions, "save_pending", None)
        if not callable(fn):
            return
        try:
            fn(
                group=candidate.group,
                mid=candidate.mid,
                user=candidate.user,
                content=candidate.content,
                raw=candidate.raw,
                admin=candidate.admin,
                delay=candidate.delay,
                attachments=candidate.attachments,
                context_attachments=candidate.context_attachments,
                created=candidate.created,
                followup=candidate.followup,
            )
        except Exception:
            log.debug("自动答待处理候选落盘异常", exc_info=True)

    def _drop_pending(self, candidate: Candidate) -> None:
        fn = getattr(self.decisions, "delete_pending", None)
        if not callable(fn):
            return
        try:
            fn(candidate.group, candidate.mid)
        except Exception:
            log.debug("自动答待处理候选清理异常", exc_info=True)

    def resume_pending(self, max_age: float = 600.0) -> int:
        """网关重启后恢复未过期的延迟候选（限同一群最新一条）。"""
        fn = getattr(self.decisions, "load_pending", None)
        if not callable(fn):
            return 0
        try:
            rows = fn(max_age=max_age)
        except Exception:
            log.debug("读取自动答待处理候选失败", exc_info=True)
            return 0
        if not rows:
            return 0
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return 0
        now = time.time()
        restored = 0
        for row in rows:
            group = str(row.get("group") or "")
            mid = str(row.get("mid") or "")
            user = str(row.get("user") or "")
            if not group or not mid or not user:
                continue
            with self._lock:
                existing = self._pending.get(group)
                if existing is not None:
                    task = existing.task
                    task_loop = task.get_loop() if task is not None else None
                    # 旧网关事件循环关闭后残留的候选对象可覆盖；当前循环真正在跑的保留。
                    if task is not None and task_loop is loop and not task.done():
                        continue
                    self._pending.pop(group, None)
                created = float(row.get("created") or now)
                remaining = max(0.0, float(row.get("delay") or 0) - (now - created))
                candidate = Candidate(
                    group=group,
                    mid=mid,
                    user=user,
                    content=str(row.get("content") or ""),
                    raw=dict(row.get("raw") or {}),
                    admin=bool(row.get("admin")),
                    delay=int(round(remaining)),
                    attachments=list(row.get("attachments") or [])[:4],
                    context_attachments=list(row.get("context_attachments") or [])[:4],
                    created=created,
                    followup=bool(row.get("followup")),
                )
                self._pending[group] = candidate
            # 落盘行保留到本轮真正结束：处理期间进程退出仍可恢复；
            # 内存里已有同一事件循环的任务时上面的 existing 检查会跳过，不会重复恢复。
            candidate.task = loop.create_task(self._run(candidate))
            restored += 1
        return restored

    def _cancel(self, group: str, reason: str) -> None:
        with self._lock:
            candidate = self._pending.get(group)
            if candidate is not None and candidate.sending:
                # 已经进入发送阶段，取消会中断分段发送并让 outbox 重试造成重复消息；让本轮发完。
                log.info("自动答发送中，忽略取消 group=%s reason=%s", group, reason)
                return
            candidate = self._pending.pop(group, None)
            # 人工接管/取消本轮时，不再重放处理期间排队的旧消息，避免抢话。
            self._deferred.pop(group, None)
        if not candidate:
            return
        if candidate.task:
            candidate.task.cancel()
        self._drop_pending(candidate)
        self.decisions.record(
            group=candidate.group,
            user=candidate.user,
            question=candidate.content,
            action="cancelled",
            reason=reason,
            delay=candidate.delay,
            admin=candidate.admin,
        )
        log.info("自动答取消 group=%s reason=%s", group, reason)

    def _promote_admin_candidate(
        self, candidate: Candidate, data: dict, extra_attachments=(),
    ) -> bool:
        """同一位群友已排了普通候选，随后又 @管理员：升级成管理员接管候选。"""
        with self._lock:
            if self._pending.get(candidate.group) is not candidate:
                return False
            if candidate.processing:
                return False
            if extra_attachments:
                candidate.attachments = (
                    list(candidate.attachments) + list(extra_attachments)
                )[:4]
            candidate.admin = True
            try:
                delay = int(self.settings.value("auto_admin_delay", candidate.group))
            except (TypeError, ValueError):
                delay = int(getattr(self.config, "auto_admin_delay", 90))
            candidate.delay = max(0, delay)
            candidate.created = time.time()
            if not candidate.raw:
                candidate.raw = dict(data or {})
            self._persist_pending(candidate)
        if candidate.task:
            candidate.task.cancel()
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            log.warning("管理员接管升级时没有事件循环，跳过 group=%s", candidate.group)
            return False
        candidate.task = loop.create_task(self._run(candidate))
        self.decisions.record(
            group=candidate.group,
            user=candidate.user,
            question=candidate.content,
            action="candidate",
            reason="admin_promoted",
            delay=candidate.delay,
            admin=True,
        )
        log.info(
            "自动答候选升级为管理员接管 group=%s delay=%s",
            candidate.group, candidate.delay,
        )
        return True

    # -- 候选判定 -----------------------------------------------------------

    def _group_enabled(self, group: str) -> bool:
        whitelist = str(self.settings.value("auto_groups") or "")
        if not whitelist:
            return True
        allowed = {
            item.strip()
            for item in whitelist.replace("，", ",").split(",")
            if item.strip()
        }
        return group in allowed

    def consider(self, group: str, data: dict) -> None:
        """非 @ 消息入口：通过全部闸门才排一个延迟任务。"""
        if not group:
            return
        mode = str(self.settings.value("auto_answer", group))
        if mode not in ("shadow", "on"):
            return
        if not self._group_enabled(group):
            return

        author = str(((data or {}).get("author") or {}).get("member_openid") or "")
        mid = str((data or {}).get("id") or "")
        text = _clean((data or {}).get("content"))
        attachments = list((data or {}).get("attachments") or [])
        has_image = any(
            str((item or {}).get("content_type") or "").startswith("image/")
            or str((item or {}).get("filename") or "").lower().endswith(
                (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp")
            )
            for item in attachments
            if isinstance(item, dict)
        )
        if not author or author == "bot" or not mid:
            return

        # @提及要先于“空文本”判定解析：纯 @管理员 在 _clean 后会变成空字符串，
        # 如果先按空消息 return，管理员接管分支永远走不到。
        members = mentioned_members(data)
        privileged = self.settings.privileged_openids(group)
        admin_mentioned = bool(members & privileged)
        if admin_mentioned and not bool(self.settings.value("auto_admin_takeover", group)):
            return

        cached_context_attachments: list = []
        admin_used_cached = False
        try:
            welcome_bot = str(self.settings.value("welcome_bot", group) or "").strip()
        except Exception:
            welcome_bot = str(getattr(self.config, "welcome_bot", "") or "")
        if not text and not has_image:
            if not admin_mentioned:
                return
            with self._lock:
                pending = self._pending.get(group)
            if pending is not None:
                if pending.user == author:
                    self._promote_admin_candidate(pending, data)
                else:
                    self.decisions.record(
                        group=group, user=author, question="@管理员",
                        action="filtered", reason="admin_other_pending",
                    )
                return
            cached_images: list = []
            cached_own: list = []
            find_images = getattr(self.images_store, "context_images", None)
            if callable(find_images):
                try:
                    cached, ambiguous = find_images(group, current_author=author)
                    if not ambiguous:
                        for item in cached:
                            owner = str(item.get("author") or "")
                            if owner == "bot" or (welcome_bot and owner == welcome_bot):
                                continue
                            attachment = item["attachment"]
                            if owner == author:
                                cached_own.append(attachment)
                            else:
                                cached_context_attachments.append(attachment)
                        cached_images = cached_own + cached_context_attachments
                except Exception:
                    log.debug("读取管理员接管缓存图失败", exc_info=True)
            if not cached_images:
                self.decisions.record(
                    group=group, user=author, question="@管理员",
                    action="filtered", reason="admin_no_context",
                )
                return
            attachments = list(cached_own)
            has_image = True
            admin_used_cached = True
            text = "请看这张截图，帮我看看是什么问题，怎么处理？"

        # 上一轮 bot 追问后，同一群友的下一条非 @ 消息就是补充材料。
        # 短回复（TV / 飞牛 / 地址 / 截图）本身不是完整问句，不能送去语义门卫判“是不是问题”。
        pending_followup = None
        if not members:
            pending_followup = self._pending_followup(group, author)
            if pending_followup and _pending_is_new_question(text):
                self._clear_followup(group, author)
                pending_followup = None
        is_followup = bool(pending_followup)
        followup_question = str((pending_followup or {}).get("question") or "").strip()

        if not text and has_image:
            if admin_mentioned:
                # 图片和 @管理员 在同一条消息里：不要只缓存图片，直接进入管理员接管。
                with self._lock:
                    pending = self._pending.get(group)
                if pending is not None:
                    if pending.user == author:
                        self._promote_admin_candidate(
                            pending, data, extra_attachments=attachments,
                        )
                    else:
                        self.decisions.record(
                            group=group, user=author, question="@管理员",
                            action="filtered", reason="admin_other_pending",
                        )
                    return
                text = "请看这张截图，帮我看看是什么问题，怎么处理？"
            elif not is_followup:
                # 图片单独到达：如果同一用户已有等待中的候选（先文字后补图），挂到候选上；
                # 否则字节已由 MeowClient 写入群级 ImageStore，等用户补文字或下一条 @ 提问。
                with self._lock:
                    pending = self._pending.get(group)
                if (
                    pending
                    and pending.user == author
                    and not pending.processing
                    and time.time() - pending.created <= 180
                ):
                    pending.attachments = (list(pending.attachments) + attachments)[:4]
                    self.decisions.record(
                        group=group, user=author, question="[图片]", action="candidate",
                        reason="image_attached", delay=pending.delay, admin=pending.admin,
                    )
                    return
                self.decisions.record(
                    group=group, user=author, question="[图片]", action="filtered",
                    reason="image_cached",
                )
                return
            else:
                text = "见附图"

        if (
            not is_followup
            and self.settings.is_privileged(group, author)
            and bool(self.settings.value("auto_skip_admins", group))
        ):
            return  # 管理员/群主自己在说话，别插嘴（测试时可关）

        if members and not admin_mentioned:
            return  # @ 了普通群友，是在跟人说话

        from .payload import reference

        ref_id, ref_idx = reference(data)
        if (ref_id or ref_idx) and not is_followup:
            return  # 引用别人的消息先不自动接（引用 bot 的走反馈）

        # 连续消息合并：同一个人短时间连发（“怎么安装”+“PC端”+截图），
        # 合并成一个问题重新计时，避免只看到半句就答偏；完整新问题则取消旧候选重排。
        merge_window = int(self.settings.value("auto_merge_window", group) or 0)
        with self._lock:
            pending_same = self._pending.get(group)
        if (
            pending_same is not None
            and not pending_same.processing
            and pending_same.user == author
            and merge_window > 0
            and time.time() - pending_same.created <= merge_window
        ):
            follow_up_like = len(text) <= 40 and not intents.is_question_self_contained(text)
            if follow_up_like:
                merged = (pending_same.content + "\n" + text).strip()[:1200]
                if (
                    is_followup
                    and followup_question
                    and followup_question not in pending_same.content
                ):
                    merged = (followup_question + "\n用户补充：" + text).strip()[:1200]
                pending_same.content = merged
                self._drop_pending(pending_same)
                pending_same.mid = mid
                pending_same.created = time.time()
                pending_same.raw = dict(data or {})
                pending_same.attachments = (
                    list(pending_same.attachments) + attachments
                )[:4]
                if is_followup:
                    pending_same.followup = True
                if admin_mentioned and not pending_same.admin:
                    pending_same.admin = True
                    try:
                        pending_same.delay = max(
                            0, int(self.settings.value("auto_admin_delay", group))
                        )
                    except (TypeError, ValueError):
                        pending_same.delay = int(getattr(self.config, "auto_admin_delay", 90))
                self._persist_pending(pending_same)
                try:
                    loop = asyncio.get_running_loop()
                except RuntimeError:
                    return
                if pending_same.task:
                    pending_same.task.cancel()
                pending_same.task = loop.create_task(self._run(pending_same))
                self.decisions.record(
                    group=group, user=author, question=merged, action="candidate",
                    reason="merged", delay=pending_same.delay, admin=pending_same.admin,
                )
                log.info("自动答合并连续消息 group=%s len=%s", group, len(merged))
                return
            self._cancel(group, "new_question")

        # 不做关键词硬判“像不像问题”：仅保留纯符号/空的兜底；
        # 真正的意图判断在延迟结束后由模型结合群聊上下文完成（见 _gate_question）。
        if not re.search(r"[\u4e00-\u9fffA-Za-z0-9]", text):
            self.decisions.record(
                group=group, user=author, question=text, action="filtered", reason="no_text"
            )
            return

        if not is_followup and not attachments and not admin_used_cached:
            norm = _norm(text)
            if self.decisions.has_recent(group, norm, time.time() - 86400):
                return
        with self._lock:
            pending = self._pending.get(group)
            if pending is not None and pending.processing:
                # 处理中的群不并发新候选，但保留最新一条消息待本轮结束后重放，避免静默吞掉补充/追问。
                self._deferred[group] = (time.time(), dict(data or {}))
        if pending is not None:
            if pending.processing:
                self.decisions.record(
                    group=group, user=author, question=text,
                    action="deferred", reason="pending_busy",
                    delay=pending.delay, admin=admin_mentioned,
                )
                log.info("自动答处理中，消息排队 group=%s user=%s", group, author)
            return  # 一个群同时只排一个，避免连续插话

        delay = int(
            self.settings.value("auto_admin_delay" if admin_mentioned else "auto_delay", group)
        )
        images_raw = list(attachments)
        if not images_raw and not admin_used_cached and self.images_store is not None:
            cached, ambiguous = self.images_store.context_images(
                group, current_author=author
            )
            if ambiguous:
                # 多张图无法判断时不猜，也不因此阻断普通文字问答。
                cached = []
            for item in cached:
                owner = str(item.get("author") or "")
                if owner == "bot" or (welcome_bot and owner == welcome_bot):
                    continue
                attachment = item["attachment"]
                if owner == author:
                    images_raw.append(attachment)
                else:
                    # 他人截图不默认当上下文，等处理阶段做关联判定后再决定是否带上。
                    cached_context_attachments.append(attachment)
        content = text
        if is_followup and followup_question:
            content = f"{followup_question}\n用户补充：{text}".strip()[:1200]
        candidate = Candidate(
            group=group,
            mid=mid,
            user=author,
            content=content,
            raw=dict(data or {}),
            admin=admin_mentioned,
            delay=max(0, delay),
            attachments=images_raw[:4],
            context_attachments=cached_context_attachments[:4],
            followup=is_followup,
        )
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            log.warning("自动答没有事件循环，跳过 group=%s", group)
            return
        with self._lock:
            self._pending[group] = candidate
        self._persist_pending(candidate)
        candidate.task = loop.create_task(self._run(candidate))
        # candidate 决策在延迟结束、语义门卫确认是问题后再落库，
        # 避免聊天消息被统计成“自动答候选”。

    # -- 语义门卫 -----------------------------------------------------------

    def _gate_question(self, candidate: Candidate) -> dict:
        """优先让模型结合上下文判断意图；模型不可用才回退规则。"""
        # 模型门卫限流：防止群友刷消息消耗模型额度。
        try:
            gate_limit = int(self.settings.value("auto_gate_per_minute", candidate.group) or 0)
        except (TypeError, ValueError):
            gate_limit = 6
        if gate_limit > 0:
            now = time.time()
            with self._lock:
                stamps = [t for t in self._gate_times.get(candidate.group, []) if now - t < 60]
                if len(stamps) >= gate_limit:
                    self._gate_times[candidate.group] = stamps
                    return {
                        "answer": False,
                        "reason": "gate_rate_limited",
                        "note": f"每群每分钟最多 {gate_limit} 次语义门卫",
                        "model": "",
                    }
                stamps.append(now)
                self._gate_times[candidate.group] = stamps
        context = ""
        provider = getattr(self, "context_provider", None)
        if callable(provider):
            try:
                snap = provider(
                    candidate.group,
                    candidate.user,
                    exclude_mid=candidate.mid,
                    since_minutes=10,
                    limit_messages=12,
                    include_images=False,
                )
                context = str((snap or {}).get("text") or "")
            except Exception:
                context = ""
        result = None
        model_healthy = getattr(self.engine, "_model_healthy", None)
        if not (callable(model_healthy) and not model_healthy()):
            try:
                result = llm.classify_auto_question(
                    self.config,
                    candidate.content,
                    context=context,
                    has_image=bool(candidate.attachments),
                    settings=self.settings,
                )
            except Exception as exc:
                log.warning("自动答语义门卫失败，回退规则：%s", type(exc).__name__)
        if isinstance(result, dict) and "answer" in result:
            note = result.get("reason") or ""
            model = result.get("model") or ""
            confidence = float(result.get("confidence") or 0.0)
            if not result.get("answer"):
                clarify = (
                    confidence < 0.65
                    and bool(_FOLLOWUP_HINT_RE.search(candidate.content or ""))
                    and bool(_BOT_CONTEXT_RE.search(context or ""))
                    and not self._personal_chitchat(candidate)
                )
                return {
                    "answer": False,
                    "clarify": clarify,
                    "confidence": confidence,
                    "reason": "semantic_non_question",
                    "note": note,
                    "model": model,
                }
            if self._personal_chitchat(candidate):
                return {
                    "answer": False,
                    "reason": "semantic_personal_chitchat",
                    "note": note or "向群友发问的日常闲聊，未涉及猫窝求助",
                    "model": model,
                }
            return {
                "answer": True,
                "reason": "semantic_question",
                "note": note,
                "model": model,
            }
        ok, why = is_question(candidate.content, allow_generic=candidate.admin)
        return {
            "answer": bool(ok),
            "reason": f"heuristic_{why}",
            "note": "模型不可用，规则兜底",
            "model": "",
        }

    async def _send_clarify(self, candidate: Candidate, mode: str, gate: dict) -> None:
        """门卫不确定但像在追问机器人上一条消息时，发一句引导而不是静默。"""
        group = candidate.group
        if mode == "on":
            reason, candidate.rate_token = self._reserve_cap(group, candidate.user)
            if reason:
                candidate.rate_token = None
                self.decisions.record(
                    group=group, user=candidate.user, question=candidate.content,
                    action="blocked", reason=reason, delay=candidate.delay,
                    admin=candidate.admin,
                )
                return
        text = CLARIFY_TEXT
        if mode == "shadow":
            self.decisions.record(
                group=group, user=candidate.user, question=candidate.content,
                action="shadow", reason="would_clarify", delay=candidate.delay,
                admin=candidate.admin, answer=text,
            )
            return
        candidate.sending = True
        delivery, sent_meta = await self._deliver(
            candidate.raw, text, candidate.content, "auto"
        )
        ok = delivery not in ("failed", "")
        reply_id = str(sent_meta.get("reply_id") or "")
        card_path = str(sent_meta.get("card_path") or "")
        interaction_id = 0
        if ok and self.interactions:
            interaction_id = self.interactions.record(
                group=group, user=candidate.user, question=candidate.content,
                status="auto", tools="", hits=0, top="", llm_ms=0, total_ms=0,
                reply_len=len(text), delivery=delivery, note="clarify", answer=text,
                reply_id=reply_id, card_path=card_path, top_score=0, docs=0,
                reason="clarify",
            )
        self.decisions.record(
            group=group, user=candidate.user, question=candidate.content,
            action="sent" if ok else "skipped",
            reason="clarify" if ok else "send_failed",
            delay=candidate.delay, admin=candidate.admin,
            note=(str(gate.get("note") or ""))[:200], answer=text,
            reply_id=reply_id, delivery=delivery, card_path=card_path,
            interaction_id=interaction_id or 0,
        )
        log.info(
            "自动答门卫不确定，已引导 group=%s delivery=%s",
            group, delivery,
        )

    @staticmethod
    def _personal_chitchat(candidate: Candidate) -> bool:
        """拦住“你电视下载APP吗？”这类向群友发问、不含猫窝求助的日常闲聊。"""
        if candidate.admin or candidate.attachments:
            return False
        text = (candidate.content or "").strip()
        if not re.match(r"^(你|您|你们)", text):
            return False
        if not re.search(r"[吗么呢][？?]?$", text):
            return False
        strong = re.search(
            r"(猫窝|meow|源|播放|导入|报错|插件|片库|转码|后端|弹幕|客户端|安装包|"
            r"apk|ios|安卓|电视端|tv端|pc端|web端|更新|版本|配置|接口|收藏|备份|"
            r"恢复|遥控|片单|聚合|直播|影视|剧集|解码|硬解|代理|投屏|字幕)",
            text,
            re.I,
        )
        return strong is None

    # -- 执行 ---------------------------------------------------------------

    async def _run(self, candidate: Candidate) -> None:
        try:
            await asyncio.sleep(max(0, candidate.delay))
        except asyncio.CancelledError:
            return
        with self._lock:
            if self._pending.get(candidate.group) is not candidate:
                return
        cancelled = False
        try:
            await self._process_candidate(candidate)
        except asyncio.CancelledError:
            cancelled = True
            raise
        finally:
            if candidate.rate_token is not None:
                self._release_rate_slot(candidate.rate_token)
                candidate.rate_token = None
            deferred = None
            # 正常结束/异常结束时释放候选；被取消时 _cancel 已负责清理，
            # 进程关闭导致的 CancelledError 则保留落盘行供重启恢复。
            if not cancelled:
                with self._lock:
                    if self._pending.get(candidate.group) is candidate:
                        self._pending.pop(candidate.group, None)
                        self._drop_pending(candidate)
                        deferred = self._deferred.pop(candidate.group, None)
                if deferred is not None:
                    self._replay_deferred(candidate.group, deferred)

    def _replay_deferred(self, group: str, item: tuple[float, dict]) -> None:
        created, data = item
        age = max(0.0, time.time() - created)
        if age > DEFERRED_MAX_AGE:
            author = str(((data or {}).get("author") or {}).get("member_openid") or "")
            text = _clean((data or {}).get("content"))
            self.decisions.record(
                group=group, user=author, question=text,
                action="filtered", reason="deferred_expired",
            )
            log.info("自动答处理中排队的消息已过期 group=%s age=%.0fs", group, age)
            return
        log.info("自动答重放处理中排队的消息 group=%s age=%.1fs", group, age)
        self.consider(group, data)

    def _check_context_images(self, question: str, attachments: list) -> tuple[bool, dict]:
        """对来自他人的群缓存图做关联判定；失败/超时按不相关处理，避免塞垃圾上下文。"""
        if not attachments:
            return False, {}
        try:
            from .images import context_image_relevant

            ok, verdict = context_image_relevant(
                self.config, question, attachments, settings=self.settings
            )
            return bool(ok), dict(verdict or {})
        except Exception as exc:
            log.debug("自动答缓存图关联判定异常：%s", type(exc).__name__)
            return False, {"reason": "error"}

    async def _process_candidate(self, candidate: Candidate) -> None:
        candidate.processing = True
        group = candidate.group
        mode = str(self.settings.value("auto_answer", group))
        if mode not in ("shadow", "on"):
            return
        if not self._group_enabled(group):
            return
        if in_quiet(str(self.settings.value("auto_quiet", group) or "")):
            self._skip(candidate, "quiet_hours")
            return
        cached_ctx = (
            list(candidate.context_attachments)
            if candidate.context_attachments and not candidate.attachments
            else []
        )
        context_ok = False
        context_verdict: dict = {}
        if candidate.followup:
            gate = {
                "answer": True,
                "reason": "followup",
                "note": "接续上一条自动答追问",
                "model": "",
            }
            if cached_ctx:
                context_ok, context_verdict = await asyncio.to_thread(
                    self._check_context_images, candidate.content, cached_ctx
                )
        elif cached_ctx:
            # 与语义门卫并行，关联判定不额外拖慢自动答。
            gate, context_result = await asyncio.gather(
                asyncio.to_thread(self._gate_question, candidate),
                asyncio.to_thread(
                    self._check_context_images, candidate.content, cached_ctx
                ),
            )
            context_ok, context_verdict = context_result
        else:
            gate = await asyncio.to_thread(self._gate_question, candidate)
        if cached_ctx:
            candidate.context_attachments = []
            if context_ok:
                candidate.attachments = list(cached_ctx) + list(candidate.attachments)
            log.info(
                "自动答缓存图关联判定 group=%s accepted=%s confidence=%.2f reason=%s model=%s",
                group, bool(context_ok),
                float(context_verdict.get("confidence") or 0.0),
                str(context_verdict.get("reason") or "")[:40],
                str(context_verdict.get("model") or ""),
            )
        if not gate.get("answer"):
            if gate.get("clarify"):
                await self._send_clarify(candidate, mode, gate)
                return
            self.decisions.record(
                group=group,
                user=candidate.user,
                question=candidate.content,
                action="filtered",
                reason=str(gate.get("reason") or "semantic_non_question"),
                delay=candidate.delay,
                admin=candidate.admin,
                note=(str(gate.get("note") or ""))[:600],
                top=str(gate.get("model") or ""),
            )
            log.info(
                "自动答门卫过滤 group=%s reason=%s note=%s",
                group,
                gate.get("reason"),
                (gate.get("note") or "")[:60],
            )
            return
        self.decisions.record(
            group=group,
            user=candidate.user,
            question=candidate.content,
            action="candidate",
            reason=str(gate.get("reason") or "semantic_question"),
            delay=candidate.delay,
            admin=candidate.admin,
            note=(str(gate.get("note") or ""))[:600],
            top=str(gate.get("model") or ""),
        )
        if mode == "on" and not candidate.followup:
            reason, candidate.rate_token = self._reserve_cap(group, candidate.user)
            if reason:
                candidate.rate_token = None
                self.decisions.record(
                    group=group, user=candidate.user, question=candidate.content,
                    action="blocked", reason=reason, delay=candidate.delay,
                    admin=candidate.admin,
                )
                return

        min_score = float(self.settings.value("auto_min_score", group))
        images: list[str] = []
        if candidate.attachments:
            try:
                images = await asyncio.to_thread(
                    media.fetch_image_data_urls,
                    candidate.attachments,
                    getattr(self.config, "max_images", 1),
                )
            except Exception:
                log.warning("自动答图片下载失败 group=%s", group, exc_info=True)
        try:
            answer = await asyncio.to_thread(
                self.engine.answer,
                group,
                candidate.user,
                candidate.content or ("请看一下这张图，告诉我报错或需要处理的问题。" if images else ""),
                images or None,
                count_quota=False,
                allow_agent=bool(getattr(self.config, "agent_enabled", True)),
                allow_source_check=False,
                # 模型可按需调用 ask_user 追问缺失信息；
                # 下一条同人群友的非 @ 回复会经 DiagnosisStore 接回原问题。
                session_key=self._session_key(group, candidate.user),
                remember=False,
                min_score=min_score,
                message_id=candidate.mid or "",
            )
        except Exception:
            log.exception("自动答生成失败 group=%s", group)
            self._skip(candidate, "error")
            return

        meta = getattr(answer, "meta", {}) or {}
        status = str(meta.get("status") or "")
        score = float(meta.get("top_score") or 0)
        docs = int(meta.get("docs") or 0)
        hits = int(meta.get("hits") or 0)
        top = str(meta.get("top") or "")
        min_docs = int(self.settings.value("auto_min_docs", group))
        if status == "agent_ask":
            await self._send_ask_user(candidate, mode, answer, meta)
            return
        if status in ("no_hit", "blocked") or (
            not images
            and status not in ("fixed", "intent", "agent", "policy")
            and (score < min_score or docs < min_docs)
        ):
            self.decisions.record(
                group=group, user=candidate.user, question=candidate.content,
                action="skipped", reason="low_confidence", top=top, score=score,
                hits=hits, docs=docs, delay=candidate.delay, admin=candidate.admin,
            )
            return

        body = getattr(answer, "text", "") or ""
        if any(word in body[:400] for word in HEDGE_WORDS):
            self.decisions.record(
                group=group, user=candidate.user, question=candidate.content,
                action="skipped", reason="hedged", top=top, score=score,
                hits=hits, docs=docs, delay=candidate.delay, admin=candidate.admin,
                note=body[:200],
            )
            return

        if not any(word in body[:400] for word in HEDGE_WORDS):
            try:
                from .humanize import polish_if_enabled

                body = polish_if_enabled(body, self.settings, group)
            except Exception:
                pass
        text = _limit(body, int(self.settings.value("auto_max_chars", group)))
        if mode == "shadow":
            self.decisions.record(
                group=group, user=candidate.user, question=candidate.content,
                action="shadow", reason="would_answer", top=top, score=score,
                hits=hits, docs=docs, delay=candidate.delay, admin=candidate.admin,
                answer=text,
            )
            return

        candidate.sending = True
        delivery, sent_meta = await self._deliver(
            candidate.raw, text, candidate.content, "auto"
        )
        ok = delivery not in ("failed", "")
        queued = bool(sent_meta.get("outbox_queued"))
        if ok or queued:
            if candidate.followup:
                self._clear_followup(group, candidate.user)
            # 实际发出或已可靠进入补发队列的自动答都写入共享会话；shadow/被跳过的不污染后续 @ 上下文。
            self.engine.remember_exchange(
                group, candidate.user, candidate.content, text,
                [top] if top else None,
                session_key=self._session_key(group, candidate.user),
            )
        reply_id = str(sent_meta.get("reply_id") or "")
        card_path = str(sent_meta.get("card_path") or "")
        interaction_id = 0
        if ok and self.interactions:
            interaction_id = self.interactions.record(
                group=group, user=candidate.user, question=candidate.content,
                status="auto", tools="", hits=hits, top=top,
                llm_ms=int(meta.get("llm_ms") or 0),
                total_ms=int(meta.get("total_ms") or 0),
                reply_len=len(text), delivery=delivery, note="auto", answer=text,
                reply_id=reply_id, card_path=card_path, top_score=score, docs=docs,
                reason="auto",
            )
        self.decisions.record(
            group=group, user=candidate.user, question=candidate.content,
            action="sent" if ok else "skipped", reason="sent" if ok else "send_failed",
            top=top, score=score, hits=hits, docs=docs, delay=candidate.delay,
            admin=candidate.admin, note=f"delivery={delivery}", answer=text,
            reply_id=reply_id, delivery=delivery, card_path=card_path,
            interaction_id=interaction_id or 0,
        )
        log.info(
            "自动答已发 group=%s admin=%s score=%.1f docs=%s delivery=%s",
            group, candidate.admin, score, docs, delivery,
        )

    async def _send_ask_user(self, candidate: Candidate, mode: str, answer, meta: dict) -> None:
        """模型主动追问：把追问发出去并记下待补充，等同一个人下一条非 @ 回复。"""
        group = candidate.group
        top = str(meta.get("top") or "")
        score = float(meta.get("top_score") or 0)
        docs = int(meta.get("docs") or 0)
        hits = int(meta.get("hits") or 0)
        followup = meta.get("followup") if isinstance(meta.get("followup"), dict) else {}
        body = getattr(answer, "text", "") or "能补充一下具体平台、版本和完整报错吗？"
        text = _limit(body, int(self.settings.value("auto_max_chars", group)))
        base_question = str(
            followup.get("question") or candidate.content or ""
        ).strip()
        topic = str(followup.get("topic") or "agent")
        missing = str(followup.get("missing") or "")
        if mode == "shadow":
            self.decisions.record(
                group=group, user=candidate.user, question=candidate.content,
                action="shadow", reason="would_ask_user", top=top, score=score,
                hits=hits, docs=docs, delay=candidate.delay, admin=candidate.admin,
                answer=text, note=f"missing={missing}",
            )
            return
        candidate.sending = True
        delivery, sent_meta = await self._deliver(
            candidate.raw, text, candidate.content, "auto"
        )
        ok = delivery not in ("failed", "")
        queued = bool(sent_meta.get("outbox_queued"))
        reply_id = str(sent_meta.get("reply_id") or "")
        card_path = str(sent_meta.get("card_path") or "")
        interaction_id = 0
        if ok or queued:
            self._set_followup(group, candidate.user, topic, base_question, missing)
        if ok:
            if self.interactions:
                interaction_id = self.interactions.record(
                    group=group, user=candidate.user, question=candidate.content,
                    status="auto", tools=str(meta.get("tools") or ""), hits=hits, top=top,
                    llm_ms=int(meta.get("llm_ms") or 0),
                    total_ms=int(meta.get("total_ms") or 0),
                    reply_len=len(text), delivery=delivery, note="ask_user",
                    answer=text, reply_id=reply_id, card_path=card_path,
                    top_score=score, docs=docs, reason="ask_user",
                )
        self.decisions.record(
            group=group, user=candidate.user, question=candidate.content,
            action="sent" if ok else "skipped",
            reason="ask_user" if ok else "send_failed",
            top=top, score=score, hits=hits, docs=docs, delay=candidate.delay,
            admin=candidate.admin, note=f"delivery={delivery}; missing={missing}",
            answer=text, reply_id=reply_id, delivery=delivery, card_path=card_path,
            interaction_id=interaction_id or 0,
        )
        log.info(
            "自动答追问 group=%s missing=%s delivery=%s",
            group, missing, delivery,
        )

    async def _deliver(self, raw, text: str, question: str, status: str) -> tuple[str, dict]:
        """调发送器，兼容两种返回：纯 delivery 字符串 / (delivery, meta)。"""
        if self.sender is None:
            return "failed", {}
        try:
            result = await self.sender(raw, text, question, status)
        except Exception:
            log.exception("自动答发送失败")
            return "failed", {}
        if isinstance(result, tuple):
            delivery = str(result[0] or "failed") if result else "failed"
            meta = dict(result[1] or {}) if len(result) > 1 else {}
            return delivery, meta
        return str(result or "failed"), {}

    def _skip(self, candidate: Candidate, reason: str) -> None:
        self.decisions.record(
            group=candidate.group, user=candidate.user, question=candidate.content,
            action="skipped", reason=reason, delay=candidate.delay, admin=candidate.admin,
        )

    def _reserve_cap(self, group: str, user: str) -> tuple[str, int | None]:
        """检查限额；全局每分钟通过时登记 in-flight 占位，返回 (原因, 占位 token)。"""
        now = time.time()
        start = _day_start()
        limit_group = int(self.settings.value("auto_daily_group", group))
        if limit_group and self.decisions.count_sent(group=group, since=start) >= limit_group:
            return "daily_group", None
        limit_user = int(self.settings.value("auto_daily_user", group))
        if limit_user and self.decisions.count_sent(
            group=group, user=user, since=start
        ) >= limit_user:
            return "daily_user", None
        cooldown = int(self.settings.value("auto_user_cooldown", group))
        last = self.decisions.last_sent(group=group, user=user)
        if cooldown and last and now - last < cooldown:
            return "user_cooldown", None
        gap = int(self.settings.value("auto_group_gap", group))
        last_group = self.decisions.last_sent(group=group)
        if gap and last_group and now - last_group < gap:
            return "group_gap", None
        per_minute = int(self.settings.value("auto_per_minute", group))
        if not per_minute:
            return "", None
        cutoff = now - 60.0
        with self._lock:
            for token, ts in list(self._rate_slots.items()):
                if ts < cutoff:
                    self._rate_slots.pop(token, None)
            sent = self.decisions.count_sent(since=cutoff)
            if sent + len(self._rate_slots) >= per_minute:
                return "global_rate", None
            self._rate_seq += 1
            token = self._rate_seq
            self._rate_slots[token] = now
            return "", token

    def _release_rate_slot(self, token: int | None) -> None:
        if token is None:
            return
        with self._lock:
            self._rate_slots.pop(token, None)

    # -- 入群欢迎（蹭 Q群管家） ---------------------------------------------

    async def welcome(self, group: str, data: dict) -> bool:
        """识别 Q群管家 的欢迎消息，被动回一句；返回 True 表示已处理（含跳过）。

        为什么蹭而不是自己欢迎：官方没有成员入群事件（实测系统消息不投递给 bot），
        而 Q群管家 的欢迎消息是普通群消息，bot 能收到、能拿 msg_id 被动回复。
        """
        mode = str(self.settings.value("welcome_reply", group))
        if mode not in ("shadow", "on"):
            return False
        if not self._group_enabled(group):
            return False
        author = str(((data or {}).get("author") or {}).get("member_openid") or "")
        bot = str(self.settings.value("welcome_bot", group) or "").strip()
        mid = str((data or {}).get("id") or "")
        text = _clean((data or {}).get("content"))
        if not bot or author != bot or not mid:
            return False
        # 只认“欢迎 + 入群”的欢迎消息；Q群管家 的其他提醒不接。
        # 新版模板可能只是「欢迎同学入群🎉」，不再带 <@新人>，所以不能强制要求 <@。
        if "欢迎" not in text or "入群" not in text:
            return False

        norm = "welcome:" + mid
        if self.decisions.has_norm(group, norm, time.time() - 86400):
            return True
        daily = int(self.settings.value("welcome_daily_group", group))
        if daily and self.decisions.count_action(
            "welcome_sent", group, _day_start()
        ) >= daily:
            return True
        gap = int(self.settings.value("welcome_gap", group))
        last = self.decisions.last_action("welcome_sent", group)
        if gap and last and time.time() - last < gap:
            return True

        body = str(self.settings.value("welcome_text", group) or "").strip()
        if not body:
            return True
        if mode == "shadow":
            self.decisions.record(
                group=group, user=author, question=text, action="welcome_shadow",
                reason="would_send", note=body[:200], norm=norm, answer=body,
            )
            return True

        delivery, sent_meta = await self._deliver(dict(data or {}), body, "", "welcome")
        ok = delivery not in ("failed", "")
        reply_id = str(sent_meta.get("reply_id") or "")
        card_path = str(sent_meta.get("card_path") or "")
        interaction_id = 0
        if ok and self.interactions:
            interaction_id = self.interactions.record(
                group=group, user=author, question="[入群欢迎]", status="welcome",
                delivery=delivery, note="welcome", answer=body,
                reply_id=reply_id, card_path=card_path, reason="welcome",
            )
        self.decisions.record(
            group=group, user=author, question=text,
            action="welcome_sent" if ok else "welcome_failed",
            reason="sent" if ok else "send_failed", note=f"delivery={delivery}", norm=norm,
            answer=body, reply_id=reply_id, delivery=delivery, card_path=card_path,
            interaction_id=interaction_id or 0,
        )
        log.info("入群欢迎回复 group=%s delivery=%s", group, delivery)
        return True

    # -- 群内配置命令 -------------------------------------------------------

    def command(self, group: str, member: str, text: str) -> str | None:
        raw = re.sub(r"<@[^>]+>", "", text or "").strip()
        if not raw:
            return None
        head = raw.split()[0]
        if head not in ("自动答", "设置", "帮助", "help", "命令"):
            return None
        if head in ("帮助", "help", "命令"):
            return (
                "可用命令（管理员/群主）：\n"
                "自动答 状态 / 开 / 关 / 影子\n"
                "自动答 延迟 45 / 上限 500 / 分数 12 / 冷却 300 / 间隔 60 / 字数 900\n"
                "自动答 接管 开|关 / 重置\n"
                "设置 图片 开|关 / 阈值 12 / 分段 700 / 检索 4 / 字数 1200\n"
                "例：@MeowBot 自动答 延迟 60"
            )
        if not self.settings.is_privileged(group, member):
            return "只有管理员/群主能改自动答疑配置。"

        args = raw.split()[1:]
        if not args or args[0] in ("状态", "status"):
            return self._status_text(group)

        action = args[0]
        if action in ("开", "开启", "on"):
            self.settings.set("auto_answer", "on", group, by=member)
            return "已开启本群自动答疑。\n" + self._status_text(group)
        if action in ("关", "关闭", "off"):
            self.settings.set("auto_answer", "off", group, by=member)
            return "已关闭本群自动答疑。"
        if action in ("影子", "shadow"):
            self.settings.set("auto_answer", "shadow", group, by=member)
            return "已切到影子模式（只记录不发送）。\n" + self._status_text(group)
        if action in ("重置", "reset"):
            count = self.settings.reset_group(group, prefix="auto_")
            return f"已清除本群 {count} 项自动答覆盖，恢复全局默认。"
        if action in ("延迟", "上限", "分数", "冷却", "间隔", "字数") and len(args) >= 2:
            key = {
                "延迟": "auto_delay",
                "上限": "auto_daily_group",
                "分数": "auto_min_score",
                "冷却": "auto_user_cooldown",
                "间隔": "auto_group_gap",
                "字数": "auto_max_chars",
            }[action]
            try:
                self.settings.set(key, args[1], group, by=member)
            except (ValueError, KeyError) as exc:
                return f"没改成：{exc}"
            return "已更新。\n" + self._status_text(group)
        if action in ("接管", "群主接管") and len(args) >= 2:
            value = args[1] in ("开", "开启", "on", "1")
            self.settings.set("auto_admin_takeover", value, group, by=member)
            return f"已{'开启' if value else '关闭'} @群主 接管。\n" + self._status_text(group)

        if head == "设置" and len(args) >= 2:
            alias = {
                "图片": ("image_reply", lambda v: "always" if v in ("开", "on", "always") else "off"),
                "阈值": ("min_score", float),
                "分段": ("segment_len", int),
                "检索": ("top_k", int),
                "字数": ("max_chars", int),
            }.get(action)
            if alias:
                key, convert = alias
                try:
                    self.settings.set(key, convert(args[1]), group, by=member)
                except (ValueError, KeyError) as exc:
                    return f"没改成：{exc}"
                return f"已设置 {key} = {self.settings.value(key, group)}。"

        return (
            "用法：\n"
            "自动答 状态 / 开 / 关 / 影子\n"
            "自动答 延迟 45 / 上限 500 / 分数 12 / 冷却 300 / 接管 开\n"
            "自动答 重置\n"
            "设置 图片 开|关 / 阈值 12 / 分段 700"
        )

    def _status_text(self, group: str) -> str:
        mode = str(self.settings.value("auto_answer", group))
        label = {"off": "关闭", "shadow": "影子（只记录不发送）", "on": "开启"}.get(mode, mode)
        today = self.decisions.today_stats(group)
        return "\n".join(
            [
                "自动答疑（本群）",
                f"模式：{label}",
                f"延迟：{self.settings.value('auto_delay', group)}s"
                f"（@群主 {self.settings.value('auto_admin_delay', group)}s）",
                f"置信度：≥{self.settings.value('auto_min_score', group)} 分、"
                f"≥{self.settings.value('auto_min_docs', group)} 篇文档",
                f"限额：本群 {self.settings.value('auto_daily_group', group)}/天，"
                f"每人 {self.settings.value('auto_daily_user', group)}/天，"
                f"全局 {self.settings.value('auto_per_minute', group)}/分钟",
                f"@群主接管：{'开' if self.settings.value('auto_admin_takeover', group) else '关'}",
                f"今日：候选 {today['candidates']} / 实答 {today['sent']} / "
                f"影子 {today['shadow']} / 取消 {today['cancelled']}",
            ]
        )

    # -- 面板 ---------------------------------------------------------------

    def stats(self) -> dict:
        data = self.decisions.today_stats()
        with self._lock:
            data["pending"] = len(self._pending)
        return data

    def group_modes(self) -> list[dict]:
        start = _day_start()
        whitelist = str(self.settings.value("auto_groups") or "")
        allowed = {
            item.strip()
            for item in whitelist.replace("，", ",").split(",")
            if item.strip()
        }
        out = []
        for item in self.settings.groups():
            group = item["group"]
            in_whitelist = not allowed or group in allowed
            out.append(
                {
                    **item,
                    "whitelisted": in_whitelist,
                    # 面板显示“实际会不会跑”，而不是“如果进白名单会是什么模式”
                    "effective": item["mode"] if in_whitelist else "off",
                    "today_sent": self.decisions.count_sent(group=group, since=start),
                }
            )
        return out

