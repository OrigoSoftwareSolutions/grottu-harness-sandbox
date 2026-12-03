#!/usr/bin/env python3
"""Generate the Grotta brand assets and palette from source-art/grotta-logo.png.

Outputs (build/out/):
  mark.webp       the swirl mark cut out of the mint background (transparent, 256 px)
  wordmark.png    the "Grotta" lettering as a single-colour alpha shape (used as a CSS mask)
  icon.png        256 px plugin icon (mark on transparent)
  palette.json    replacement colour ramps and the override token table
  preview.png     contact sheet for checking the cut-out on light and dark backgrounds

Run with a Python that has Pillow and numpy:  python3 build/make_assets.py
"""
import json
import math
import os
import sys

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SRC = os.path.join(ROOT, "source-art", "grotta-logo.png")
OUT = os.path.join(HERE, "out")
os.makedirs(OUT, exist_ok=True)

# Geometry measured from the source image (1254 x 1254): mark above, wordmark below, empty row 964 between.
MARK_BOX = (173, 57, 1081, 964)        # x0, y0, x1, y1 (exclusive)
WORD_BOX = (238, 965, 1011, 1178)
SPLIT_ROW = 964

img = Image.open(SRC).convert("RGB")
arr = np.asarray(img).astype(np.float64)


def corner_background(a):
    cs = [a[:20, :20], a[:20, -20:], a[-20:, :20], a[-20:, -20:]]
    return np.median(np.concatenate([c.reshape(-1, 3) for c in cs]), axis=0)


BG = corner_background(arr)


def cutout(box, ramp_full):
    """Cut a region out of the background using colour distance as alpha, then remove background bleed."""
    x0, y0, x1, y1 = box
    region = arr[y0:y1, x0:x1]
    d = np.sqrt(((region - BG) ** 2).sum(axis=2))
    alpha = np.clip(d / ramp_full, 0.0, 1.0)
    a3 = alpha[..., None]
    # Un-premultiply against the background so edge pixels carry the ink colour, not a mint halo.
    with np.errstate(divide="ignore", invalid="ignore"):
        rgb = np.where(a3 > 0.02, (region - (1.0 - a3) * BG) / np.maximum(a3, 1e-6), region)
    rgb = np.clip(rgb, 0, 255)
    out = np.dstack([rgb, alpha * 255.0]).astype(np.uint8)
    return Image.fromarray(out, "RGBA")


