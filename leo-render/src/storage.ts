import { createReadStream } from "node:fs";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/**
 * Railway bucket (S3-compatible). Railway's bucket variables are BUCKET, ACCESS_KEY_ID,
 * SECRET_ACCESS_KEY, ENDPOINT and REGION; reference them into this service.
 */
const env = (k: string, d = "") => process.env[k] ?? d;

let client: S3Client | undefined;
function s3(): S3Client {
  if (!env("BUCKET")) throw new Error("No bucket set up for leo-render (BUCKET, ACCESS_KEY_ID, SECRET_ACCESS_KEY, ENDPOINT).");
  client ??= new S3Client({
    region: env("REGION", "auto"),
    endpoint: env("ENDPOINT") || undefined,
    forcePathStyle: env("S3_FORCE_PATH_STYLE") === "true",
    credentials: { accessKeyId: env("ACCESS_KEY_ID"), secretAccessKey: env("SECRET_ACCESS_KEY") },
  });
  return client;
}

/** Links last 7 days, the most S3 presigning allows. */
export const LINK_TTL_SEC = 7 * 24 * 3600;

export async function put(file: string, key: string, contentType: string): Promise<string> {
  await new Upload({
    client: s3(),
    params: { Bucket: env("BUCKET"), Key: key, Body: createReadStream(file), ContentType: contentType },
    queueSize: 4,
    partSize: 16 * 1024 * 1024,
  }).done();
  return getSignedUrl(s3(), new GetObjectCommand({ Bucket: env("BUCKET"), Key: key }), { expiresIn: LINK_TTL_SEC });
}
