#!/usr/bin/env python3
"""生成 TV 运行时模块 APK（runtime-node / runtime-python）的桌面图标与横版横幅。

设计口径（与主应用图标的家族关系）：
  - 轮廓完全复用主应用图标的白色猫头 + 播放三角镂空（唯一真源是
    app/src/main/res/.../splash_icon_fg.png，不另画一只猫）；
  - 方形图标照主应用 ic_launcher 的圆角方块 + 居中比例（实测 192px 版
    猫宽 67.7%、高 60.4%，圆角半径约 20.8%）；
  - 横版横幅照主应用 tv_banner（320x180 纯色底 + 居中白猫，猫画布 188px），
    徽标固定在右下角，与方形图标同一套配色；
  - Node 用磨砂感浅绿对角渐变（左上浅 → 右下深）；Python 用 Python 官方
    logo 四色做对角渐变（#3776AB → #4B8BBE → #FFD43B → #FFE873）；
  - 右下角白底圆徽（JS / Py）用生态色文字，小尺寸下也能和主应用区分开。

只依赖 Pillow。输出到两个模块的 res/mipmap-*/ic_launcher.png 与
res/mipmap-xhdpi/tv_banner.png。
  python gen-runtime-icons.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

TV = Path(__file__).resolve().parent
FG = TV / "app/src/main/res/drawable-nodpi/splash_icon_fg.png"
OUT = {
    "node": TV / "runtime-node/src/main/res",
    "python": TV / "runtime-python/src/main/res",
}
DENSITIES = {  # Android mipmap 档位 -> 边长 px
    "mdpi": 48,
    "hdpi": 72,
    "xhdpi": 96,
    "xxhdpi": 144,
    "xxxhdpi": 192,
}
MASTER = 1024

# 主应用图标的几何比例（由 mipmap-xxxhdpi/ic_launcher.png 量得）
TILE_RADIUS = 0.208      # 圆角半径 / 边长
CAT_CANVAS = 1.1164      # splash_icon_fg 贴到图标画布上的缩放比（猫居中）

# 主应用 tv_banner 的几何（320x180 实测：猫画布 188px，居中；纯色铺满）
BANNER = (320, 180)
BANNER_CAT_CANVAS = 1.0444  # 188 / 180，以横幅高度为基准
BANNER_MASTER = 4           # 先按 1280x720 画再缩，边缘更干净

STYLES = {
    "node": {
        # Node 官方绿渐变：左上浅黄绿 #8CC84B → 右下 Node 绿 #3C873A，过渡比纯磨砂更明显
        "bg": "#3C873A",
        "gradient": (
            (0.00, "#8CC84B"),
            (1.00, "#3C873A"),
        ),
        "badge_bg": "#FFFFFF",
        "badge_fg": "#1F4D22",
        "badge_ring": "#5C9B4E",  # 徽标处渐变本色，用于把白猫隔开
        "badge_text": "JS",
    },
    "python": {
        # Python 官方 logo 四色：对角渐变（左上蓝 → 右下黄），白猫落在蓝区保对比度
        "bg": "#FFD43B",
        "gradient": (
            (0.00, "#3776AB"),
            (0.45, "#4B8BBE"),
            (0.85, "#FFD43B"),
            (1.00, "#FFE873"),
        ),
        "badge_bg": "#FFFFFF",
        "badge_fg": "#3776AB",
        "badge_ring": "#FFD43B",  # 渐变区压不住一致性，徽标圈沿用官方黄
        "badge_text": "Py",
    },
}

BADGE_CENTER = 0.745     # 徽标圆心坐标 / 基准边长
BADGE_RADIUS = 0.145     # 徽标半径 / 基准边长
BADGE_RING = 0.024       # 与猫身/底色之间的隔断环宽


def load_font(size: int) -> ImageFont.FreeTypeFont:
    for name in ("segoeuib.ttf", "arialbd.ttf"):
        p = Path("C:/Windows/Fonts") / name
        if p.exists():
            return ImageFont.truetype(str(p), size)
    # 非 Windows 机器（CI 等）兜底：Pillow 自带字体不保证，直接报错更早暴露
    for p in ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",):
        if Path(p).exists():
            return ImageFont.truetype(p, size)
    raise SystemExit("找不到粗体字体，请安装 DejaVuSans-Bold 或改用 Windows")


def hex_rgb(color: str) -> tuple:
    color = color.lstrip("#")
    return tuple(int(color[i:i + 2], 16) for i in (0, 2, 4))


def sample_stops(stops: tuple, t: float) -> tuple:
    for i in range(len(stops) - 1):
        t0, c0 = stops[i]
        t1, c1 = stops[i + 1]
        if t <= t1 or i == len(stops) - 2:
            k = 0.0 if t1 == t0 else max(0.0, min(1.0, (t - t0) / (t1 - t0)))
            a, b = hex_rgb(c0), hex_rgb(c1)
            return tuple(round(a[j] + (b[j] - a[j]) * k) for j in range(3))
    return hex_rgb(stops[-1][1])


def make_bg(size: tuple, style: dict) -> Image.Image:
    """纯色或对角线性渐变背景（gradient = ((t, #hex), ...)）。"""
    w, h = size
    stops = style.get("gradient")
    if not stops:
        return Image.new("RGBA", size, style["bg"])
    # 线性渐变与分辨率无关：先画 1/4 尺寸再放大，省掉百万级逐像素循环
    gw, gh = max(2, w // 4), max(2, h // 4)
    px = []
    for y in range(gh):
        ty = y / (gh - 1)
        for x in range(gw):
            tx = x / (gw - 1)
            px.append(sample_stops(stops, (tx + ty) / 2))
    grad = Image.new("RGB", (gw, gh))
    grad.putdata(px)
    return grad.resize(size, Image.BILINEAR).convert("RGBA")


def paste_cat(im: Image.Image, side: int) -> None:
    cat = Image.open(FG).convert("RGBA").resize((side, side), Image.LANCZOS)
    im.alpha_composite(cat, ((im.width - side) // 2, (im.height - side) // 2))


def draw_badge(
    d: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    r: float,
    ring_w: float,
    style: dict,
) -> None:
    ring = r + ring_w
    d.ellipse(
        (cx - ring, cy - ring, cx + ring, cy + ring),
        fill=style.get("badge_ring", style["bg"]),
    )
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=style["badge_bg"])

    # 字号按徽标半径取：两个字母占满约 60%
    font = load_font(int(r * 1.05))
    # 按实际墨迹居中（anchor="mm" 对齐的是 em 框，字母视觉上会偏）
    bbox = d.textbbox((0, 0), style["badge_text"], font=font)
    tx = cx - (bbox[0] + bbox[2]) / 2
    ty = cy - (bbox[1] + bbox[3]) / 2
    d.text((tx, ty), style["badge_text"], font=font, fill=style["badge_fg"])


def render_icon(style: dict) -> Image.Image:
    im = Image.new("RGBA", (MASTER, MASTER), (0, 0, 0, 0))
    mask = Image.new("L", (MASTER, MASTER), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, MASTER - 1, MASTER - 1),
        radius=int(MASTER * TILE_RADIUS),
        fill=255,
    )
    im.paste(make_bg((MASTER, MASTER), style), (0, 0), mask)
    paste_cat(im, int(round(MASTER * CAT_CANVAS)))
    d = ImageDraw.Draw(im)
    draw_badge(
        d,
        MASTER * BADGE_CENTER,
        MASTER * BADGE_CENTER,
        MASTER * BADGE_RADIUS,
        MASTER * BADGE_RING,
        style,
    )
    return im


def render_banner(style: dict) -> Image.Image:
    bw, bh = BANNER
    m = BANNER_MASTER
    im = make_bg((bw * m, bh * m), style)
    d = ImageDraw.Draw(im)
    paste_cat(im, int(round(bh * BANNER_CAT_CANVAS * m)))
    # 徽标大小按高度缩放，贴右下角；和方形图标用同一套半径比例
    draw_badge(
        d,
        (bw - (1 - BADGE_CENTER) * bh) * m,
        BADGE_CENTER * bh * m,
        BADGE_RADIUS * bh * m,
        BADGE_RING * bh * m,
        style,
    )
    return im


def main() -> None:
    for key, style in STYLES.items():
        icon = render_icon(style)
        for dpi, size in DENSITIES.items():
            out_dir = OUT[key] / f"mipmap-{dpi}"
            out_dir.mkdir(parents=True, exist_ok=True)
            icon.resize((size, size), Image.LANCZOS).save(
                out_dir / "ic_launcher.png", optimize=True
            )
        banner = render_banner(style).resize(BANNER, Image.LANCZOS).convert("RGB")
        banner.save(OUT[key] / "mipmap-xhdpi/tv_banner.png", optimize=True)
        print(f"{key}: {', '.join(DENSITIES)} + xhdpi tv_banner -> {OUT[key]}")


if __name__ == "__main__":
    main()
