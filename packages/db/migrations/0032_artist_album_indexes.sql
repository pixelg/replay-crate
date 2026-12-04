-- Search document builds look up an artist's tracks and albums, and an album's tracks (#378).
-- None of these columns led an index, so each lookup scanned the whole table.
CREATE INDEX IF NOT EXISTS "album_artists_artist_idx" ON "album_artists" USING btree ("artist_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "track_artists_artist_idx" ON "track_artists" USING btree ("artist_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tracks_album_idx" ON "tracks" USING btree ("album_id");
