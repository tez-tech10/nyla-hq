import { z } from "zod";

/** Same shape as hq-core's editPlanSchema (hq-core validates on the way in; this re-checks). */
export const planSchema = z.object({
  aspect: z.enum(["original", "9:16", "16:9", "1:1", "4:5"]).default("original"),
  keep: z.array(z.object({ start: z.number().min(0), end: z.number().min(0) })).optional(),
  remove_silences: z.boolean().default(false),
  silence_min_sec: z.number().min(0.3).max(5).default(0.8),
  subtitles: z.enum(["none", "burned", "srt"]).default("burned"),
  subtitle_style: z.enum(["clean", "bold"]).default("bold"),
  title_text: z.string().max(120).optional(),
  outro_text: z.string().max(120).optional(),
  loudness: z.boolean().default(true),
  max_duration_sec: z.number().min(5).max(7200).optional(),
  transcribe_only: z.boolean().default(false),
});

export type Plan = z.infer<typeof planSchema>;
