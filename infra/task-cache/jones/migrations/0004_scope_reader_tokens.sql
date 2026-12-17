CREATE TABLE jones_scope_reader_tokens (
  id INTEGER PRIMARY KEY,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id),
  key_id TEXT NOT NULL,
  token_sha256 TEXT NOT NULL UNIQUE CHECK (length(token_sha256) = 64 AND token_sha256 NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER,
  revoked_at INTEGER,
  UNIQUE (scope_id, key_id)
);
