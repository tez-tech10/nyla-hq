import { createWriteStream } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Turn common share links into direct downloads. */
export function directUrl(input: string): string {
  const url = new URL(input);
  const host = url.hostname.toLowerCase();

  if (host === "drive.google.com" || host === "docs.google.com") {
    const id = url.pathname.match(/\/d\/([\w-]{10,})/)?.[1] ?? url.searchParams.get("id");
    if (id) return `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`;
  }
  if (host.endsWith("dropbox.com")) {
    url.searchParams.delete("dl");
    url.searchParams.set("dl", "1");
    return url.toString();
  }
  return url.toString();
}

function privateIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
    return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
  }
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Refuse links into Railway's private network or localhost: the worker sits next to the database. */
export async function assertPublicUrl(input: string): Promise<void> {
  const url = new URL(input);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only http(s) links can be downloaded.");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".internal") || host.endsWith(".local")) throw new Error("That link points to a private address.");
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (addrs.some((a) => privateIp(a.address))) throw new Error("That link points to a private address.");
}

export async function download(input: string, dest: string, maxBytes: number, onBytes?: (n: number, total: number) => void): Promise<void> {
  let url = directUrl(input);
  // Follow redirects by hand so every hop is checked.
  let res: Response | undefined;
  for (let hop = 0; hop < 6; hop++) {
    await assertPublicUrl(url);
    res = await fetch(url, { redirect: "manual", headers: { "user-agent": "nyla-leo-render/1.0" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = new URL(res.headers.get("location")!, url).toString();
      continue;
    }
    break;
  }
  if (!res || !res.ok || !res.body) throw new Error(`Download failed (HTTP ${res?.status ?? "?"}).`);
  const type = res.headers.get("content-type") ?? "";
  if (type.startsWith("text/html")) {
    throw new Error("The link opened a web page, not a video file. Share it as 'anyone with the link' or send a direct download link.");
  }
  const total = Number(res.headers.get("content-length") ?? 0);
  if (total && total > maxBytes) throw new Error(`The file is ${Math.round(total / 1e6)} MB; the limit is ${Math.round(maxBytes / 1e6)} MB.`);

  let seen = 0;
  const body = Readable.fromWeb(res.body as any);
  body.on("data", (chunk: Buffer) => {
    seen += chunk.length;
    if (seen > maxBytes) body.destroy(new Error(`The file is over the ${Math.round(maxBytes / 1e6)} MB limit.`));
    onBytes?.(seen, total);
  });
  await pipeline(body, createWriteStream(dest));
}
