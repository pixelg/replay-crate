-- Moves on one playlist take turns (#364). Without a lock, a second move running at the same time
-- missed rows the first had just moved into its range: a primary-key error, or a wrong order.
-- Locking the playlist's row first makes the second wait; each later statement in the function
-- then sees the first move's result.
CREATE OR REPLACE FUNCTION move_playlist_item(pid text, from_pos integer, to_pos integer) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  lo integer := least(from_pos, to_pos);
  hi integer := greatest(from_pos, to_pos);
  step integer := CASE WHEN from_pos < to_pos THEN -1 ELSE 1 END;
BEGIN
  PERFORM 1 FROM playlists WHERE id = pid FOR UPDATE;
  UPDATE playlist_items SET position = -1 - (CASE WHEN position = from_pos THEN to_pos ELSE position + step END)
    WHERE playlist_id = pid AND position BETWEEN lo AND hi;
  UPDATE playlist_episodes SET position = -1 - (CASE WHEN position = from_pos THEN to_pos ELSE position + step END)
    WHERE playlist_id = pid AND position BETWEEN lo AND hi;
  UPDATE playlist_items SET position = -1 - position WHERE playlist_id = pid AND position < 0;
  UPDATE playlist_episodes SET position = -1 - position WHERE playlist_id = pid AND position < 0;
END;
$$;--> statement-breakpoint

-- A track becoming (or no longer being) a copy of a recording changes two search documents
-- (#371): the copy's goes (it's no longer in anyone's library on its own), and the canonical
-- track's gains the copy's playlists. merge_recordings only queued moved plays, so a copy that was
-- only on a playlist kept its own document. Catalog rows (no user), fanned out by the indexer.
CREATE OR REPLACE FUNCTION search_enqueue_recording() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO search_outbox (user_id, kind, ref)
  SELECT NULL, 'track', id FROM (VALUES (NEW.id), (NEW.recording_of), (OLD.recording_of)) AS changed(id)
  WHERE id IS NOT NULL
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER search_track_recordings AFTER UPDATE ON tracks FOR EACH ROW
  WHEN (OLD.recording_of IS DISTINCT FROM NEW.recording_of)
  EXECUTE FUNCTION search_enqueue_recording();--> statement-breakpoint

-- Recordings merged before this: rebuild their copies' and canonical tracks' documents once.
INSERT INTO search_outbox (user_id, kind, ref)
SELECT NULL, 'track', id FROM tracks WHERE recording_of IS NOT NULL
UNION SELECT NULL, 'track', recording_of FROM tracks WHERE recording_of IS NOT NULL
ON CONFLICT DO NOTHING;
