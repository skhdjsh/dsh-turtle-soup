# -*- coding: utf-8 -*-
"""战报卡片渲染：python share_card.py in.json out.png

输入 JSON：{title, kind, difficulty, score, rank, asked, seconds, hintsUsed, verdict}
"""
import json
import sys

from PIL import Image, ImageDraw, ImageFont

W, H = 720, 960
BG = (18, 16, 14)
CARD = (28, 25, 22)
LINE = (46, 40, 35)
TEXT = (242, 236, 228)
DIM = (168, 158, 147)
ACCENT = (216, 164, 107)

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


def render(data: dict, out_path: str) -> None:
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    d.rounded_rectangle((24, 24, W - 24, H - 24), radius=26, fill=CARD, outline=LINE, width=2)

    f_head = font(24)
    f_title = font(44, True)
    f_kind = font(26)
    f_score = font(128, True)
    f_rank = font(34, True)
    f_stats = font(24)
    f_foot = font(20)

    d.text((W // 2, 78), "海龟汤 · 本局战报", font=f_head, fill=DIM, anchor="mm")

    title = str(data.get("title") or "无名汤")
    lines = wrap(f"《{title}》", f_title, W - 140, d)
    y = 128
    for ln in lines[:3]:
        d.text((W // 2, y), ln, font=f_title, fill=TEXT, anchor="ma")
        y += 58

    diff = max(1, min(5, int(data.get("difficulty") or 3)))
    stars = "★" * diff + "☆" * (5 - diff)
    kind = str(data.get("kind") or "海龟汤")
    d.text((W // 2, y + 14), f"{stars}  {kind}", font=f_kind, fill=ACCENT, anchor="ma")

    div_y = y + 78
    d.line((90, div_y, W - 90, div_y), fill=LINE, width=2)

    score = data.get("score")
    if score is None or score == "":
        d.text((W // 2, div_y + 130), "未计分", font=font(72, True), fill=DIM, anchor="mm")
        rank = str(data.get("rank") or "")
        if rank:
            d.text((W // 2, div_y + 250), f"段位：{rank}", font=f_rank, fill=TEXT, anchor="mm")
    else:
        d.text((W // 2, div_y + 128), str(int(score)), font=f_score, fill=ACCENT, anchor="mm")
        rank = str(data.get("rank") or "")
        if rank:
            d.text((W // 2, div_y + 248), f"段位：{rank}", font=f_rank, fill=TEXT, anchor="mm")

    stats = "问了 %d 句 · 用时 %s · 提示 %d 次" % (
        int(data.get("asked") or 0), fmt_seconds(data.get("seconds")), int(data.get("hintsUsed") or 0)
    )
    d.text((W // 2, div_y + 340), stats, font=f_stats, fill=DIM, anchor="mm")

    verdict = str(data.get("verdict") or "").strip()
    if verdict:
        d.text((W // 2, div_y + 396), verdict, font=f_stats, fill=TEXT, anchor="mm")

    d.text((W // 2, H - 74), "dsh-turtle-soup · 海龟汤题库", font=f_foot, fill=DIM, anchor="mm")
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
