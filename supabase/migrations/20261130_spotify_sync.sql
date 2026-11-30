-- Remembers the outcome of the Spotify lookup per track so each is searched once.
-- spotify_status: NULL = not looked up yet, 'matched', 'not_found'.
-- Only the service key (the ingest job) writes these; anon is not granted update on them.
alter table public.tracks
  add column if not exists spotify_status text check (spotify_status in ('matched', 'not_found')),
  add column if not exists spotify_uri text,
  add column if not exists spotify_checked_at timestamptz;

create index if not exists tracks_spotify_pending_idx
  on public.tracks (id) where rating = 'liked' and spotify_status is null;
