/** Pure timeline maths: which source seconds survive the edit, and where each lands in the output. */

export interface Span {
  start: number;
  end: number;
}

export interface Word {
  w: string;
  s: number;
  e: number;
}

export interface Cue {
  start: number;
  end: number;
  text: string;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Sort, clamp to [0, duration], drop empty, merge overlapping or touching spans. */
export function normalize(spans: Span[], duration: number): Span[] {
  const clean = spans
    .map((s) => ({ start: Math.max(0, Math.min(s.start, duration)), end: Math.max(0, Math.min(s.end, duration)) }))
    .filter((s) => s.end - s.start > 0.05)
    .sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const s of clean) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end + 0.01) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out.map((s) => ({ start: round3(s.start), end: round3(s.end) }));
}

/** Speech spans = everything that is not silence, with a little padding so words aren't clipped. */
export function speechSpans(silences: Span[], duration: number, pad = 0.15): Span[] {
  const out: Span[] = [];
  let cursor = 0;
  for (const s of normalize(silences, duration)) {
    const end = Math.min(duration, s.start + pad);
    if (end > cursor) out.push({ start: cursor, end });
    cursor = s.end >= duration ? duration : Math.max(cursor, s.end - pad);
  }
  if (cursor < duration) out.push({ start: cursor, end: duration });
  return normalize(out, duration);
}

export function intersect(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i]!.start, b[j]!.start);
    const end = Math.min(a[i]!.end, b[j]!.end);
    if (end > start) out.push({ start, end });
    if (a[i]!.end < b[j]!.end) i++;
    else j++;
  }
  return out;
}

export function totalLength(spans: Span[]): number {
  return round3(spans.reduce((s, x) => s + (x.end - x.start), 0));
}

/** Trim the span list so the output is at most `max` seconds long. */
export function capLength(spans: Span[], max: number | undefined): Span[] {
  if (!max) return spans;
  const out: Span[] = [];
  let left = max;
  for (const s of spans) {
    if (left <= 0) break;
    const len = s.end - s.start;
    out.push(len <= left ? s : { start: s.start, end: round3(s.start + left) });
    left -= len;
  }
  return out;
}

/** Output time for a source time, or null if that moment was cut. */
export function mapTime(t: number, spans: Span[]): number | null {
  let offset = 0;
  for (const s of spans) {
    if (t >= s.start && t <= s.end) return round3(offset + (t - s.start));
    offset += s.end - s.start;
  }
  return null;
}

/** Keep the words whose middle survives the edit, moved onto the output timeline. */
export function remapWords(words: Word[], spans: Span[]): Word[] {
  const out: Word[] = [];
  for (const w of words) {
    const mid = (w.s + w.e) / 2;
    const span = spans.find((s) => mid >= s.start && mid <= s.end);
    if (!span) continue;
    const s = mapTime(Math.max(w.s, span.start), spans);
    const e = mapTime(Math.min(w.e, span.end), spans);
    if (s !== null && e !== null && e >= s) out.push({ w: w.w, s, e });
  }
  return out;
}

/** Move segment-level cues onto the output timeline (used when the transcript has no word times). */
export function remapCues(cues: Cue[], spans: Span[]): Cue[] {
  const out: Cue[] = [];
  for (const c of cues) {
    for (const s of spans) {
      const start = Math.max(c.start, s.start);
      const end = Math.min(c.end, s.end);
      if (end - start < 0.3) continue;
      const a = mapTime(start, spans);
      const b = mapTime(end, spans);
      if (a !== null && b !== null) out.push({ start: a, end: b, text: c.text });
      break; // a cue is shown once, in the first surviving part
    }
  }
  return out;
}

/** Group words into short subtitle cues: max chars, max seconds, and a break on long pauses. */
export function wordsToCues(words: Word[], maxChars = 32, maxSec = 2.6, gap = 0.6): Cue[] {
  const cues: Cue[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    cues.push({ start: cur[0]!.s, end: Math.max(cur[cur.length - 1]!.e, cur[0]!.s + 0.4), text: cur.map((w) => w.w).join(" ").trim() });
    cur = [];
  };
  for (const w of words) {
    if (cur.length) {
      const text = cur.map((x) => x.w).join(" ") + " " + w.w;
      const tooLong = text.length > maxChars;
      const tooSlow = w.e - cur[0]!.s > maxSec;
      const paused = w.s - cur[cur.length - 1]!.e > gap;
      const sentenceEnd = /[.!?]$/.test(cur[cur.length - 1]!.w);
      if (tooLong || tooSlow || paused || sentenceEnd) flush();
    }
    cur.push(w);
  }
  flush();
  // Never overlap: end each cue before the next starts.
  for (let i = 0; i < cues.length - 1; i++) cues[i]!.end = Math.min(cues[i]!.end, cues[i + 1]!.start);
  return cues;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

function clock(t: number, sep: string, msDigits: 2 | 3): string {
  const ms = Math.round(t * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const frac = msDigits === 3 ? pad(ms % 1000, 3) : pad(Math.floor((ms % 1000) / 10));
  return msDigits === 3 ? `${pad(h)}:${pad(m)}:${pad(s)}${sep}${frac}` : `${h}:${pad(m)}:${pad(s)}${sep}${frac}`;
}

export function toSrt(cues: Cue[]): string {
  return cues.map((c, i) => `${i + 1}\n${clock(c.start, ",", 3)} --> ${clock(c.end, ",", 3)}\n${c.text}\n`).join("\n");
}

export type SubStyle = "clean" | "bold";

export function toAss(cues: Cue[], width: number, height: number, style: SubStyle): string {
  const vertical = height > width;
  const size = Math.round(height * (style === "bold" ? (vertical ? 0.048 : 0.062) : vertical ? 0.036 : 0.048));
  const outline = style === "bold" ? Math.max(3, Math.round(size / 9)) : Math.max(2, Math.round(size / 16));
  const marginV = Math.round(height * (vertical ? 0.2 : 0.07));
  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,DejaVu Sans,${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,${style === "bold" ? -1 : 0},0,0,0,100,100,0,0,1,${outline},${style === "bold" ? 0 : 1},2,${Math.round(width * 0.06)},${Math.round(width * 0.06)},${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const esc = (t: string) => t.replace(/\\/g, "\\\\").replace(/[{}]/g, "").replace(/\r?\n/g, "\\N");
  const lines = cues.map(
    (c) => `Dialogue: 0,${clock(c.start, ".", 2)},${clock(c.end, ".", 2)},Default,,0,0,0,,${esc(style === "bold" ? c.text.toUpperCase() : c.text)}`,
  );
  return header.concat(lines).join("\n") + "\n";
}

/** Output frame size for an aspect choice, from the (rotation-corrected) source size. Always even. */
export function outputSize(aspect: string, srcW: number, srcH: number): { w: number; h: number } {
  const fixed: Record<string, [number, number]> = { "9:16": [1080, 1920], "16:9": [1920, 1080], "1:1": [1080, 1080], "4:5": [1080, 1350] };
  if (fixed[aspect]) return { w: fixed[aspect]![0], h: fixed[aspect]![1] };
  const scale = Math.min(1, 1920 / Math.max(srcW, srcH));
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { w: even(srcW), h: even(srcH) };
}

/** Wrap a title for drawtext (which has no automatic wrapping). */
export function wrapText(text: string, maxLine: number): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.trim().split(/\s+/)) {
    if (line && (line + " " + word).length > maxLine) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.join("\n");
}
