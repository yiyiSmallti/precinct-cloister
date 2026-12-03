"""Discover GitHub releases from signed evidence and a private read-only Git mirror."""

import os
import tempfile
from dataclasses import dataclass
from pathlib import Path

from github_hook import SnapshotStore
from source_verify import (
    GitTree, RepositoryIdentity, SourceError, check_merge_pr, config_path,
    is_oid, positive_integer, release_identity, version,
)


@dataclass(frozen=True)
class Release:
    tag: str
    commit: str
    release_id: int
    tag_object: str = ""


class ReleaseSource:
    """Read signed GitHub release evidence without GitHub API credentials.

    Required config: repo, repo_id, owner_uid, git_dir, github_state, github_state_uid.
    Optional config: snapshot_max_age_seconds, minimum_tag, minimum_commit.
    The controller supplies its durable active tag and commit as inclusive floors.
    """

    def __init__(self, config: dict):
        self.identity = RepositoryIdentity.from_config(config)
        self.store = SnapshotStore(config, self.identity)
        self.git = GitTree(config_path(config, "git_dir"))
        minimum_tag = config.get("minimum_tag")
        self.minimum_version = version(minimum_tag)
        self.minimum_commit = config.get("minimum_commit")
        if minimum_tag is not None and self.minimum_version is None:
            raise SourceError("invalid minimum release version")
        if self.minimum_commit is not None and not is_oid(self.minimum_commit):
            raise SourceError("invalid minimum release commit")

    def _at_or_above_minimum(self, tag):
        tag_version = version(tag)
        return tag_version is not None and (
            self.minimum_version is None or tag_version >= self.minimum_version
        )

    def _candidate(self, row, main):
        tag, release_id = release_identity(row["release"], self.identity)
        raw, commit = self.git.tag_objects(tag)
        if raw != row["tag_object"] or commit != row["commit"]:
            raise SourceError(f"{tag}: local tag disagrees with GitHub's signed tag object or commit")
        if not self.git.contains(commit, main):
            raise SourceError(f"{tag}: release commit is outside GitHub main history")
        if self.minimum_commit is not None and not self.git.contains(self.minimum_commit, commit):
            raise SourceError(f"{tag}: release would roll back or diverge from the active source history")
        check_merge_pr(row["merge_pr"], self.identity, tag, commit, row["release"]["published_at"])
        return Release(tag, commit, release_id, raw)

    def _check_snapshot_unchanged(self, snapshot):
        if self.store.current() != snapshot:
            raise SourceError("signed GitHub release snapshot changed during verification")

    def list_releases(self) -> list[Release]:
        snapshot = self.store.current()
        rows = [row for row in snapshot["releases"]
                if self._at_or_above_minimum(row["release"]["tag_name"])]
        if not rows:
            self._check_snapshot_unchanged(snapshot)
            return []
        main = snapshot["main"]
        self.git.check_main(main, self.identity.repo)
        releases = [self._candidate(row, main) for row in rows]
        self.git.require_main(main)
        self._check_snapshot_unchanged(snapshot)
        return sorted(releases, key=lambda release: version(release.tag), reverse=True)

    def verify(self, release: Release) -> None:
        if (not isinstance(release, Release) or not self._at_or_above_minimum(release.tag)
                or not is_oid(release.commit) or not positive_integer(release.release_id)
                or (release.tag_object != "" and not is_oid(release.tag_object))):
            raise SourceError("invalid or historical release identity")
        snapshot = self.store.current()
        for row in snapshot["releases"]:
            evidence = row["release"]
            if evidence["id"] == release.release_id and evidence["tag_name"] == release.tag:
                main = snapshot["main"]
                self.git.check_main(main, self.identity.repo)
                actual = self._candidate(row, main)
                if release.commit != actual.commit or release.tag_object not in ("", actual.tag_object):
                    raise SourceError("release tag no longer points to the pinned Git object")
                self.git.require_main(main)
                self._check_snapshot_unchanged(snapshot)
                return
        raise SourceError(f"{release.tag}: release is withdrawn or missing from the signed GitHub snapshot")

    def materialize(self, release: Release, dest: Path) -> None:
        """Publish a verified tree at a new destination in a caller-owned directory."""
        dest = Path(dest)
        if os.path.lexists(dest):
            raise SourceError("source destination already exists")
        self.verify(release)
        try:
            with tempfile.TemporaryDirectory(prefix=".cloister-source-", dir=dest.parent) as temp:
                stage = Path(temp) / "tree"
                stage.mkdir(mode=0o700)
                self.git.export(release.commit, stage)
                self.verify(release)
                if os.path.lexists(dest):
                    raise SourceError("source destination already exists")
                stage.rename(dest)
        except (OSError, ValueError):
            raise SourceError("could not materialize release source tree") from None
