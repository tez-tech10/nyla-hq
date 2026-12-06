import { spawn } from "node:child_process";
import type { Span } from "./timeline.js";

export interface Probe {
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

/** Runs a process; rejects with the stderr tail on failure. onLine gets stdout lines (ffmpeg -progress). */
export function run(cmd: string, args: string[], onLine?: (line: string) => void): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let partial = "";
    p.stdout.on("data", (d: Buffer) => {
      const s = d.toString();
      if (onLine) {
        partial += s;
        const lines = partial.split("\n");
        partial = lines.pop() ?? "";
        lines.forEach(onLine);
      } else stdout += s;
    });
    p.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exited ${code}: ${stderr.split("\n").slice(-8).join(" | ")}`));
    });
  });
}

export async function probe(file: string): Promise<Probe> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file]);
  const info = JSON.parse(stdout);
  const video = (info.streams ?? []).find((s: any) => s.codec_type === "video");
  if (!video) throw new Error("No video stream in that file.");
  const rotation = Math.abs(
    Number(video.tags?.rotate ?? (video.side_data_list ?? []).find((d: any) => d.rotation !== undefined)?.rotation ?? 0),
  );
  const swap = rotation === 90 || rotation === 270;
  return {
    duration: Number(info.format?.duration ?? video.duration ?? 0),
    width: swap ? video.height : video.width,
    height: swap ? video.width : video.height,
    hasAudio: (info.streams ?? []).some((s: any) => s.codec_type === "audio"),
  };
}

/** Silence ranges from ffmpeg's silencedetect. */
export async function detectSilences(file: string, minSec: number, noiseDb = -35): Promise<Span[]> {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", `silencedetect=noise=${noiseDb}dB:d=${minSec}`, "-f", "null", "-"]);
  const out: Span[] = [];
  let start: number | null = null;
  for (const line of stderr.split("\n")) {
    const s = line.match(/silence_start: (-?[\d.]+)/);
    if (s) start = Math.max(0, Number(s[1]));
    const e = line.match(/silence_end: ([\d.]+)/);
    if (e && start !== null) {
      out.push({ start, end: Number(e[1]) });
      start = null;
    }
  }
  if (start !== null) out.push({ start, end: Number.MAX_SAFE_INTEGER });
  return out;
}

/** Mono speech audio for transcription. kbps 32 keeps an hour around 14 MB. */
export async function extractAudio(file: string, dest: string, opts: { start?: number; length?: number; kbps?: number } = {}): Promise<void> {
  const args = ["-hide_banner", "-y"];
  if (opts.start) args.push("-ss", String(opts.start));
  args.push("-i", file);
  if (opts.length) args.push("-t", String(opts.length));
  args.push("-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", `${opts.kbps ?? 32}k`, dest);
  await run("ffmpeg", args);
}

/** Runs ffmpeg with -progress and reports seconds encoded. */
export function encode(args: string[], onSeconds: (s: number) => void): Promise<unknown> {
  return run("ffmpeg", ["-hide_banner", "-y", "-progress", "pipe:1", "-nostats", ...args], (line) => {
    const m = line.match(/^out_time_us=(\d+)/) ?? line.match(/^out_time_ms=(\d+)/);
    if (m) onSeconds(Number(m[1]) / 1_000_000);
  });
}
