// Housekeeping that runs after each ingest. Two jobs:
//
// 1. refreshPlaceholders: preorders are ingested as "<album-url>#locked-N"
//    placeholder rows (one per not-yet-streamable track). Once the release date
//    passes, Bandcamp unlocks the real tracks but nothing re-visits them, so the
//    placeholders go stale. Replace them with the real tracks, carrying over any
//    like/hide the user already applied to a placeholder.
//
// 2. collapseCrossHostDuplicates: when a release moves from a label's subdomain
//    to the artist's, the same track can end up as two rows (one per host).
//    Keep the one on the host Bandcamp actually redirects to, never losing a
//    like/hide.

import { tracksFromPage } from "./parse.mjs";

const LOCKED = "#locked-";
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// PostgREST in-filter with each value quoted: in.("a","b")
const inList = (urls) => `in.(${urls.map((u) => enc(`"${u}"`)).join(",")})`;

// PostgREST caps a response at 1000 rows, so page through anything that may be bigger.
async function sbAll(sb, path, pageSize = 1000) {
  const out = [];
  for (let off = 0; ; off += pageSize) {
    const page = await sb(`${path}&limit=${pageSize}&offset=${off}`);
    out.push(...page);
    if (page.length < pageSize) return out;
  }
}

export async function refreshPlaceholders({ sb, fetchPageFull, dry = false, log = console.log }) {
  const today = new Date().toISOString().slice(0, 10);
  const stubs = await sbAll(
    sb,
    `/tracks?select=id,bandcamp_release_url,released_at&bandcamp_track_url=like.*%23locked-*&order=id`,
  );

  const due = new Set();
  for (const s of stubs) {
    if (s.bandcamp_release_url && s.released_at && s.released_at <= today) due.add(s.bandcamp_release_url);
  }
  log(`placeholder refresh: ${stubs.length} stub row(s), ${due.size} release(s) already out`);

  let replaced = 0, carried = 0, stillLocked = 0, failed = 0;

  for (const releaseUrl of due) {
    try {
      // Build real track addresses from where the page *finally* lives (the
      // artist's subdomain if the release moved): that's what new emails link to,
      // so we don't create a second copy of tracks that are already stored.
      const { html, url: finalUrl } = await fetchPageFull(releaseUrl);
      const parsed = tracksFromPage(finalUrl.split(/[?#]/)[0], html);
      if (!parsed.length) throw new Error("no track data on page (moved, throttled, or changed)");
      if (!parsed.some((r) => !r.bandcamp_track_url.includes(LOCKED))) { stillLocked++; continue; }

      // Same numbering the ingester used to name the stubs.
      const byN = new Map(parsed.map((r, i) => [r.track_num ?? i + 1, r]));
      const releaseUrls = [...new Set([releaseUrl, ...parsed.map((r) => r.bandcamp_release_url).filter(Boolean)])];
      const q = `/tracks?select=id,bandcamp_track_url,rating&bandcamp_release_url=${inList(releaseUrls)}&limit=1000`;

      const existing = await sb(q);
      const plan = [];
      for (const stub of existing.filter((r) => r.bandcamp_track_url.includes(LOCKED))) {
        const real = byN.get(Number(stub.bandcamp_track_url.split(LOCKED)[1]));
        if (real && !real.bandcamp_track_url.includes(LOCKED)) plan.push({ stub, real });
      }

      if (dry) {
        log(`  [dry] ${releaseUrl}: would replace ${plan.length} stub(s)`);
        replaced += plan.length;
        continue;
      }

      // merge-duplicates only touches the columns we send, never rating.
      await sb("/tracks?on_conflict=bandcamp_track_url", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(parsed),
      });

      const byUrl = new Map((await sb(q)).map((r) => [r.bandcamp_track_url, r]));

      for (const { stub, real } of plan) {
        const target = byUrl.get(real.bandcamp_track_url);
        if (!target) continue; // upsert didn't land; keep the stub rather than lose its rating
        if (stub.rating !== "unrated" && target.rating === "unrated") {
          await sb(`/tracks?id=eq.${target.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
            body: JSON.stringify({ rating: stub.rating }),
          });
          carried++;
        }
        await sb(`/tracks?id=eq.${stub.id}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
        replaced++;
      }
      log(`  ${releaseUrl}: replaced ${plan.length} stub(s)`);
    } catch (e) {
      failed++;
      log(`  ! ${releaseUrl} -> ${e.message}`);
    }
    await sleep(400); // be gentle with Bandcamp
  }

  log(`placeholder refresh done: ${replaced} replaced (${carried} kept a like/hide), ${stillLocked} still locked, ${failed} failed`);
  return { replaced, carried, stillLocked, failed };
}

export async function collapseCrossHostDuplicates({ sb, fetchPageFull, dry = false, log = console.log }) {
  const MAX_REMOVALS = 100; // sanity cap: a logic bug must never mass-delete

  const rows = await sbAll(
    sb,
    `/tracks?select=id,title,album,rating,created_at,bandcamp_track_url,bandcamp_release_url&bandcamp_track_url=not.like.*%23locked-*&order=id`,
  );
  const host = (u) => new URL(u).host;
  const key = (r) => `${new URL(r.bandcamp_track_url).pathname}|${r.album ?? ""}|${r.title}`;

  const groups = new Map();
  for (const r of rows) {
    const k = key(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const dups = [...groups.values()].filter((g) => new Set(g.map((r) => host(r.bandcamp_track_url))).size > 1);
  const surplus = dups.reduce((n, g) => n + g.length - 1, 0);
  log(`duplicate check: ${dups.length} track(s) stored under more than one host (${surplus} surplus row(s))`);
  if (!dups.length) return { removed: 0, merged: 0, skipped: 0 };
  if (surplus > MAX_REMOVALS) {
    log(`::warning::duplicate check found ${surplus} surplus rows (> ${MAX_REMOVALS}); refusing to delete automatically`);
    return { removed: 0, merged: 0, skipped: dups.length };
  }

  const canonicalHost = new Map(); // probe url -> host Bandcamp redirects to
  let removed = 0, merged = 0, skipped = 0;

  for (const g of dups) {
    try {
      const probe = g[0].bandcamp_release_url || g[0].bandcamp_track_url;
      if (!canonicalHost.has(probe)) {
        canonicalHost.set(probe, host((await fetchPageFull(probe)).url));
        await sleep(400);
      }
      const canon = canonicalHost.get(probe);

      const onCanon = g.filter((r) => host(r.bandcamp_track_url) === canon);
      const pool = (onCanon.length ? onCanon : g).slice().sort((a, b) => a.created_at.localeCompare(b.created_at));
      const keep = pool[0];
      const others = g.filter((r) => r.id !== keep.id);

      // Never drop a deliberate like/hide: if the copy we keep is unrated, inherit it.
      const inherit = keep.rating === "unrated" ? others.find((r) => r.rating !== "unrated") : null;

      if (dry) {
        log(`  [dry] "${keep.title}" (${keep.album ?? "-"}): keep ${host(keep.bandcamp_track_url)}, remove ${others.map((r) => host(r.bandcamp_track_url)).join(", ")}${inherit ? `, inherit ${inherit.rating}` : ""}`);
        removed += others.length;
        continue;
      }
      if (inherit) {
        await sb(`/tracks?id=eq.${keep.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
          body: JSON.stringify({ rating: inherit.rating }),
        });
        merged++;
      }
      await sb(`/tracks?id=in.(${others.map((r) => r.id).join(",")})`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
      removed += others.length;
    } catch (e) {
      skipped++;
      log(`  ! "${g[0].title}" -> ${e.message}`);
    }
  }

  log(`duplicate cleanup done: ${removed} removed, ${merged} inherited a like/hide, ${skipped} skipped`);
  return { removed, merged, skipped };
}
