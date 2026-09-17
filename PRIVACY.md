# Privacy

`bandcamp-releases` is a personal, single-user tool. It is not a public service and does not
have external users beyond its owner.

## What it accesses

- **Gmail** (read + label-modify scope): used only to search for emails from
  `noreply@bandcamp.com` and to apply a `✅ Done` label to processed emails. It does not read,
  store, forward, or otherwise process any other mail.
- **Bandcamp pages**: publicly available release/track pages are fetched to extract track
  metadata (title, artist, artwork, stream URL).
- **Supabase**: track metadata and this user's like/hide preferences are stored in a private
  database used only by this app.

## What it does not do

- No data is sold, shared, or sent to any third party.
- No advertising or analytics tracking.
- No access to Gmail content beyond the specific query above.

## Contact

pao.bossi@gmail.com