# ---------------------------------------------------------------- mark
mark = cutout(MARK_BOX, ramp_full=200.0)
# Pad to a square canvas so the slot can scale it uniformly.
w, h = mark.size
side = max(w, h)
square = Image.new("RGBA", (side, side), (0, 0, 0, 0))
square.paste(mark, ((side - w) // 2, (side - h) // 2))
mark_256 = square.resize((256, 256), Image.LANCZOS)
mark_256.save(os.path.join(OUT, "mark.webp"), "WEBP", quality=92, method=6, exact=True)
mark_256.save(os.path.join(OUT, "icon.png"), "PNG", optimize=True)

# ---------------------------------------------------------------- wordmark: one flat colour, alpha carries the shape
word = cutout(WORD_BOX, ramp_full=300.0)
wa = np.asarray(word).copy()
wa[..., 0:3] = (15, 57, 38)   # flat ink; the UI recolours it through CSS mask + currentColor
word_flat = Image.fromarray(wa, "RGBA")
ww, wh = word_flat.size
target_h = 96
word_small = word_flat.resize((round(ww * target_h / wh), target_h), Image.LANCZOS)
word_small.save(os.path.join(OUT, "wordmark.png"), "PNG", optimize=True)

# ---------------------------------------------------------------- colour maths (OKLab / OKLCH)


def srgb_to_lin(c):
    c = c / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def lin_to_srgb(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.0031308, 12.92 * c, 1.055 * (c ** (1 / 2.4)) - 0.055) * 255.0


def rgb_to_oklab(rgb):
    r, g, b = srgb_to_lin(np.array(rgb, dtype=np.float64))
    l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
    m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
    s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
    l_, m_, s_ = np.cbrt(l), np.cbrt(m), np.cbrt(s)
    return (
        0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
        1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
        0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
    )


def oklab_to_rgb(L, a, b):
    l_ = L + 0.3963377774 * a + 0.2158037573 * b
    m_ = L - 0.1055613458 * a - 0.0638541728 * b
    s_ = L - 0.0894841775 * a - 1.2914855480 * b
    l, m, s = l_ ** 3, m_ ** 3, s_ ** 3
    r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
    g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
    bb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    return np.array([r, g, bb])


def rgb_to_oklch(rgb):
    L, a, b = rgb_to_oklab(rgb)
    return L, math.hypot(a, b), math.degrees(math.atan2(b, a)) % 360


def in_gamut(L, C, H):
    a, b = C * math.cos(math.radians(H)), C * math.sin(math.radians(H))
    lin = oklab_to_rgb(L, a, b)
    return bool(np.all(lin >= -1e-4) and np.all(lin <= 1 + 1e-4))


def max_chroma(L, H):
    lo, hi = 0.0, 0.4
    for _ in range(30):
        mid = (lo + hi) / 2
        if in_gamut(L, mid, H):
            lo = mid
        else:
            hi = mid
    return lo


def oklch_to_hex(L, C, H):
    a, b = C * math.cos(math.radians(H)), C * math.sin(math.radians(H))
    rgb = lin_to_srgb(oklab_to_rgb(L, a, b))
    return "#%02x%02x%02x" % tuple(int(round(float(x))) for x in np.clip(rgb, 0, 255))


def contrast(hex1, hex2):
    def lum(h):
        v = srgb_to_lin(np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float64))
        return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]
    a, b = lum(hex1), lum(hex2)
    hi, lo = max(a, b), min(a, b)
    return (hi + 0.05) / (lo + 0.05)


def parse_rgb(text):
    t = text.strip()
    if t.startswith("#"):
        return [int(t[i:i + 2], 16) for i in (1, 3, 5)]
    nums = [float(x) for x in t[t.index("(") + 1:t.index(")")].replace("/", " ").replace(",", " ").split()[:3]]
    return nums


# ---------------------------------------------------------------- ramps taken from the shipped theme
SHIPPED = {
    "neutral-bluish": {
        "00": "rgb(255, 255, 255)", "50": "rgb(249, 250, 251)", "55": "rgb(245, 247, 250)", "60": "rgb(245, 246, 247)",
        "75": "rgb(241, 243, 245)", "90": "rgb(237, 240, 244)", "100": "rgb(235, 238, 242)", "150": "rgb(233, 236, 242)",
        "200": "rgb(225, 229, 238)", "300": "rgb(207, 211, 214)", "310": "rgb(202, 210, 219)", "400": "rgb(173, 178, 184)",
        "500": "rgb(151, 157, 166)", "600": "rgb(129, 133, 140)", "700": "rgb(97, 102, 107)", "750": "rgb(67, 69, 74)",
        "800": "rgb(53, 54, 56)", "850": "rgb(44, 44, 46)", "875": "rgb(35, 35, 36)", "900": "rgb(27, 27, 28)",
        "950": "rgb(21, 21, 23)", "1000": "rgb(15, 17, 21)",
    },
    "neutral": {
        "00": "rgb(255, 255, 255)", "50": "rgb(250, 250, 250)", "100": "rgb(245, 245, 245)", "150": "rgb(237, 237, 237)",
        "200": "rgb(229, 229, 229)", "250": "rgb(220, 220, 220)", "300": "rgb(212, 212, 212)", "400": "rgb(162, 164, 166)",
        "500": "rgb(127, 130, 135)", "550": "rgb(101, 103, 107)", "600": "rgb(84, 85, 87)", "700": "rgb(60, 60, 61)",
        "800": "rgb(41, 41, 41)", "850": "rgb(33, 33, 35)", "900": "rgb(15, 15, 15)", "1000": "rgb(0, 0, 0)",
    },
    "deepseek": {
        "50": "rgb(237, 243, 254)", "100": "rgb(228, 237, 253)", "200": "rgb(211, 226, 255)", "300": "rgb(183, 200, 254)",
        "400": "rgb(122, 170, 255)", "450": "rgb(86, 134, 254)", "500": "rgb(65, 118, 230)", "600": "rgb(72, 104, 178)",
        "800": "rgb(52, 65, 91)", "900": "rgb(40, 49, 66)",
    },
}

