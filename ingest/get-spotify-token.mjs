// One-time helper: obtain a Spotify refresh token for the playlist sync.
//
// 1. developer.spotify.com/dashboard -> Create app, tick "Web API",
//    Redirect URI exactly:  http://127.0.0.1:8888/callback
// 2. Run:  SPOTIFY_CLIENT_ID=... SPOTIFY_CLIENT_SECRET=... node ingest/get-spotify-token.mjs
// 3. Open the printed URL, approve; the token is printed here.
// 4. Add it to the GitHub repo secrets as SPOTIFY_REFRESH_TOKEN
//    (plus SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET).

import http from "node:http";
import crypto from "node:crypto";
import { URL } from "node:url";

const ID = process.env.SPOTIFY_CLIENT_ID;
const SECRET = process.env.SPOTIFY_CLIENT_SECRET;
if (!ID || !SECRET) {
  console.error("Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET env vars first.");
  process.exit(1);
}
const PORT = 8888;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;
const SCOPE = "playlist-modify-private playlist-modify-public playlist-read-private";
const state = crypto.randomBytes(12).toString("hex");

const authUrl =
  "https://accounts.spotify.com/authorize?" +
  new URLSearchParams({ client_id: ID, response_type: "code", redirect_uri: REDIRECT, scope: SCOPE, state });

console.log("\nOpen this URL in your browser and approve:\n\n" + authUrl + "\n");

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, REDIRECT);
  if (u.pathname !== "/callback") { res.statusCode = 404; res.end(); return; }
  const code = u.searchParams.get("code");
  if (!code || u.searchParams.get("state") !== state) { res.end("Missing code or wrong state."); return; }
  res.end("Done. You can close this tab and return to the terminal.");
  server.close();

  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + Buffer.from(`${ID}:${SECRET}`).toString("base64"),
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT }),
  });
  const j = await r.json();
  if (!j.refresh_token) { console.error("No refresh_token in response:", j); process.exit(1); }
  console.log("\n=== SPOTIFY_REFRESH_TOKEN ===\n" + j.refresh_token + "\n=============================\n");
  process.exit(0);
});
server.listen(PORT, "127.0.0.1");
