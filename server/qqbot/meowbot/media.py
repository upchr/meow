"""QQ 附件里的图片下载：只取图片，限制大小和数量，转成 data URL 给多模态模型。

2026-12-23：所有送给模型的图片统一转成 JPEG。
实测上游 hy4flash-free 对部分原始格式返回 HTTP 400 `unsupported_image_format`，
以前 `_compress_image` 只在“长边 >1600 或 >1.2MB”时才转码，小尺寸 PNG/WebP/GIF
会原样带着原 MIME 进请求，只要历史批次里混一张不支持的格式整批就 400。
现在按魔数识别真实格式并强制转 JPEG（透明底铺白、限制长边），转不了的非常见格式
直接跳过，不再把风险留给模型请求。
"""

from __future__ import annotations

import base64
import logging
import urllib.request
from pathlib import Path

log = logging.getLogger("meowbot.media")

MAX_IMAGES = 1
MAX_BYTES = 8 * 1024 * 1024


def _attr(item, name):
    if isinstance(item, dict):
        return item.get(name)
    return getattr(item, name, None)


def _data_url(data: bytes, mime: str) -> str:
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


def _sniff_image_mime(data: bytes) -> str:
    """按魔数判断图片真实格式；认不出返回空串。"""
    if not data:
        return ""
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"GIF87a") or data.startswith(b"GIF89a"):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"BM"):
        return "image/bmp"
    return ""


def _compress_image(data: bytes, mime: str, max_side: int = 1600) -> tuple[bytes, str]:
    """把图片统一转成 JPEG（处理透明、尺寸、错误 MIME）。

    无法解码时退回原数据/原 MIME（保持老行为，避免把完全不可解析的附件直接吞掉）。
    """
    try:
        import io
        from PIL import Image, ImageOps

        with Image.open(io.BytesIO(data)) as im:
            try:
                im.seek(0)
            except Exception:
                pass
            im = ImageOps.exif_transpose(im)
            has_alpha = im.mode in ("RGBA", "LA") or (
                im.mode == "P" and "transparency" in im.info
            )
            if has_alpha:
                rgba = im.convert("RGBA")
                bg = Image.new("RGB", rgba.size, (255, 255, 255))
                bg.paste(rgba, mask=rgba.getchannel("A"))
                rgb = bg
            else:
                rgb = im.convert("RGB")
            if max(rgb.size) > max_side:
                rgb.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            rgb.save(buf, format="JPEG", quality=84, optimize=True)
            out = buf.getvalue()
            if out:
                return out, "image/jpeg"
    except Exception as exc:
        log.warning("图片转码失败，保留原格式：%s", type(exc).__name__)
    return data, mime


def fetch_image_data_urls(
    attachments, max_images: int = MAX_IMAGES, max_bytes: int = MAX_BYTES,
    *, compress: bool = True, max_side: int = 1600,
) -> list[str]:
    images: list[str] = []
    for item in attachments or ():
        if len(images) >= max_images:
            break
        mime = str(_attr(item, "content_type") or "")
        url = str(_attr(item, "url") or "")
        try:
            size = int(_attr(item, "size") or 0)
        except (TypeError, ValueError):
            size = 0
        local_path = str(_attr(item, "local_path") or "")
        filename = str(_attr(item, "filename") or "").lower()
        if not mime:
            if filename.endswith((".jpg", ".jpeg")):
                mime = "image/jpeg"
            elif filename.endswith(".webp"):
                mime = "image/webp"
            elif filename.endswith(".gif"):
                mime = "image/gif"
            elif filename.endswith(".bmp"):
                mime = "image/bmp"
            elif local_path or filename.endswith(".png"):
                mime = "image/png"
        if not mime.startswith("image/"):
            continue
        if size and size > max_bytes:
            log.warning("图片过大，跳过：%s bytes", size)
            continue
        data = None
        if local_path:
            # 机器人自己发的卡片图：本地缓存，引用时直接读，不依赖 QQ 的附件 URL
            try:
                raw = Path(local_path).read_bytes()
                if 0 < len(raw) <= max_bytes:
                    data = raw
                else:
                    log.warning("本地卡片图不可用：%s", local_path)
            except OSError as exc:
                log.warning("本地卡片图读取失败：%s", exc)
        elif url.startswith(("http://", "https://")):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
                with urllib.request.urlopen(req, timeout=15) as resp:
                    raw = resp.read(max_bytes + 1)
                if len(raw) > max_bytes:
                    log.warning("图片下载超过上限，跳过")
                else:
                    data = raw
            except Exception as exc:
                log.warning("图片下载失败：%s", exc)
        if not data:
            continue
        out_mime = _sniff_image_mime(data) or mime
        if compress:
            data, out_mime = _compress_image(data, out_mime, max_side=max_side)
            # 转码失败且属于上游明确不支持的格式：跳过，避免一次 400 拖垮整批图片。
            if out_mime not in ("image/jpeg", "image/png", "image/webp", "image/gif"):
                log.warning("图片格式不受支持，跳过：%s", out_mime)
                continue
        images.append(_data_url(data, out_mime))
    return images