# Brand hue read from the logo's mid greens (measured hue 140-160 degrees in HSL; OKLCH hue computed below).
LOGO_GREENS = ["#286848", "#387858", "#185838", "#184828"]
logo_hues = [rgb_to_oklch(parse_rgb(c))[2] for c in LOGO_GREENS]
BRAND_HUE = float(np.mean(logo_hues))

MINT = "#e7f9ed"   # the logo's own background, used as the sidebar / canvas tint
mint_L, mint_C, mint_H = rgb_to_oklch(parse_rgb(MINT))


def smooth(x, a, b):
    t = min(max((x - a) / (b - a), 0.0), 1.0)
    return t * t * (3 - 2 * t)


def tint(L, kind):
    """Chroma factor (share of the in-gamut maximum) by lightness: faint in the greys, richer in the accent."""
    if kind == "accent":
        return 0.62
    if kind == "neutral":
        return 0.10 + 0.30 * smooth(L, 0.88, 0.98) + 0.10 * (1 - smooth(L, 0.15, 0.45))
    # neutral-bluish carries the surfaces: mint at the light end, forest-black at the dark end
    return 0.12 + 0.42 * smooth(L, 0.86, 0.985) + 0.14 * (1 - smooth(L, 0.12, 0.45))


# The sidebar step is anchored to the logo's mint, which is a little darker than the shipped step 50.
# Steps below it are lowered by the same amount near the light end, tapering to nothing in the mid tones,
# so the ramp keeps its order (lighter steps stay lighter) and every alias keeps its meaning.
SURFACE_SHIFT = rgb_to_oklch(parse_rgb(SHIPPED["neutral-bluish"]["50"]))[0] - mint_L

ramps = {}
for name, steps in SHIPPED.items():
    kind = "accent" if name == "deepseek" else ("neutral" if name == "neutral" else "surface")
    out = {}
    for step, text in steps.items():
        L, _, _ = rgb_to_oklch(parse_rgb(text))
        if name == "neutral-bluish" and step not in ("00", "50"):
            L = L - SURFACE_SHIFT * smooth(L, 0.85, 0.97)
        if L > 0.995 or L < 0.01:       # pure white / pure black keep their meaning
            out[step] = oklch_to_hex(L, 0.0, BRAND_HUE) if L < 0.01 else "#ffffff"
            continue
        C = max_chroma(L, BRAND_HUE) * tint(L, kind)
        out[step] = oklch_to_hex(L, C, BRAND_HUE)
    ramps[name] = out

# Explicit anchors that carry the brand: the canvas, the sidebar, the label ink and the deepest dark surface.
ramps["neutral-bluish"]["00"] = "#f6fcf8"        # app canvas: a breath of mint rather than flat white
ramps["neutral-bluish"]["50"] = MINT             # sidebar and rails: the logo's own mint
ramps["neutral-bluish"]["950"] = "#0c1b14"       # dark canvas
ramps["deepseek"]["500"] = "#2a7a52"             # accent, light mode
ramps["deepseek"]["400"] = "#52c08a"             # accent, dark mode
ramps["deepseek"]["450"] = "#3d9d6b"
ramps["deepseek"]["600"] = "#22654a"
ramps["deepseek"]["800"] = "#1b4733"
ramps["deepseek"]["900"] = "#143527"

