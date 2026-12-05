# Self-host release policy and checklist

This file describes a proposed release process. It does not announce a release
or promise a release date, support response time, uptime, or service level.

## Versioning

Use `vMAJOR.MINOR.PATCH` tags. Increment MAJOR for incompatible operator or
data-format changes, MINOR for backward-compatible functionality, and PATCH
for backward-compatible fixes. Every published tag must identify one commit
and must never be moved or reused.

Support the latest stable tagged release only. Publish release notes that
identify migration requirements, configuration changes, security fixes, and
known limitations. Do not promise a fixed support period for older versions.

## Container identity

For every release, publish an immutable version tag and record the image digest
in the release notes. Do not use `latest` as the only release identifier.
Releases must be built from the tagged commit, and an existing version tag or
digest must not be overwritten.

## Release checklist

- [ ] #36 self-host/core acceptance evidence is complete.
- [ ] #37 self-host Compose packaging, migrations, and operator documentation
      are complete.
- [ ] CI and the required release checks pass on the tagged commit.
- [ ] The release includes the license and third-party notices applicable to
      the distributed image.
- [ ] Migration instructions, backup/restore boundaries, configuration
      requirements, and known limitations are in the release notes.
- [ ] The published image digest matches the image built from the tagged
      commit.
- [ ] The release notes make no managed-hosting, uptime, SLA, or support-time
      promise.

Do not publish a self-host release until every checklist item is evidenced.
Cloud charging and its separate launch gates are not evidence of self-host
release readiness.
