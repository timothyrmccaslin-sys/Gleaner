CREATE TABLE IF NOT EXISTS records (space TEXT NOT NULL DEFAULT '', store TEXT NOT NULL, id TEXT NOT NULL, data TEXT, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL, fav_at INTEGER, PRIMARY KEY (space, store, id));
CREATE INDEX IF NOT EXISTS records_store_favat ON records(store, fav_at);
CREATE INDEX IF NOT EXISTS records_space_seq ON records(space, seq);
CREATE TABLE IF NOT EXISTS counter (k INTEGER PRIMARY KEY, v INTEGER NOT NULL);
INSERT OR IGNORE INTO counter (k, v) VALUES (1, 0);
CREATE TABLE IF NOT EXISTS blobs (space TEXT NOT NULL DEFAULT '', fav_id TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (space, fav_id, part));
