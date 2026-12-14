# -*- coding: utf-8 -*-
"""战报卡片渲染：python share_card.py in.json out.png

输入 JSON：{title, kind, difficulty, score, rank, asked, seconds, hintsUsed, verdict, theme}
theme 支持 default / dafeiyu / phoebe，缺省 default。
"""
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

W, H = 720, 960
HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.join(HERE, "public", "assets")

THEMES = {
    "default": {
        "bg1": (18, 16, 14), "bg2": (26, 22, 19), "card": (28, 25, 22),
        "line": (46, 40, 35), "text": (242, 236, 228), "dim": (168, 158, 147),
        "accent": (216, 164, 107), "header": "海龟汤 · 本局战报",
        "avatar": None,
    },
    "dafeiyu": {
        "bg1": (234, 246, 255), "bg2": (247, 252, 255), "card": (255, 255, 255),
        "line": (214, 232, 255), "text": (34, 49, 79), "dim": (124, 141, 174),
        "accent": (76, 141, 246), "header": "大肥鱼 · 本局战报",
        "avatar": "avatar.png",
    },
    "phoebe": {
        "bg1": (255, 248, 234), "bg2": (246, 249, 255), "card": (255, 253, 247),
        "line": (239, 227, 203), "text": (63, 58, 46), "dim": (154, 143, 124),
        "accent": (201, 162, 74), "header": "菲比啾比 · 本局战报",
        "avatar": "phoebe-avatar.png",
    },
}

FONT_CANDIDATES = {
    False: [
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    ],
    True: [
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    ],
}


def font(size: int, bold: bool = False):
    for path in FONT_CANDIDATES[bold]:
        try:
            return ImageFont.truetype(path, size)
        except Exception:
            continue
    return ImageFont.load_default()


def wrap(text: str, fnt, max_w: int, draw):
    lines, cur = [], ""
    for ch in text or "":
        if ch == "\n":
            lines.append(cur)
            cur = ""
            continue
        if draw.textlength(cur + ch, font=fnt) > max_w and cur:
            lines.append(cur)
            cur = ch
        else:
            cur += ch
    if cur:
        lines.append(cur)
    return lines


def fmt_seconds(sec: int) -> str:
    sec = max(0, int(sec or 0))
    m, s = divmod(sec, 60)
    return f"{m} 分 {s} 秒" if m else f"{s} 秒"


def gradient_bg(top, bottom):
    base = Image.new("RGB", (1, H))
    px = base.load()
    for y in range(H):
        t = y / (H - 1)
        px[0, y] = (
            round(top[0] + (bottom[0] - top[0]) * t),
            round(top[1] + (bottom[1] - top[1]) * t),
            round(top[2] + (bottom[2] - top[2]) * t),
        )
    return base.resize((W, H))


def paste_round_avatar(img, name, size=96, pos=(W - 30 - 96, 30)):
    path = os.path.join(ASSETS, name)
    if not os.path.exists(path):
        return
    try:
        av = Image.open(path).convert("RGB")
        av = av.resize((size, size))
        mask = Image.new("L", (size, size), 0)
        ImageDraw.Draw(mask).ellipse((0, 0, size - 1, size - 1), fill=255)
        img.paste(av, pos, mask)
        d = ImageDraw.Draw(img)
        d.ellipse((pos[0], pos[1], pos[0] + size - 1, pos[1] + size - 1),
                  outline=(255, 255, 255), width=3)
    except Exception:
        pass


def render(data: dict, out_path: str) -> None:
    theme = THEMES.get(str(data.get("theme") or "default"), THEMES["default"])
    bg1, bg2 = theme["bg1"], theme["bg2"]
    card, line = theme["card"], theme["line"]
    textc, dim, accent = theme["text"], theme["dim"], theme["accent"]

    img = gradient_bg(bg1, bg2)
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((24, 24, W - 24, H - 24), radius=26, fill=card, outline=line, width=2)

    if theme.get("avatar"):
        paste_round_avatar(img, theme["avatar"])

    f_head = font(24)
    f_title = font(44, True)
    f_kind = font(26)
    f_score = font(128, True)
    f_rank = font(34, True)
    f_stats = font(24)
    f_foot = font(20)

    d.text((W // 2, 78), theme["header"], font=f_head, fill=dim, anchor="mm")

    title = str(data.get("title") or "无名汤")
    lines = wrap(f"《{title}》", f_title, W - 140, d)
    y = 128
    for ln in lines[:3]:
        d.text((W // 2, y), ln, font=f_title, fill=textc, anchor="ma")
        y += 58

    diff = max(1, min(5, int(data.get("difficulty") or 3)))
    stars = "★" * diff + "☆" * (5 - diff)
    kind = str(data.get("kind") or "海龟汤")
    d.text((W // 2, y + 14), f"{stars}  {kind}", font=f_kind, fill=accent, anchor="ma")

    div_y = y + 78
    d.line((90, div_y, W - 90, div_y), fill=line, width=2)

    score = data.get("score")
    if score is None or score == "":
        d.text((W // 2, div_y + 130), "未计分", font=font(72, True), fill=dim, anchor="mm")
        rank = str(data.get("rank") or "")
        if rank:
            d.text((W // 2, div_y + 250), f"段位：{rank}", font=f_rank, fill=textc, anchor="mm")
    else:
        d.text((W // 2, div_y + 128), str(int(score)), font=f_score, fill=accent, anchor="mm")
        rank = str(data.get("rank") or "")
        if rank:
            d.text((W // 2, div_y + 248), f"段位：{rank}", font=f_rank, fill=textc, anchor="mm")

    stats = "问了 %d 句 · 用时 %s · 提示 %d 次" % (
        int(data.get("asked") or 0), fmt_seconds(data.get("seconds")), int(data.get("hintsUsed") or 0)
    )
    d.text((W // 2, div_y + 340), stats, font=f_stats, fill=dim, anchor="mm")

    verdict = str(data.get("verdict") or "").strip()
    if verdict:
        d.text((W // 2, div_y + 396), verdict, font=f_stats, fill=textc, anchor="mm")

    d.text((W // 2, H - 74), "dsh-turtle-soup · 海龟汤题库", font=f_foot, fill=dim, anchor="mm")
    img.save(out_path, "PNG", optimize=True)


def main() -> None:
    if len(sys.argv) < 3:
        print("usage: share_card.py in.json out.png", file=sys.stderr)
        sys.exit(2)
    with open(sys.argv[1], encoding="utf-8-sig") as f:
        data = json.load(f)
    render(data, sys.argv[2])


if __name__ == "__main__":
    main()
