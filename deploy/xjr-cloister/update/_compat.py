"""Automatic PostgreSQL expansion rules and per-commit, host-owned compatibility decisions.

For a reviewed additive statement outside the automatic subset, provision a root-owned
0600 /srv/cloister/update/migration-approvals/<commit>.json (outside the source tree):
{"project/515_example.sql":{"sha256":"<64 hex>","old_writers_compatible":"<evidence>"}}
The reviewer verifies old writers and rollback on representative data. Historical SQL,
arbitrary destructive commands and data rewrites cannot use this approval path.
The two audited release files below also require their commit-specific approval.
"""
import json
import re
import stat

ID = r"[a-z_][a-z0-9_]{0,62}"
TABLE = rf"((?:public\.)?{ID})"
TYPE = r"(?:text|integer|int|bigint|smallint|boolean|uuid|timestamptz|timestamp|date|jsonb|bytea|serial|bigserial)"
FLAGS = re.IGNORECASE | re.ASCII
COLUMN = rf"{ID}\s+{TYPE}(?:\s+(?:PRIMARY\s+KEY|NOT\s+NULL|UNIQUE|NULL|DEFAULT\s+(?:true|false|[0-9]+|'[a-z0-9 _-]*'|now\(\)|gen_random_uuid\(\))))*"
IDENTIFIERS = rf"{ID}(?:\s*,\s*{ID})*"
KEY = rf"(?:PRIMARY\s+KEY|UNIQUE)\s*\(\s*{IDENTIFIERS}\s*\)"
CREATE = re.compile(rf"CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?{TABLE}\s*\((.*)\)", FLAGS | re.S)
INDEX = re.compile(rf"CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?{ID}\s+ON\s+{TABLE}"
                   rf"\s*\(\s*{IDENTIFIERS}\s*\)", FLAGS)
ADD = re.compile(rf"ALTER\s+TABLE\s+{TABLE}\s+ADD\s+COLUMN\s+{ID}\s+"
                 r"(?:text|integer|int|bigint|smallint|boolean|uuid|timestamptz|timestamp|date|jsonb|bytea)", FLAGS)
# A positive allowlist still applies to reviewed SQL. The exact bytes and the review
# of expressions, pre-existing data, constraints and old writer behavior are pinned.
REVIEWABLE = re.compile(rf"(?:CREATE\s+(?:TABLE|(?:UNIQUE\s+)?INDEX)\s+|ALTER\s+TABLE\s+{TABLE}\s+ADD\s+)", FLAGS)
UNSAFE = re.compile(r"\b(?:DROP|DELETE|UPDATE|INSERT|TRUNCATE|RENAME|ALTER\s+COLUMN|SELECT|COPY|DO|CALL|"
                    r"FUNCTION|TRIGGER|CASCADE|INHERITS|PARTITION|ATTACH|DETACH|GRANT|REVOKE)\b", FLAGS)


# Exact immutable files reviewed for the v0.1.5 transition. No SQL pattern
# grants this exception, and existing ledger entries must still match.
REVIEWED_TRANSITION = {
    "project/517_three_tier.sql": "cc98207ef0df12ee772374f71b07395cd8f20774702f0fe3395d97d8a5cd378b",
    "sync/107_device_revisions.sql": "96134f2aa70074cfa8dc2f9da71d18a234031ee99b183ac72af307a358b16221",
}


def approvals(directory, commit):
    path = directory / (commit + ".json")
    if not path.exists():
        return {}
    for item in (directory, path):
        info = item.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
            raise ValueError("migration approval must be root-controlled")
    return json.loads(path.read_text())


def compatible(content, approved):
    text = content.decode().replace("\r\n", "\n").replace("\r", "\n")
    # Multi-line literals need PostgreSQL lexical analysis. Do not strip a line
    # that might belong to a literal and mistake the remaining SQL for safe DDL.
    if any(line.count("'") % 2 for line in text.split("\n")
           if not line.lstrip(" \t").startswith("--")):
        return False
    sql = "\n".join(line for line in text.split("\n")
                    if not line.lstrip(" \t").startswith("--"))
    statements = [s.strip() for s in sql.split(";") if s.strip()]
    fresh = set()
    for statement in statements:
        create = CREATE.fullmatch(statement)
        if create and re.fullmatch(rf"\s*(?:{COLUMN}|{KEY})(?:\s*,\s*(?:{COLUMN}|{KEY}))*\s*",
                                   create[3], FLAGS):
            # Plain CREATE proves the table was absent. IF NOT EXISTS cannot do so.
            if not create[1]:
                fresh.add(create[2].lower())
            continue
        index = INDEX.fullmatch(statement)
        if index and (not index[1] or index[2].lower() in fresh):
            continue
        if ADD.fullmatch(statement):
            continue
        if (approved and REVIEWABLE.match(statement) and not UNSAFE.search(statement)
                and all(x not in statement for x in ("--", "/*", "*/", "$", "\\"))):
            continue
        return False
    return bool(statements)
