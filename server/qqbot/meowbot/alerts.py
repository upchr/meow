"""异常告警：网关掉线、最近错误变化时，主动发到指定群。

去重：同类告警默认 1 小时内只发一次；语义复核质量告警、单用户重复兜底告警
24 小时只发一次；且支持免打扰时段（默认 23:00-08:00，仅抑制非紧急告警）。
发送失败只记日志，不重试（告警本身不该成为噪声源）。
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from pathlib import Path

from . import operations
from .autoanswer import in_quiet

log = logging.getLogger("meowbot.alerts")

ALERT_REPEAT_SEC = 3600
JUDGE_ALERT_REPEAT_SEC = 24 * 3600
USER_REPEAT_ALERT_REPEAT_SEC = 24 * 3600
_DAILY_COOLDOWNS = {
    "judge_bad": JUDGE_ALERT_REPEAT_SEC,
    "user_repeat_fail": USER_REPEAT_ALERT_REPEAT_SEC,
}
_NO_RECOVERY_KINDS = {"user_repeat_fail"}


class AlertService:
    def __init__(self, config, settings, status):
        self.config = config
        self.settings = settings
        self.status = status
        state_dir = getattr(config, "state_dir", None)
        self._state_path = (Path(state_dir) / "alerts_state.json") if state_dir else None
        self._last_sent: dict[str, float] = self._load_sent()
        self._down_since: float | None = None
        self._last_error = ""
        self._active: set[str] = set()

    def _load_sent(self) -> dict[str, float]:
        if self._state_path is None or not self._state_path.exists():
            return {}
        try:
            data = json.loads(self._state_path.read_text(encoding="utf-8"))
            return {str(k): float(v) for k, v in dict(data).items()}
        except (OSError, ValueError, TypeError):
            return {}

    def _save_sent(self) -> None:
        if self._state_path is None:
            return
        try:
            self._state_path.parent.mkdir(parents=True, exist_ok=True)
            self._state_path.write_text(
                json.dumps(self._last_sent, ensure_ascii=False), encoding="utf-8"
            )
        except OSError:
            pass

    def _groups(self) -> list[str]:
        raw = str(self.settings.value("alert_groups") or "")
        return [item.strip() for item in raw.replace("，", ",").split(",") if item.strip()]

    async def run(self, send) -> None:
        while True:
            await asyncio.sleep(60)
            try:
                await self.check(send)
            except Exception:
                log.exception("告警检查失败")

    async def check(self, send) -> None:
        if not bool(self.settings.value("alert_enabled")):
            return
        groups = self._groups()
        if not groups:
            return
        now = time.time()
        snap = self.status.snapshot()
        ready = bool(snap.get("gateway_ready"))
        if ready:
            self._down_since = None
        elif self._down_since is None:
            self._down_since = now
        if self._down_since and now - self._down_since >= 180:
            await self._send(
                send, groups, "gateway_down",
                "⚠️ MeowBot 网关已断开超过 3 分钟，群里可能收不到回复。",
                critical=True,
            )
        error = str(snap.get("last_error") or "")
        if error and error != self._last_error:
            self._last_error = error
            await self._send(
                send, groups, "error",
                f"⚠️ MeowBot 最近错误：{error[:300]}",
                critical=True,
            )
        health = operations.health_snapshot(
            self.status,
            outbox=getattr(self.status, "outbox", None),
            metrics=getattr(self.status, "metrics", None),
            memory=getattr(self.status, "memory", None),
        )
        current: dict[str, str] = {}
        if health.get("outbox_pending"):
            current["outbox_pending"] = f"⚠️ MeowBot 有 {health['outbox_pending']} 条消息待补发，处理后会自动重试/恢复。"
        if health.get("outbox_dead"):
            current["outbox_dead"] = f"⚠️ MeowBot 有 {health['outbox_dead']} 条补发彻底失败，请到控制台补发队列处理。"
        dash = health.get("metrics_24h") or {}
        if dash.get("total", 0) >= 5 and (dash.get("degrade_rate") or 0) >= 0.8:
            current["high_degrade"] = (
                f"⚠️ MeowBot 近 24h 降级率 {round((dash.get('degrade_rate') or 0) * 100)}%，"
                "当前主要靠文档兜底，请检查模型网关。"
            )
        # 只看实时语义复核，排除历史回填；同时要求足够样本量、近期有复核且异常率达标，
        # 避免两三条低样本判定就让 24h 窗口长期挂在告警状态。
        judge_text = operations.judge_bad_alert_text(dash)
        if judge_text:
            current["judge_bad"] = judge_text
        # 2026-12-23：Bot 模型可靠性专项告警（连续兜底/超时、图片格式 400、单用户当天重复失败）
        try:
            interactions = getattr(self.status, "interactions", None)
            if interactions is not None:
                recent = interactions.query(limit=6) or []
                streak = 0
                for row in recent:
                    if str(row.get("status") or "") == "fallback":
                        streak += 1
                    else:
                        break
                newest_ts = float(recent[0].get("ts") or 0) if recent else 0.0
                if streak >= 3 and (not newest_ts or now - newest_ts <= 3600):
                    current["consecutive_fallback"] = (
                        f"⚠️ MeowBot 最近连续 {streak} 次问答落入兜底（模型超时/不可用），"
                        "请检查模型网关与超时配置。"
                    )
                day_start = time.mktime(time.localtime()[:3] + (0, 0, 0, 0, 0, -1))
                todays = interactions.query(limit=500, since=day_start) or []
                fail_by_user: dict[str, int] = {}
                for row in todays:
                    if str(row.get("status") or "") == "fallback":
                        user = str(row.get("user") or "")
                        if user:
                            fail_by_user[user] = fail_by_user.get(user, 0) + 1
                repeat = max(fail_by_user.items(), key=lambda kv: kv[1], default=("", 0))
                if repeat[1] >= 3:
                    tail = repeat[0][-6:] if len(repeat[0]) > 6 else repeat[0]
                    current["user_repeat_fail"] = (
                        f"⚠️ MeowBot 今天同一用户（…{tail}）已有 {repeat[1]} 次问答兜底失败，"
                        "可能是单用户连续触发模型异常，请查看控制台问答流水。"
                    )
        except Exception:
            log.debug("alert interaction 统计失败", exc_info=True)
        try:
            metrics = getattr(self.status, "metrics", None)
            if metrics is not None and hasattr(metrics, "model_call_errors"):
                errs = metrics.model_call_errors(hours=1) or {}
                img400 = int(errs.get("image_format_400") or 0)
                if img400 >= 2:
                    current["image_format_400"] = (
                        f"⚠️ MeowBot 近 1 小时出现 {img400} 次上游图片格式拒绝"
                        "（unsupported_image_format），请检查群图格式转码/重试逻辑。"
                    )
                timeout_errs = sum(
                    int(v or 0)
                    for k, v in errs.items()
                    if "timeout" in str(k).lower() or "deadline" in str(k).lower()
                )
                if timeout_errs >= 3:
                    current["model_timeout"] = (
                        f"⚠️ MeowBot 近 1 小时模型调用超时/耗尽预算 {timeout_errs} 次，"
                        "请检查模型响应速度与 180s 超时上限配置。"
                    )
        except Exception:
            log.debug("alert model error 统计失败", exc_info=True)
        for kind, text in current.items():
            await self._send(send, groups, kind, text)
        recovered = self._active - set(current)
        for kind in sorted(recovered):
            if kind in _NO_RECOVERY_KINDS:
                continue
            labels = {
                "outbox_pending": "待补发队列已清空",
                "outbox_dead": "补发彻底失败队列已处理",
                "high_degrade": "降级率已恢复",
                "judge_bad": "语义复核异常率已恢复",
                "consecutive_fallback": "连续兜底已恢复",
                "image_format_400": "图片格式拒绝已恢复",
                "model_timeout": "模型超时已恢复",
            }
            await self._send(send, groups, "recover_" + kind, f"✅ MeowBot 已恢复：{labels.get(kind, kind)}。")
        self._active = set(current)

    async def _send(
        self, send, groups, kind: str, text: str, *, critical: bool = False
    ) -> None:
        now = time.time()
        if not critical:
            try:
                quiet = str(self.settings.value("alert_quiet") or "")
            except Exception:
                quiet = ""
            if quiet and in_quiet(quiet):
                log.info("告警处于免打扰时间（%s），跳过 kind=%s", quiet, kind)
                return
        cooldown = _DAILY_COOLDOWNS.get(kind, ALERT_REPEAT_SEC)
        if now - self._last_sent.get(kind, 0) < cooldown:
            return
        self._last_sent[kind] = now
        self._save_sent()
        for group in groups:
            try:
                await send(group, text)
            except Exception:
                log.warning("告警发送失败 group=%s kind=%s", group, kind, exc_info=True)
