"""Printable QR anchors at exact physical size.

The QR payload is a URL that opens the AR app on the right map, so any phone
camera can launch it. Inside AR the same code gives an exact pose fix.
"""

from __future__ import annotations

import io

import qrcode
from PIL import Image, ImageDraw, ImageFont

from . import config

DPI = 300


def anchor_url(map_id: str, anchor_id: str) -> str:
    return f"{config.PUBLIC_URL}/ar?map={map_id}&anchor={anchor_id}"


def _code_image(payload: str, side_px: int) -> Image.Image:
    qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=10, border=0)
    qr.add_data(payload)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white").convert("L")
    # Nearest-neighbour keeps modules crisp; the code area is exactly side_px.
    return img.resize((side_px, side_px), Image.NEAREST)


def _font(size: int) -> ImageFont.ImageFont:
    for name in ("arial.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def render_sheet(map_name: str, anchor_label: str, anchor_id: str, map_id: str, size_m: float) -> Image.Image:
    side = round(size_m / 0.0254 * DPI)
    quiet = round(side * 4 / 29)  # about four modules of white space
    margin = round(0.015 / 0.0254 * DPI)
    text_h = round(0.035 / 0.0254 * DPI)
    w = side + 2 * (quiet + margin)
    h = w + text_h
    page = Image.new("L", (w, h), 255)
    page.paste(_code_image(anchor_url(map_id, anchor_id), side), (margin + quiet, margin + quiet))

    d = ImageDraw.Draw(page)
    # Thin cut line around the quiet zone.
    d.rectangle([margin // 2, margin // 2, w - margin // 2, w - margin // 2], outline=180, width=2)
    font = _font(max(18, text_h // 3))
    small = _font(max(14, text_h // 5))
    d.text((margin, w + 4), f"{anchor_label}  ·  {map_name}", fill=0, font=font)
    d.text((margin, w + 4 + text_h // 2), f"Print at 100%. Code side = {size_m * 100:.1f} cm. Mount flat, upright.", fill=90, font=small)
    return page


def to_bytes(img: Image.Image, fmt: str) -> bytes:
    buf = io.BytesIO()
    if fmt == "pdf":
        img.convert("RGB").save(buf, "PDF", resolution=DPI)
    else:
        img.save(buf, "PNG", dpi=(DPI, DPI))
    return buf.getvalue()
