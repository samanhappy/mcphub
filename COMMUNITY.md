# Community distribution (development candidate)

This is a downstream fork of [samanhappy/mcphub](https://github.com/samanhappy/mcphub), preserving its Apache-2.0 license, features and original agent guide. It is not the official upstream distribution. The optional [integration catalogue](https://github.com/Estcool9/mcphub-integrations) lives separately; Google Workspace and the Overleaf adapter remain independent services.

## Branch policy
- `upstream`: fast-forward-only mirror of upstream, initialized from the fork snapshot.
- `main`: reviewed community changes on top of upstream, no force push.
- `community/*`: candidate changes and regression tests.
- `sync/upstream-vX.Y.Z`: immutable sync PR branches.
- Stable is an image channel, not an automatic merge of unverified changes. Add branch protection and required checks on main before public releases.

The initial fork snapshot is a0e6afba4285ff716165fa72cfca648b9b4b8fb2 (upstream development commit, newer than the v1.3.8 release baseline). Do not label it v1.3.8. The first core change adds one bounded retry for transient modern tools/list failures, retaining authorization, identity isolation, original failure behavior, and no retry of tool calls by this helper.

## Maintainers
Read AGENTS.md first. Run focused Jest checks, lint, backend build, upstream CI, Docker smoke and the companion compatibility checks. Keep upstream-only changes separate from community code. Contribute generic fixes upstream. Never copy credentials, private deployment addresses or runtime settings. No migration of a real instance before a backup and test-account acceptance.

See [handover](docs/community/HANDOVER.md), [release and sync procedures](docs/community/RELEASE.md), [catalogue](https://github.com/Estcool9/mcphub-integrations).
