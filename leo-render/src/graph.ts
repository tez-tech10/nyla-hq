import type { Span } from "./timeline.js";

/** Builds the single-pass ffmpeg filtergraph: cut → reframe → subtitles → text → loudness. */
export interface GraphInput {
  spans: Span[] | null; // null = keep everything
  sourceDuration: number;
  aspect: string;
  out: { w: number; h: number };
  outDuration: number;
  hasAudio: boolean;
  assFile?: string;
  titleFile?: string;
  outroFile?: string;
  loudness: boolean;
  fontFile: string;
}

const sel = (spans: Span[]) => spans.map((s) => `between(t,${s.start.toFixed(3)},${s.end.toFixed(3)})`).join("+");

/** Escape a path for use as a filter option value. */
export const filterPath = (p: string) => p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");

export function buildGraph(g: GraphInput): string {
  const v: string[] = [];
  const a: string[] = [];

  if (g.spans) {
    v.push(`select='${sel(g.spans)}'`, "setpts=N/FRAME_RATE/TB");
    a.push(`aselect='${sel(g.spans)}'`, "asetpts=N/SR/TB");
  }

  const { w, h } = g.out;
  if (g.aspect !== "original") {
    const r = (w / h).toFixed(6);
    // Centre crop to the target ratio, then scale.
    v.push(`crop='if(gt(iw/ih,${r}),ih*${r},iw)':'if(gt(iw/ih,${r}),ih,iw/${r})'`);
  }
  v.push(`scale=${w}:${h}:flags=lanczos`, "setsar=1", "format=yuv420p");

  if (g.assFile) v.push(`ass=filename='${filterPath(g.assFile)}':fontsdir=/usr/share/fonts`);

  const font = filterPath(g.fontFile);
  const size = Math.round(h * (h > w ? 0.05 : 0.07));
  const box = `fontfile='${font}':fontsize=${size}:fontcolor=white:borderw=${Math.max(3, Math.round(size / 10))}:bordercolor=black:line_spacing=${Math.round(size / 4)}:x=(w-text_w)/2`;
  if (g.titleFile) v.push(`drawtext=${box}:textfile='${filterPath(g.titleFile)}':y=h*0.14:enable='lt(t,3)'`);
  if (g.outroFile) {
    const from = Math.max(0, g.outDuration - 3).toFixed(2);
    v.push(`drawtext=${box}:textfile='${filterPath(g.outroFile)}':y=(h-text_h)/2:enable='gte(t,${from})'`);
  }

  if (g.loudness) a.push("loudnorm=I=-14:TP=-1.5:LRA=11", "aresample=48000");

  const parts = [`[0:v]${v.join(",")}[v]`];
  if (g.hasAudio) parts.push(`[0:a]${a.length ? a.join(",") : "anull"}[a]`);
  return parts.join(";\n");
}
