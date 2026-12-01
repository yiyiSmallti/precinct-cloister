-- Private code snapshot blobs are reachable only through the internal snapshot routes.
CREATE TABLE code_snapshot_blob_refs (
  namespace text NOT NULL CHECK (namespace ~ '^[0-9a-f]{64}$'),
  sha256 text NOT NULL REFERENCES blobs(sha256),
  PRIMARY KEY (namespace, sha256)
);
