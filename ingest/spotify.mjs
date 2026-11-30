// One-way sync: liked Bandcamp tracks -> a Spotify playlist.
//
// Add-only on purpose: un-liking or hiding a track later never removes it from
// the playlist, so a stray click can't delete anything on the Spotify side.
//
// For every liked, real (not preorder-placeholder) track that hasn't been
// looked at yet we search Spotify, accept a match only when title + artist agree
// AND the length is within a few seconds, then record the outcome on the row
// (spotify_status = matched | not_found) so each track is searched once.
//
// Env (all three required, otherwise the step is skipped):
//   SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN
// Optional:
//   SPOTIFY_PLAYLIST_NAME  (default "Bandcamp"; found by name, created if missing)
//   SPOTIFY_PLAYLIST_ID    (use this playlist instead of looking one up by name)

const API = "https://api.spotify.com/v1";
const LOCKED = "#locked-";
const MAX_PER_RUN = 150; // gentle on rate limits; the rest follow on the next run
const RETRY_NOT_FOUND_DAYS = 30; // Spotify's catalogue grows, so look again eventually
const DURATION_TOLERANCE_S = 4;
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- matching (pure, unit-testable) ----------
export const norm = (s) =>
  String(s ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

// Streaming services append boilerplate Bandcamp titles don't have (and vice
// versa). Drop only the harmless ones: a "(X Remix)" must stay distinct from the
// original.
const GENERIC = /\s*[(\[-]\s*(original mix|original version|album version|single version|remaster(ed)?( \d{4})?|\d{4} remaster(ed)?)\s*[)\]]?\s*$/i;
export function titleKey(title, artist) {
  let t = String(title ?? "").trim();
  const a = norm(artist);
  // Bandcamp sometimes titles tracks "Artist - Title".
  const m = t.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m && a && norm(m[1]) === a) t = m[2];
  while (GENERIC.test(t)) t = t.replace(GENERIC, "");
  return norm(t);
}

const VARIOUS = /^(various( artists)?|v\.?\s?a\.?|compilation)$/;
function artistParts(s) {
  return norm(s)
    .split(/ (?:and|feat|ft|featuring|with|x|vs) |,/)
    .map((p) => p.trim())
    .filter(Boolean);
}
export function artistMatches(bcArtist, spArtists) {
  const bc = norm(bcArtist);
  if (!bc || VARIOUS.test(bc)) return true; // can't judge; title + length must carry it
  const bcAll = new Set([bc, ...artistParts(bcArtist)]);
  for (const sp of spArtists) {
    const s = norm(sp);
    if (!s) continue;
    if (bcAll.has(s)) return true;
    for (const p of artistParts(sp)) if (bcAll.has(p)) return true;
    // "Aphex Twin" vs "Aphex Twin & Squarepusher"-style containment, guarded for tiny names
    if (s.length >= 4 && bc.length >= 4 && (bc.includes(s) || s.includes(bc))) return true;
  }
  return false;
}

/** Pick the best Spotify candidate for a Bandcamp row, or null. */
export function pickMatch(row, candidates) {
  const want = titleKey(row.title, row.artist);
  let best = null;
  for (const c of candidates) {
    if (!c?.uri || c.is_playable === false) continue;
    if (titleKey(c.name, row.artist) !== want) continue;
    if (!artistMatches(row.artist, (c.artists || []).map((a) => a.name))) continue;
    let diff = 0;
    if (typeof row.duration === "number" && row.duration > 0) {
      diff = Math.abs(c.duration_ms / 1000 - row.duration);
      if (diff > DURATION_TOLERANCE_S) continue;
    }
    if (!best || diff < best.diff) best = { uri: c.uri, diff, name: c.name, artists: (c.artists || []).map((a) => a.name).join(", ") };
  }
  return best;
}

// ---------- Spotify HTTP ----------
async function token(env) {
  const { SPOTIFY_CLIENT_ID: id, SPOTIFY_CLIENT_SECRET: secret, SPOTIFY_REFRESH_TOKEN: refresh } = env;
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"),
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
  });
  if (!r.ok) {
    const body = await r.text();
    if (/invalid_grant/.test(body)) {
      // Spotify refresh tokens for this app last ~180 days.
      throw new Error("Spotify login expired or revoked: re-run `node ingest/get-spotify-token.mjs` and update the SPOTIFY_REFRESH_TOKEN secret");
    }
    throw new Error(`spotify token ${r.status}: ${body}`);
  }
  return (await r.json()).access_token;
}

function client(tok) {
  return async function sp(path, init = {}, tries = 4) {
    const r = await fetch(path.startsWith("http") ? path : API + path, {
      ...init,
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", ...(init.headers || {}) },
    });
    if (r.status === 429 && tries > 0) {
      const wait = Math.min(Number(r.headers.get("retry-after") || 2), 30);
      await sleep((wait + 1) * 1000);
      return sp(path, init, tries - 1);
    }
    const text = await r.text();
    if (!r.ok) {
      const e = new Error(`spotify ${init.method || "GET"} ${path.slice(0, 80)} ${r.status}: ${text.slice(0, 300)}`);
      e.status = r.status;
      throw e;
    }
    return text ? JSON.parse(text) : null;
  };
}

