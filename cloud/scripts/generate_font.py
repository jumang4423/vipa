"""Pack the handset's Misaki Gothic glyphs for private Story previews."""

import base64
import json
from pathlib import Path

from PIL import ImageFont

ROOT = Path(__file__).resolve().parents[1]
FONT = ROOT.parent / "app/src/os/vipa/kiosk/assets/misaki_gothic.ttf"


def generate():
    font = ImageFont.truetype(FONT, 8, layout_engine=ImageFont.Layout.BASIC)
    chars = []
    data = bytearray()
    for code in range(32, 0x10000):
        if 0xD800 <= code < 0xE000:
            continue
        char = chr(code)
        glyph, (left, top) = font.getmask2(char, mode="1")
        width, height = glyph.size
        if not height and char not in (" ", "　"):
            continue
        rows = bytearray(8)
        for y in range(height):
            for x in range(width):
                if glyph[y * width + x] and 0 <= x + left < 8 and 0 <= y + top < 8:
                    rows[y + top] |= 1 << (x + left)
        chars.append(char)
        data.append(round(font.getlength(char)))
        data.extend(rows)
    target = ROOT / "generated/font.js"
    target.parent.mkdir(exist_ok=True)
    target.write_text(
        "// Misaki Gothic (美咲ゴシック), copyright © 2002–2021 Num Kadoma.\n"
        f"export const chars = {json.dumps(''.join(chars), ensure_ascii=False)};\n"
        f'export const glyphs = "{base64.b64encode(data).decode()}";\n'
    )


if __name__ == "__main__":
    generate()
