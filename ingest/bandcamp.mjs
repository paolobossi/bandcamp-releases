const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// Returns { html, url } where url is where the page finally lived (after redirects).
//
// Bandcamp sometimes answers a moved page (e.g. a label subdomain whose release
// now lives on the artist's) with a 200 "You are being redirected" stub instead
// of a real 3xx, which fetch() can't follow. Follow that link by hand.
export async function fetchPageFull(url, hops = 2) {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" },
    redirect: "follow",
  });
  if (!r.ok) throw new Error(`bandcamp ${url} ${r.status}`);
  const html = await r.text();
  if (!html.includes("data-tralbum") && hops > 0) {
    const m = html.match(/You are being redirected[\s\S]{0,300}?<a href="([^"]+)"/i);
    if (m) return fetchPageFull(new URL(m[1].replace(/&amp;/g, "&"), url).toString(), hops - 1);
  }
  return { html, url: r.url || url };
}

export async function fetchPage(url) {
  return (await fetchPageFull(url)).html;
}
