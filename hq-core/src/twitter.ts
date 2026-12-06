/**
 * twitterapi.io client for Nova (read only). Auth: X-API-Key header.
 * Endpoints: /twitter/tweet/advanced_search, /twitter/user/info, /twitter/user/last_tweets.
 */
const BASE = process.env.TWITTERAPI_BASE ?? "https://api.twitterapi.io";

async function get<T>(path: string, params: Record<string, string | undefined>): Promise<T> {
  const key = process.env.TWITTERAPI_KEY;
  if (!key) throw new Error("TWITTERAPI_KEY is not set in hq-core.");
  const url = new URL(path, BASE);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { "X-API-Key": key }, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`twitterapi.io ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

interface RawTweet {
  id?: string;
  url?: string;
  text?: string;
  createdAt?: string;
  likeCount?: number;
  retweetCount?: number;
  replyCount?: number;
  viewCount?: number;
  author?: { userName?: string; name?: string; followers?: number };
}

/** Keeps only what an agent needs, so results stay small. */
function slim(t: RawTweet) {
  return {
    url: t.url,
    text: (t.text ?? "").slice(0, 400),
    created_at: t.createdAt,
    likes: t.likeCount,
    retweets: t.retweetCount,
    replies: t.replyCount,
    views: t.viewCount,
    author: t.author?.userName,
    author_followers: t.author?.followers,
  };
}

export const twitter = {
  /** query uses X advanced-search syntax, e.g. `"onlyfans tips" min_faves:500 since:2026-12-01`. */
  async search(query: string, type: "Latest" | "Top" = "Top", pages = 1) {
    const out: ReturnType<typeof slim>[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < Math.min(Math.max(pages, 1), 3); i++) {
      const page = await get<{ tweets?: RawTweet[]; next_cursor?: string; has_next_page?: boolean }>(
        "/twitter/tweet/advanced_search",
        { query, queryType: type, cursor },
      );
      out.push(...(page.tweets ?? []).map(slim));
      if (!page.has_next_page || !page.next_cursor) break;
      cursor = page.next_cursor;
    }
    return out;
  },

  async user(userName: string) {
    const res = await get<{ data?: Record<string, unknown> } & Record<string, unknown>>("/twitter/user/info", { userName });
    const u = (res.data ?? res) as Record<string, any>;
    return {
      user_name: u.userName,
      name: u.name,
      followers: u.followers,
      following: u.following,
      tweets: u.statusesCount,
      bio: u.description,
      created_at: u.createdAt,
      verified: u.isBlueVerified,
    };
  },

  async userTweets(userName: string) {
    const res = await get<{ tweets?: RawTweet[]; data?: { tweets?: RawTweet[] } }>("/twitter/user/last_tweets", { userName });
    return (res.tweets ?? res.data?.tweets ?? []).slice(0, 20).map(slim);
  },
};
