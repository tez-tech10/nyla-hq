import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { extractAudio, run } from "./ffmpeg.js";
import type { Cue, Word } from "./timeline.js";

export interface Transcript {
  provider: string;
  language?: string;
  duration: number;
  words: Word[];
  segments: Cue[];
}

const env = (k: string) => process.env[k] ?? "";

export function chooseProvider(durationSec: number): "local" | "deepgram" | "openai" {
  const localMax = Number(env("LOCAL_WHISPER_MAX_SEC") || 300);
  if (env("LOCAL_WHISPER_MODEL") && durationSec <= localMax) return "local";
  const wanted = env("TRANSCRIBE_PROVIDER").toLowerCase();
  if (wanted === "deepgram" && env("DEEPGRAM_API_KEY")) return "deepgram";
  if (wanted === "openai" && env("OPENAI_API_KEY")) return "openai";
  if (env("DEEPGRAM_API_KEY")) return "deepgram";
  if (env("OPENAI_API_KEY")) return "openai";
  if (env("LOCAL_WHISPER_MODEL")) return "local";
  throw new Error("No transcription set up: add DEEPGRAM_API_KEY or OPENAI_API_KEY to leo-render (or LOCAL_WHISPER_MODEL for short clips).");
}

/** Segments from words, used when a provider only gives words. */
function segmentsFromWords(words: Word[]): Cue[] {
  const out: Cue[] = [];
  let cur: Word[] = [];
  for (const w of words) {
    cur.push(w);
    if (/[.!?]$/.test(w.w) || cur.length >= 25) {
      out.push({ start: cur[0]!.s, end: w.e, text: cur.map((x) => x.w).join(" ") });
      cur = [];
    }
  }
  if (cur.length) out.push({ start: cur[0]!.s, end: cur[cur.length - 1]!.e, text: cur.map((x) => x.w).join(" ") });
  return out;
}

async function deepgram(file: string, workDir: string, duration: number): Promise<Transcript> {
  const audio = join(workDir, "speech.mp3");
  await extractAudio(file, audio, { kbps: 48 });
  const body = await readFile(audio);
  const model = env("DEEPGRAM_MODEL") || "nova-3";
  const res = await fetch(`https://api.deepgram.com/v1/listen?model=${model}&smart_format=true&punctuate=true&detect_language=true`, {
    method: "POST",
    headers: { Authorization: `Token ${env("DEEPGRAM_API_KEY")}`, "Content-Type": "audio/mpeg" },
    body,
  });
  if (!res.ok) throw new Error(`Deepgram ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data: any = await res.json();
  const ch = data.results?.channels?.[0];
  const alt = ch?.alternatives?.[0] ?? {};
  const words: Word[] = (alt.words ?? []).map((w: any) => ({ w: String(w.punctuated_word ?? w.word), s: Number(w.start), e: Number(w.end) }));
  await rm(audio, { force: true });
  return { provider: `deepgram:${model}`, language: ch?.detected_language, duration, words, segments: segmentsFromWords(words) };
}

/** OpenAI's file limit is 25 MB, so long audio goes up in 20-minute pieces. */
async function openai(file: string, workDir: string, duration: number): Promise<Transcript> {
  const model = env("OPENAI_TRANSCRIBE_MODEL") || "whisper-1";
  const chunk = 20 * 60;
  const words: Word[] = [];
  const segments: Cue[] = [];
  let language: string | undefined;
  for (let start = 0; start < duration; start += chunk) {
    const part = join(workDir, `speech-${start}.mp3`);
    await extractAudio(file, part, { start, length: chunk, kbps: 32 });
    const form = new FormData();
    form.append("file", new Blob([await readFile(part)], { type: "audio/mpeg" }), "speech.mp3");
    form.append("model", model);
    form.append("response_format", "verbose_json");
    form.append("timestamp_granularities[]", "word");
    form.append("timestamp_granularities[]", "segment");
    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env("OPENAI_API_KEY")}` },
      body: form,
    });
    await rm(part, { force: true });
    if (!res.ok) throw new Error(`OpenAI transcription ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data: any = await res.json();
    language ??= data.language;
    for (const w of data.words ?? []) words.push({ w: String(w.word), s: start + Number(w.start), e: start + Number(w.end) });
    for (const s of data.segments ?? []) segments.push({ start: start + Number(s.start), end: start + Number(s.end), text: String(s.text).trim() });
  }
  return { provider: `openai:${model}`, language, duration, words, segments: segments.length ? segments : segmentsFromWords(words) };
}

async function local(file: string, workDir: string, duration: number): Promise<Transcript> {
  const audio = join(workDir, "speech.mp3");
  await extractAudio(file, audio, { kbps: 64 });
  const script = new URL("../scripts/whisper_local.py", import.meta.url).pathname;
  const { stdout } = await run(env("PYTHON") || "python3", [script, audio, env("LOCAL_WHISPER_MODEL") || "small"]);
  await rm(audio, { force: true });
  const data = JSON.parse(stdout);
  const words: Word[] = data.words ?? [];
  return { provider: `local:${env("LOCAL_WHISPER_MODEL")}`, language: data.language, duration, words, segments: data.segments ?? segmentsFromWords(words) };
}

export async function transcribe(file: string, workDir: string, duration: number): Promise<Transcript> {
  const provider = chooseProvider(duration);
  if (provider === "local") {
    try {
      return await local(file, workDir, duration);
    } catch (err) {
      // Fall back to an API if one is configured.
      if (!env("DEEPGRAM_API_KEY") && !env("OPENAI_API_KEY")) throw err;
    }
  }
  if (provider === "openai" || (!env("DEEPGRAM_API_KEY") && env("OPENAI_API_KEY"))) return openai(file, workDir, duration);
  return deepgram(file, workDir, duration);
}
