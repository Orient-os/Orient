-- One independently administered database per trust authority.
-- Install once as the schema owner. No role or Runtime grants are created.
BEGIN;
CREATE SCHEMA orient_trust;
REVOKE ALL ON SCHEMA orient_trust FROM PUBLIC;

CREATE TABLE orient_trust.manifest_versions (
  version bigint PRIMARY KEY CHECK (version BETWEEN 0 AND 9007199254740991),
  digest text COLLATE "C" NOT NULL,
  previous_version bigint UNIQUE,
  previous_digest text COLLATE "C",
  UNIQUE (version, digest),
  FOREIGN KEY (previous_version, previous_digest)
    REFERENCES orient_trust.manifest_versions (version, digest) MATCH FULL,
  CHECK (
    (version = 0 AND digest = '' AND previous_version IS NULL AND previous_digest IS NULL)
    OR
    (version > 0 AND digest ~ '^[a-f0-9]{64}$'
      AND previous_version IS NOT NULL AND previous_digest IS NOT NULL
      AND previous_version < version)
  )
);
REVOKE ALL ON TABLE orient_trust.manifest_versions FROM PUBLIC;

-- A real predecessor for the first update makes concurrent initial inserts
-- obey the same unique-successor rule as every subsequent version.
INSERT INTO orient_trust.manifest_versions (version, digest) VALUES (0, '');
COMMIT;