// Spotify has been renaming playlist endpoints (/tracks -> /items); try the new
// name first and fall back so either API generation works.
async function withFallback(fns) {
  let err;
  for (const f of fns) {
    try { return await f(); } catch (e) { err = e; if (![400, 404, 405].includes(e.status)) throw e; }
  }
  throw err;
}

async function findOrCreatePlaylist(sp, env, dry, log) {
  if (env.SPOTIFY_PLAYLIST_ID) return env.SPOTIFY_PLAYLIST_ID;
  const name = env.SPOTIFY_PLAYLIST_NAME || "Bandcamp";
  const me = await sp("/me");
  for (let url = "/me/playlists?limit=50"; url; ) {
    const page = await sp(url);
    const hit = (page.items || []).find((p) => p && p.name === name && p.owner?.id === me.id);
    if (hit) return hit.id;
    url = page.next;
  }
  if (dry) { log(`  [dry] would create playlist "${name}"`); return null; }
  const body = JSON.stringify({ name, public: false, description: "Liked in my Bandcamp release monitor (auto-synced, add-only)." });
  const made = await withFallback([
    () => sp("/me/playlists", { method: "POST", body }),
    () => sp(`/users/${enc(me.id)}/playlists`, { method: "POST", body }),
  ]);
  log(`  created playlist "${name}"`);
  return made.id;
}

async function playlistUris(sp, id) {
  const have = new Set();
  const first = (kind) => `/playlists/${id}/${kind}?limit=100`;
  let url = await withFallback([
    async () => { await sp(first("items")); return first("items"); },
    async () => { await sp(first("tracks")); return first("tracks"); },
  ]);
  while (url) {
    const page = await sp(url);
    for (const it of page.items || []) {
      const t = it?.item ?? it?.track;
      if (t?.uri) have.add(t.uri);
    }
    url = page.next;
  }
  return have;
}

async function addToPlaylist(sp, id, uris) {
  for (let i = 0; i < uris.length; i += 100) {
    const body = JSON.stringify({ uris: uris.slice(i, i + 100) });
    await withFallback([
      () => sp(`/playlists/${id}/items`, { method: "POST", body }),
      () => sp(`/playlists/${id}/tracks`, { method: "POST", body }),
    ]);
  }
}

async function search(sp, row) {
  const q1 = `track:${row.title} artist:${row.artist}`.replace(/"/g, "");
  const q2 = `${row.title} ${row.artist}`.replace(/"/g, "");
  const seen = new Map();
  for (const q of [q1, q2]) {
    const j = await sp(`/search?type=track&limit=10&q=${enc(q)}`);
    for (const t of j?.tracks?.items || []) seen.set(t.uri, t);
    const hit = pickMatch(row, [...seen.values()]);
    if (hit) return { hit, tried: seen.size };
    await sleep(150);
  }
  return { hit: null, tried: seen.size };
}

// ---------- the sync ----------
export async function syncLikedToSpotify({ sb, dry = false, log = console.log, env = process.env }) {
  const { SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN } = env;
  if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET || !SPOTIFY_REFRESH_TOKEN) {
    log("spotify sync: not configured (SPOTIFY_* secrets missing), skipping");
    return { skipped: true };
  }

  const retryBefore = new Date(Date.now() - RETRY_NOT_FOUND_DAYS * 86400e3).toISOString();
  const rows = await sb(
    `/tracks?select=id,title,artist,album,duration` +
      `&rating=eq.liked&bandcamp_track_url=not.like.*%23locked-*` +
      `&or=(spotify_status.is.null,and(spotify_status.eq.not_found,spotify_checked_at.lt.${retryBefore}))` +
      `&order=id&limit=${MAX_PER_RUN}`,
  );
  log(`spotify sync: ${rows.length} liked track(s) to look up`);
  if (!rows.length) return { matched: 0, notFound: 0, added: 0 };

  const sp = client(await token(env));
  const playlistId = await findOrCreatePlaylist(sp, env, dry, log);
  const have = playlistId ? await playlistUris(sp, playlistId) : new Set();

  const mark = (id, patch) =>
    sb(`/tracks?id=eq.${id}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ ...patch, spotify_checked_at: new Date().toISOString() }),
    });

  const toAdd = []; // { id, uri }
  let notFound = 0;

  for (const row of rows) {
    const { hit, tried } = await search(sp, row);
    if (hit) {
      log(`  ✓ ${row.artist} — ${row.title}  =>  ${hit.artists} — ${hit.name} (Δ${hit.diff.toFixed(1)}s)`);
      toAdd.push({ id: row.id, uri: hit.uri });
    } else {
      notFound++;
      log(`  ✗ ${row.artist} — ${row.title}  (${tried} candidate(s), none matched)`);
      if (!dry) await mark(row.id, { spotify_status: "not_found", spotify_uri: null });
    }
    await sleep(150);
  }

  const fresh = [...new Set(toAdd.map((m) => m.uri).filter((u) => !have.has(u)))];
  if (!dry && toAdd.length) {
    if (fresh.length) await addToPlaylist(sp, playlistId, fresh);
    // Mark only after the playlist accepted them, so a failed add is retried next run.
    for (const m of toAdd) await mark(m.id, { spotify_status: "matched", spotify_uri: m.uri });
  }
  log(`spotify sync done: ${toAdd.length} matched (${fresh.length} newly added), ${notFound} not on Spotify${dry ? " (dry run, nothing written)" : ""}`);
  return { matched: toAdd.length, notFound, added: fresh.length };
}
