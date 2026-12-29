#!/usr/bin/env python3
"""Generate installer assets from ../icon.png: multi-size .ico + MUI2 bitmaps.

Run:  python3 installer/make-assets.py   (from the goose-chrome directory)
Requires Pillow. Outputs into installer/: uranium-browser.ico, welcome.bmp,
header.bmp. No emojis; plain branding on the icon's own dark background.
"""
import os
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ICON = os.path.join(HERE, "..", "icon.png")
BG = (10, 26, 17)          # matches icon.png dark-green background
FG = (232, 234, 237)
ACCENT = (87, 217, 119)
FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"


def font(path, size):
    try:
        return ImageFont.truetype(path, size)
    except OSError:
        return ImageFont.load_default()


def main():
    icon = Image.open(ICON).convert("RGBA")

    # Multi-size Windows icon (16..256). Pillow embeds PNG-compressed
    # entries for the large sizes, which Windows Vista+ handles natively.
    sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64),
             (128, 128), (256, 256)]
    icon.save(os.path.join(HERE, "uranium-browser.ico"), format="ICO",
              sizes=sizes)

    # MUI2 welcome/finish side bitmap: 164x314.
    welcome = Image.new("RGB", (164, 314), BG)
    d = ImageDraw.Draw(welcome)
    art = icon.resize((120, 120), Image.LANCZOS)
    welcome.paste(art, ((164 - 120) // 2, 36), art)
    for text, y, f, colour in (
        ("Uranium", 172, font(FONT_BOLD, 26), FG),
        ("Browser", 202, font(FONT_BOLD, 26), FG),
        ("Fast. Private.", 244, font(FONT, 13), ACCENT),
        ("Yours.", 264, font(FONT, 13), ACCENT),
    ):
        w = d.textlength(text, font=f)
        d.text(((164 - w) / 2, y), text, font=f, fill=colour)
    welcome.save(os.path.join(HERE, "welcome.bmp"), format="BMP")

    # MUI2 header bitmap: 150x57, right-aligned in the header.
    header = Image.new("RGB", (150, 57), BG)
    d = ImageDraw.Draw(header)
    art = icon.resize((44, 44), Image.LANCZOS)
    header.paste(art, (98, 6), art)
    d.text((8, 12), "Uranium", font=font(FONT_BOLD, 15), fill=FG)
    d.text((8, 31), "Browser", font=font(FONT_BOLD, 15), fill=ACCENT)
    header.save(os.path.join(HERE, "header.bmp"), format="BMP")

    print("wrote uranium-browser.ico, welcome.bmp, header.bmp")


if __name__ == "__main__":
    main()
