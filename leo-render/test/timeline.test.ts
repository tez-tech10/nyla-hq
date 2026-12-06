import { test } from "node:test";
import assert from "node:assert/strict";
import {
  capLength, intersect, mapTime, normalize, outputSize, remapWords, speechSpans, toAss, toSrt, totalLength, wordsToCues, wrapText,
} from "../src/timeline.js";
import { directUrl, assertPublicUrl } from "../src/source.js";
import { buildGraph } from "../src/graph.js";

test("normalize sorts, clamps and merges", () => {
  assert.deepEqual(normalize([{ start: 5, end: 8 }, { start: 1, end: 3 }, { start: 2.5, end: 4 }, { start: 9, end: 99 }], 10), [
    { start: 1, end: 4 }, { start: 5, end: 8 }, { start: 9, end: 10 },
  ]);
});

test("speech spans invert silences with padding", () => {
  const s = speechSpans([{ start: 2, end: 5 }, { start: 8, end: 9e15 }], 10, 0.1);
  assert.deepEqual(s, [{ start: 0, end: 2.1 }, { start: 4.9, end: 8.1 }]);
});

test("intersect, cap and map time onto the output", () => {
  const spans = intersect([{ start: 0, end: 10 }], [{ start: 1, end: 3 }, { start: 6, end: 8 }]);
  assert.deepEqual(spans, [{ start: 1, end: 3 }, { start: 6, end: 8 }]);
  assert.equal(totalLength(spans), 4);
  assert.equal(mapTime(7, spans), 3);
  assert.equal(mapTime(4, spans), null);
  assert.deepEqual(capLength(spans, 3), [{ start: 1, end: 3 }, { start: 6, end: 7 }]);
});

test("words move with the cut and group into cues", () => {
  const words = [
    { w: "hey", s: 1.0, e: 1.3 }, { w: "cut", s: 4, e: 4.3 }, { w: "there", s: 6.1, e: 6.4 }, { w: "babe.", s: 6.5, e: 6.9 }, { w: "next", s: 7.2, e: 7.5 },
  ];
  const mapped = remapWords(words, [{ start: 1, end: 3 }, { start: 6, end: 8 }]);
  assert.deepEqual(mapped.map((w) => w.w), ["hey", "there", "babe.", "next"]);
  assert.equal(mapped[1]!.s, 2.1);
  const cues = wordsToCues(mapped, 24);
  assert.deepEqual(cues.map((c) => c.text), ["hey", "there babe.", "next"]); // 1.8s pause splits the cue
  assert.match(toSrt(cues), /^1\n00:00:00,000 --> 00:00:00,400\nhey\n/);
  const ass = toAss(cues, 1080, 1920, "bold");
  assert.match(ass, /PlayResY: 1920/);
  assert.match(ass, /Dialogue: 0,0:00:02\.10,0:00:02\.90,Default,,0,0,0,,THERE BABE\./);
});

test("output sizes are even and capped", () => {
  assert.deepEqual(outputSize("9:16", 3840, 2160), { w: 1080, h: 1920 });
  assert.deepEqual(outputSize("original", 3840, 2160), { w: 1920, h: 1080 });
  assert.deepEqual(outputSize("original", 721, 1281), { w: 722, h: 1282 });
  assert.equal(wrapText("one two three four five six", 9), "one two\nthree\nfour five\nsix");
});

test("share links become direct downloads", () => {
  assert.equal(
    directUrl("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing"),
    "https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t",
  );
  assert.equal(directUrl("https://www.dropbox.com/s/abc/clip.mp4?dl=0"), "https://www.dropbox.com/s/abc/clip.mp4?dl=1");
});

test("private addresses are refused", async () => {
  for (const u of ["http://localhost:5432/x", "http://postgres.railway.internal/x", "http://10.0.0.5/x", "http://[::1]/x", "file:///etc/passwd"]) {
    await assert.rejects(assertPublicUrl(u), u);
  }
});

test("filtergraph cuts, reframes, burns subs and normalises", () => {
  const g = buildGraph({
    spans: [{ start: 1, end: 3 }], sourceDuration: 10, aspect: "9:16", out: { w: 1080, h: 1920 }, outDuration: 2, hasAudio: true,
    assFile: "/tmp/a.ass", titleFile: "/tmp/t.txt", loudness: true, fontFile: "/f.ttf",
  });
  assert.match(g, /select='between\(t,1\.000,3\.000\)'/);
  assert.match(g, /crop=/);
  assert.match(g, /ass=filename='\/tmp\/a\.ass'/);
  assert.match(g, /\[0:a\]aselect=.*loudnorm/);
});
