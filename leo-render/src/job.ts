import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { planSchema, type Plan } from "./plan.js";
import { download } from "./source.js";
import { detectSilences, encode, probe } from "./ffmpeg.js";
import { transcribe, type Transcript } from "./transcribe.js";
import { buildGraph } from "./graph.js";
import { put } from "./storage.js";
import {
  capLength,
  intersect,
  normalize,
  outputSize,
  remapCues,
  remapWords,
  speechSpans,
  toAss,
  toSrt,
  totalLength,
  wordsToCues,
  wrapText,
  type Cue,
  type Span,
} from "./timeline.js";

export interface JobRow {
  id: string;
  source_url: string;
  plan: unknown;
  attempts: number;
}

type Status = "downloading" | "transcribing" | "rendering" | "uploading";

const env = (k: string, d = "") => process.env[k] ?? d;
const WORK_ROOT = env("WORK_DIR", "/tmp/leo");
const MAX_BYTES = Number(env("MAX_DOWNLOAD_MB", "4096")) * 1e6;
const FONT = env("FONT_FILE", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf");
const PRESET = env("X264_PRESET", "veryfast");

export class JobRunner {
  private lastBeat = 0;
  constructor(
    private db: pg.Pool,
    private log: (msg: string, extra?: unknown) => void,
  ) {}

  private async progress(id: string, status: Status, pct: number, force = false) {
    const now = Date.now();
    if (!force && now - this.lastBeat < 5000) return;
    this.lastBeat = now;
    await this.db.query(
      `UPDATE video_jobs SET status = $2, progress = $3, locked_at = now(), updated_at = now() WHERE id = $1`,
      [id, status, Math.max(0, Math.min(99, Math.round(pct)))],
    );
  }

  /** A transcript from an earlier job on the same link saves time and money. */
  private async cachedTranscript(sourceUrl: string): Promise<Transcript | undefined> {
    const { rows } = await this.db.query(
      `SELECT transcript FROM video_jobs WHERE source_url = $1 AND transcript IS NOT NULL ORDER BY updated_at DESC LIMIT 1`,
      [sourceUrl],
    );
    return rows[0]?.transcript ?? undefined;
  }

  async run(job: JobRow): Promise<void> {
    const plan: Plan = planSchema.parse(job.plan ?? {});
    const dir = join(WORK_ROOT, `job-${job.id}`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    try {
      // 1. Download
      const src = join(dir, "source");
      await this.progress(job.id, "downloading", 1, true);
      await download(job.source_url, src, MAX_BYTES, (n, total) => {
        void this.progress(job.id, "downloading", total ? (n / total) * 15 : 5);
      });
      const info = await probe(src);
      if (!info.duration) throw new Error("Could not read the video length.");
      this.log(`job ${job.id}: ${Math.round(info.duration)}s ${info.width}x${info.height} audio=${info.hasAudio}`);

      // 2. Transcript (when subtitles are wanted, or it's a transcribe-only job)
      let transcript: Transcript | undefined;
      const needsTranscript = info.hasAudio && (plan.transcribe_only || plan.subtitles !== "none");
      if (needsTranscript) {
        await this.progress(job.id, "transcribing", 16, true);
        transcript = (await this.cachedTranscript(job.source_url)) ?? (await transcribe(src, dir, info.duration));
        await this.db.query(`UPDATE video_jobs SET transcript = $2, updated_at = now() WHERE id = $1`, [job.id, JSON.stringify(transcript)]);
      }
      if (plan.transcribe_only) {
        await this.finish(job.id, {});
        return;
      }

      // 3. Decide what survives the edit
      await this.progress(job.id, "rendering", 35, true);
      let spans: Span[] = plan.keep?.length ? normalize(plan.keep, info.duration) : [{ start: 0, end: info.duration }];
      if (plan.remove_silences && info.hasAudio) {
        const silences = await detectSilences(src, plan.silence_min_sec);
        spans = intersect(spans, speechSpans(silences, info.duration));
      }
      spans = capLength(spans, plan.max_duration_sec);
      if (!spans.length || totalLength(spans) < 1) throw new Error("Nothing left after the cuts: check the keep ranges.");
      const isWhole = spans.length === 1 && spans[0]!.start < 0.05 && spans[0]!.end > info.duration - 0.05;
      const outDuration = totalLength(spans);
      const out = outputSize(plan.aspect, info.width, info.height);

      // 4. Subtitles on the output timeline
      let cues: Cue[] = [];
      if (transcript && plan.subtitles !== "none") {
        cues = transcript.words?.length
          ? wordsToCues(remapWords(transcript.words, spans), plan.subtitle_style === "bold" ? 24 : 40)
          : remapCues(transcript.segments ?? [], spans);
      }
      const srtFile = join(dir, "subtitles.srt");
      if (cues.length) await writeFile(srtFile, toSrt(cues));
      const assFile = join(dir, "subtitles.ass");
      const burn = plan.subtitles === "burned" && cues.length > 0;
      if (burn) await writeFile(assFile, toAss(cues, out.w, out.h, plan.subtitle_style));

      const lineLen = out.h > out.w ? 22 : 36;
      const titleFile = plan.title_text ? join(dir, "title.txt") : undefined;
      const outroFile = plan.outro_text ? join(dir, "outro.txt") : undefined;
      if (titleFile) await writeFile(titleFile, wrapText(plan.title_text!, lineLen));
      if (outroFile) await writeFile(outroFile, wrapText(plan.outro_text!, lineLen));

      // 5. Render (one pass) and a light preview
      const graphFile = join(dir, "graph.txt");
      await writeFile(
        graphFile,
        buildGraph({
          spans: isWhole ? null : spans,
          sourceDuration: info.duration,
          aspect: plan.aspect,
          out,
          outDuration,
          hasAudio: info.hasAudio,
          assFile: burn ? assFile : undefined,
          titleFile,
          outroFile,
          loudness: plan.loudness && info.hasAudio,
          fontFile: FONT,
        }),
      );
      const final = join(dir, "final.mp4");
      const maps = ["-map", "[v]", ...(info.hasAudio ? ["-map", "[a]"] : [])];
      await encode(
        [
          "-i", src,
          "-filter_complex_script", graphFile,
          ...maps,
          "-c:v", "libx264", "-preset", PRESET, "-crf", env("X264_CRF", "20"),
          ...(info.hasAudio ? ["-c:a", "aac", "-b:a", "160k"] : []),
          "-movflags", "+faststart",
          final,
        ],
        (s) => void this.progress(job.id, "rendering", 35 + (s / outDuration) * 45),
      );
      const preview = join(dir, "preview.mp4");
      const ph = out.h > out.w ? 960 : 540;
      await encode(
        ["-i", final, "-vf", `scale=-2:${ph}`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", ...(info.hasAudio ? ["-c:a", "aac", "-b:a", "96k"] : []), "-movflags", "+faststart", preview],
        (s) => void this.progress(job.id, "rendering", 80 + (s / outDuration) * 10),
      );

      // 6. Upload
      await this.progress(job.id, "uploading", 90, true);
      const prefix = `leo/${new Date().toISOString().slice(0, 10)}/job-${job.id}`;
      const urls = {
        output_url: await put(final, `${prefix}/final.mp4`, "video/mp4"),
        preview_url: await put(preview, `${prefix}/preview.mp4`, "video/mp4"),
        srt_url: cues.length ? await put(srtFile, `${prefix}/subtitles.srt`, "application/x-subrip") : null,
      };
      const size = (await stat(final)).size;
      this.log(`job ${job.id}: done, ${Math.round(outDuration)}s, ${Math.round(size / 1e6)} MB`);
      await this.finish(job.id, urls);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async finish(id: string, urls: { output_url?: string; preview_url?: string; srt_url?: string | null }) {
    await this.db.query(
      `UPDATE video_jobs SET status = 'done', progress = 100, output_url = $2, preview_url = $3, srt_url = $4,
              error = NULL, locked_at = NULL, updated_at = now() WHERE id = $1`,
      [id, urls.output_url ?? null, urls.preview_url ?? null, urls.srt_url ?? null],
    );
  }
}
