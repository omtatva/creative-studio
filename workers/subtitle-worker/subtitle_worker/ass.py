"""ASS subtitle file with the three house looks. Sizes are defined for a 1080-pixel-tall frame and scaled to the real video."""
from __future__ import annotations

from dataclasses import dataclass

from .cues import Cue, CueRules, wrap_lines


@dataclass(frozen=True)
class Look:
    name: str
    primary: str      # text colour  &HAABBGGRR
    box_or_outline: str  # outline colour (style yellow) or box colour (boxed styles)
    border_style: int  # 1 = outline, 3 = opaque box
    border_px: int    # outline thickness, or box padding
    max_lines: int
    max_line_chars: int


LOOKS = {
    # yellow text, dark outline, no box, up to two lines
    "yellow": Look("yellow", "&H0000FFFF", "&H00000000", 1, 4, 2, 28),
    # black text on a solid white box, up to two lines
    "solid": Look("solid", "&H00000000", "&H00FFFFFF", 3, 10, 2, 28),
    # one line of black text on a see-through white box
    "house": Look("house", "&H00000000", "&H80FFFFFF", 3, 8, 1, 46),
}


def rules_for(style: str) -> CueRules:
    look = LOOKS[style]
    return CueRules(max_words=7 if look.max_lines > 1 else 8, max_line_chars=look.max_line_chars, max_lines=look.max_lines)


def _ts(t: float) -> str:
    cs = int(round(t * 100))
    h, cs = divmod(cs, 360_000)
    m, cs = divmod(cs, 6000)
    s, cs = divmod(cs, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def to_ass(cues: list[Cue], style: str, width: int = 1080, height: int = 1080, font: str = "Arial", font_px: float = 0.05) -> str:
    look = LOOKS[style]
    k = height / 1080
    size = round(height * font_px)
    margin_v = round(height * 0.08)
    margin_h = round(width * 0.12)
    outline = round(look.border_px * k)
    r = rules_for(style)
    head = (
        "[Script Info]\nScriptType: v4.00+\nWrapStyle: 2\nScaledBorderAndShadow: yes\n"
        f"PlayResX: {width}\nPlayResY: {height}\n\n"
        "[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, "
        "ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: Feedo,{font},{size},{look.primary},&H000000FF,{look.box_or_outline},{look.box_or_outline},-1,0,0,0,100,100,0,0,"
        f"{look.border_style},{outline},0,2,{margin_h},{margin_h},{margin_v},1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    lines = []
    for c in cues:
        text = r"\N".join(wrap_lines(c.text, r.max_line_chars, r.max_lines)).replace("{", "(").replace("}", ")")
        lines.append(f"Dialogue: 0,{_ts(c.start)},{_ts(c.end)},Feedo,,0,0,0,,{text}")
    return head + "\n".join(lines) + "\n"
