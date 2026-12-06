import { writeFile } from "node:fs/promises";
import { run, probe, detectSilences, encode } from "../src/ffmpeg.js";
import { buildGraph } from "../src/graph.js";
import { speechSpans, intersect, totalLength, outputSize, remapWords, wordsToCues, toAss } from "../src/timeline.js";
const d = "/tmp/leo-e2e";
await (await import("node:fs/promises")).mkdir(d, { recursive: true });
// 12s 1920x1080: tone 0-3s, silence 3-6s, tone 6-9s, silence 9-12s
await run("ffmpeg", ["-y","-f","lavfi","-i","testsrc2=size=1920x1080:rate=30:duration=12","-f","lavfi","-i",
  "sine=frequency=440:duration=12,volume='if(between(t,3,6)+between(t,9,12),0,1)':eval=frame",
  "-c:v","libx264","-preset","ultrafast","-c:a","aac","-shortest",`${d}/src.mp4`]);
const info = await probe(`${d}/src.mp4`);
const sil = await detectSilences(`${d}/src.mp4`, 0.8);
const spans = intersect([{ start: 0, end: info.duration }], speechSpans(sil, info.duration));
const outDur = totalLength(spans);
const out = outputSize("9:16", info.width, info.height);
const cues = wordsToCues(remapWords([{w:"hello",s:0.5,e:1},{w:"there.",s:1.1,e:1.6},{w:"second",s:6.5,e:7},{w:"part",s:7.1,e:7.5}], spans));
await writeFile(`${d}/s.ass`, toAss(cues, out.w, out.h, "bold"));
await writeFile(`${d}/t.txt`, "Nyla's new drop");
await writeFile(`${d}/g.txt`, buildGraph({ spans, sourceDuration: info.duration, aspect: "9:16", out, outDuration: outDur, hasAudio: true,
  assFile: `${d}/s.ass`, titleFile: `${d}/t.txt`, outroFile: `${d}/t.txt`, loudness: true, fontFile: "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" }));
let last = 0;
await encode(["-i",`${d}/src.mp4`,"-filter_complex_script",`${d}/g.txt`,"-map","[v]","-map","[a]","-c:v","libx264","-preset","veryfast","-crf","23","-c:a","aac",`${d}/final.mp4`], (s) => { last = s; });
const o = await probe(`${d}/final.mp4`);
console.log(JSON.stringify({ silences: sil, spans, outDur, cues, final: o, progressSeen: last }));
await run("ffmpeg", ["-y","-ss","1","-i",`${d}/final.mp4`,"-frames:v","1",`${d}/frame.png`]);
