-- Items no longer need a stop, and carry their own title. SQLite cannot drop NOT NULL, so the table is rebuilt.
CREATE TABLE reservations_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  trip_id TEXT NOT NULL,
  stop_id TEXT,
  title TEXT,
  time TEXT,
  party_size INTEGER,
  code TEXT,
  url TEXT,
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'pending', 'payment_due')),
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL
);
INSERT INTO reservations_new (id, user_id, trip_id, stop_id, title, time, party_size, code, url, status, updated_at, deleted, version)
  SELECT id, user_id, trip_id, stop_id, NULL, time, party_size, code, url, status, updated_at, deleted, version FROM reservations;
DROP TABLE reservations;
ALTER TABLE reservations_new RENAME TO reservations;
CREATE INDEX reservations_pull ON reservations (user_id, version);