# ---------------------------------------------------------------- contrast checks against the aliases the UI uses
checks = [
    ("label-primary on canvas (light)", "#0f3926", ramps["neutral-bluish"]["00"], 7.0),
    ("label-secondary on canvas (light)", ramps["neutral-bluish"]["700"], ramps["neutral-bluish"]["00"], 4.5),
    ("label-primary on sidebar (light)", "#0f3926", ramps["neutral-bluish"]["50"], 7.0),
    ("label-secondary on sidebar (light)", ramps["neutral-bluish"]["700"], ramps["neutral-bluish"]["50"], 4.5),
    ("label-primary on canvas (dark)", ramps["neutral-bluish"]["50"], ramps["neutral-bluish"]["950"], 7.0),
    ("label-secondary on canvas (dark)", ramps["neutral-bluish"]["300"], ramps["neutral-bluish"]["950"], 4.5),
    ("accent text on canvas (light)", ramps["deepseek"]["500"], ramps["neutral-bluish"]["00"], 4.5),
    ("accent text on canvas (dark)", ramps["deepseek"]["400"], ramps["neutral-bluish"]["950"], 4.5),
    ("button label on primary fill (light)", ramps["neutral-bluish"]["00"], "#0f3926", 7.0),
]
print("contrast checks (ratio, wanted):")
bad = 0
for label, fg, bg, want in checks:
    ratio = contrast(fg, bg)
    flag = "ok " if ratio >= want else "LOW"
    bad += ratio < want
    print("  %s %-42s %5.2f (>= %.1f)  %s on %s" % (flag, label, ratio, want, fg, bg))

# ---------------------------------------------------------------- override table (static ramps are mode-invariant)
tokens = {}
for ramp, steps in ramps.items():
    for step, hexv in steps.items():
        tokens["--dsw-static-%s-%s" % (ramp, step)] = {"light": hexv, "dark": hexv}

# Text ink: the wordmark green. Set on the three aliases that carry it (light mode) instead of on ramp step 1000,
# because step 1000 must stay the darkest step: the dark theme uses it as text on light buttons.
INK = "#0f3926"
for alias in ("--dsw-alias-label-primary", "--dsw-alias-brand-primary", "--dsw-alias-brand-text"):
    tokens[alias] = {"light": INK, "dark": ramps["neutral-bluish"]["50"]}

# Alias tokens that hold literal navy tints (not ramp lookups): restate them green. Dark values come from the shipped dark block.
tokens["--dsw-alias-interactive-bg-active"] = {"light": "rgba(24, 72, 40, 0.10)", "dark": "rgba(255, 255, 255, 0.16)"}
tokens["--dsw-alias-interactive-bg-hover-accent"] = {"light": "rgba(24, 72, 40, 0.14)", "dark": "rgba(255, 255, 255, 0.24)"}
tokens["--dsw-alias-interactive-bg-hover"] = {"light": "rgba(24, 72, 40, 0.06)", "dark": "rgba(255, 255, 255, 0.08)"}

with open(os.path.join(OUT, "palette.json"), "w") as f:
    json.dump({"brandHue": BRAND_HUE, "mint": MINT, "ramps": ramps, "tokens": tokens, "contrastLow": int(bad)}, f, indent=2)

# ---------------------------------------------------------------- contact sheet for checking the cut-out
sheet = Image.new("RGBA", (256 * 3 + 40, 256 + 20 + 100), (255, 255, 255, 255))
for i, (bg, label) in enumerate([("#f6fcf8", "light"), ("#e7f9ed", "mint"), ("#0c1b14", "dark")]):
    tile = Image.new("RGBA", (256, 256), bg)
    tile.alpha_composite(mark_256)
    sheet.paste(tile, (10 + i * 266, 10))
    strip = Image.new("RGBA", (256, 100), bg)
    ink = Image.new("RGBA", word_small.size, (231, 249, 237, 255) if bg == "#0c1b14" else (15, 57, 38, 255))
    ink.putalpha(word_small.getchannel("A"))
    strip.alpha_composite(ink.resize((round(word_small.size[0] * 60 / word_small.size[1]), 60)), (10, 20))
    sheet.paste(strip, (10 + i * 266, 276))
sheet.convert("RGB").save(os.path.join(OUT, "preview.png"))

print("\nbackground sampled:", "#%02x%02x%02x" % tuple(int(x) for x in BG), "| brand hue (OKLCH): %.1f" % BRAND_HUE)
print("assets:", ", ".join("%s %d B" % (n, os.path.getsize(os.path.join(OUT, n))) for n in ("mark.webp", "wordmark.png", "icon.png")))
sys.exit(0)
