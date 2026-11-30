import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Public read-only proxy: given a Bandcamp track URL, returns a fresh
// (short-lived) audio stream URL by parsing the page's embedded data-tralbum
// JSON. Host is validated so this cannot be used as a general open proxy.
//
// Matching rules (never return a different track's audio):
//   - "<album-url>#locked-N"  -> the track whose track_num is N (placeholder rows
//                                 created for preorders)
//   - "<track-url>"           -> the track whose title_link matches the path
//   - single-track page       -> its only track
//   - anything else           -> { url: null } so the player shows "not streamable"

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

function isBandcampUrl(u: URL): boolean {
  const h = u.hostname.toLowerCase();
  return h === "bandcamp.com" || h.endsWith(".bandcamp.com");
}

function decodeHtml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function extractTralbum(html: string): any | null {
  let m = html.match(/data-tralbum="([^"]+)"/);
  if (m) {
    try { return JSON.parse(decodeHtml(m[1])); } catch { /* fall through */ }
  }
  m = html.match(/data-tralbum='([^']+)'/);
  if (m) {
    try { return JSON.parse(m[1]); } catch { /* fall through */ }
  }
  m = html.match(/var TralbumData\s*=\s*(\{[\s\S]*?\});/);
  if (m) {
    try { return JSON.parse(m[1]); } catch { /* fall through */ }
  }
  return null;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  let trackUrl = "";
  try {
    if (req.method === "GET") {
      trackUrl = new URL(req.url).searchParams.get("track_url") ?? "";
    } else {
      const body = await req.json().catch(() => ({} as any));
      trackUrl = (body?.track_url as string) ?? "";
    }
  } catch { /* ignore */ }

  if (!trackUrl) return json({ error: "missing track_url" }, 400);

  let target: URL;
  try { target = new URL(trackUrl); } catch { return json({ error: "invalid track_url" }, 400); }
  if (!isBandcampUrl(target)) return json({ error: "not a bandcamp url" }, 400);

  let html = "";
  try {
    const resp = await fetch(target.toString(), {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml",
      },
    });
    if (!resp.ok) return json({ error: `bandcamp ${resp.status}` }, 502);
    html = await resp.text();
  } catch (e) {
    return json({ error: "fetch failed", detail: String(e) }, 502);
  }

  const tralbum = extractTralbum(html);
  if (!tralbum) return json({ error: "could not parse track data" }, 422);

  const info: any[] = Array.isArray(tralbum.trackinfo) ? tralbum.trackinfo : [];

  let chosen: any | undefined;
  const locked = /^#locked-(\d+)$/.exec(target.hash);
  if (locked) {
    // Same numbering the ingester used: track_num, else 1-based position.
    const n = Number(locked[1]);
    chosen = info.find((t, i) => (t?.track_num ?? i + 1) === n);
  } else {
    const wantPath = target.pathname;
    chosen = info.find((t) => typeof t?.title_link === "string" && wantPath.endsWith(t.title_link));
    if (!chosen && info.length === 1) chosen = info[0];
  }

  if (!chosen) {
    return json({ url: null, is_clip_only: true, error: "track not found on page" }, 200);
  }

  const file = chosen.file ?? {};
  let streamUrl: string | null = file["mp3-128"] ?? file["mp3-v0"] ?? null;
  if (streamUrl && streamUrl.startsWith("//")) streamUrl = "https:" + streamUrl;

  if (!streamUrl) {
    return json({ url: null, is_clip_only: true, title: chosen.title ?? null, error: "no stream url (clip-only or unreleased)" }, 200);
  }

  const out = {
    url: streamUrl,
    duration: chosen.duration ?? null,
    is_clip_only: Boolean(chosen.is_capped) || Boolean(tralbum?.current?.require_email),
    title: chosen.title ?? null,
  };

  // Best-effort cache write-back (only for rows we can address unambiguously).
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (SUPABASE_URL && SERVICE_KEY) {
    fetch(`${SUPABASE_URL}/rest/v1/tracks?bandcamp_track_url=eq.${encodeURIComponent(trackUrl)}`, {
      method: "PATCH",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({ stream_url: out.url, stream_url_updated_at: new Date().toISOString() }),
    }).catch(() => {});
  }

  return json(out);
});
