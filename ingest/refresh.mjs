// Preorders are ingested as "<album-url>#locked-N" placeholder rows (one per
// not-yet-streamable track). Once the release date passes, Bandcamp unlocks the
// real tracks, but nothing re-visits them, so the placeholders go stale and
// can't be played properly. This replaces them with the real tracks, carrying
// over any like/hide the user already applied to a placeholder.

import { tracksFromPage } from "./parse.mjs";

const LOCKED = "#locked-";
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function refreshPlaceholders({ sb, fetchPage, dry = false, log = console.log }) {
  const today = new Date().toISOString().slice(0, 10);
  const stubs = await sb(
    `/tracks?select=id,bandcamp_release_url,released_at&bandcamp_track_url=like.*%23locked-*&limit=5000`,
  );

  const due = new Set();
  for (const s of stubs) {
    if (s.bandcamp_release_url && s.released_at && s.released_at <= today) due.add(s.bandcamp_release_url);
  }
  log(`placeholder refresh: ${stubs.length} stub row(s), ${due.size} release(s) already out`);

  let replaced = 0, carried = 0, stillLocked = 0, failed = 0;

  for (const releaseUrl of due) {
    try {
      // Keep the original origin as the base: Bandcamp may redirect label
      // subdomains to the artist's, and a different origin would create
      // duplicate rows for tracks we already have.
      const html = await fetchPage(releaseUrl);
      const parsed = tracksFromPage(releaseUrl, html);
      if (!parsed.length) throw new Error("no track data on page (moved, throttled, or changed)");
      if (!parsed.some((r) => !r.bandcamp_track_url.includes(LOCKED))) { stillLocked++; continue; }

      // Same numbering the ingester used to name the stubs.
      const byN = new Map(parsed.map((r, i) => [r.track_num ?? i + 1, r]));

      const existing = await sb(
        `/tracks?select=id,bandcamp_track_url,rating&bandcamp_release_url=eq.${enc(releaseUrl)}&limit=1000`,
      );
      const stubsHere = existing.filter((r) => r.bandcamp_track_url.includes(LOCKED));
      const plan = [];
      for (const stub of stubsHere) {
        const n = Number(stub.bandcamp_track_url.split(LOCKED)[1]);
        const real = byN.get(n);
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

      const after = await sb(
        `/tracks?select=id,bandcamp_track_url,rating&bandcamp_release_url=eq.${enc(releaseUrl)}&limit=1000`,
      );
      const byUrl = new Map(after.map((r) => [r.bandcamp_track_url, r]));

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
