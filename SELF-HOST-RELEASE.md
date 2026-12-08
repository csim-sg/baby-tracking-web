# Self-host release policy and checklist

This file describes a proposed release process. It does not announce a release
or promise a release date, support response time, uptime, or service level.
No image tag, digest, or release notes URL is published by this document.

## Open decisions recorded (OD-08 / OD-09)

### OD-08 — Project licence and notices

- Selection: MIT for the project's own work (founder-selected; unchanged).
- Copyright holder for the project `LICENSE`: Antpolis Pte Ltd, year 2026.
- Files: `LICENSE` (project MIT only — does not claim third-party components
  are MIT) and `NOTICE` (aggregated application-layer attributions required
  by the tech-lead disposition for Apache-2.0 `drizzle-orm` (R2), BSD-3-Clause
  `scmp` (R3), and ISC Lucide/Feather (R5)).
- Full application-layer inventory and license texts remain in
  `THIRD-PARTY-LICENSES.md`. That inventory must be re-run for the release
  commit and the pinned base-image digest before any published release.
- Presence of `LICENSE` / `NOTICE` records the selected licence and notice
  packaging inputs. It is not a claim that a distributed image is compliant.

### OD-09 — Versioning and supported-version policy

Recorded in the Versioning and Container identity sections below:
`vMAJOR.MINOR.PATCH` tags, immutable tags/digests, latest-stable support
only, and release notes that identify migrations, configuration changes,
security fixes, and known limitations without a fixed support period for
older versions. No tag or digest is published here.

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

- [ ] #36 self-host/core acceptance evidence is complete. (**still open**)
- [x] #37 self-host Compose packaging, migrations, and operator documentation
      are complete (closed 2026-12-08). The Dockerfile copies `LICENSE`,
      `NOTICE`, and `THIRD-PARTY-LICENSES.md` into `/app/licenses` when
      present (R1 packaging hook).
- [x] Project `LICENSE` (MIT, Antpolis Pte Ltd, 2026) and application-layer
      `NOTICE` (R2/R3/R5 attributions) are present in the repository
      (OD-08). Inventory refresh at the release commit remains required.
- [ ] CI and the required release checks pass on the tagged commit.
- [ ] The release includes the license and third-party notices applicable to
      the distributed image, verified inside the built image (not only in the
      repository tree).
- [ ] **R4 — Alpine / `node:22-alpine` GPL base-image obligations (open).**
      Before any image publication: record the exact base packages and their
      license texts for the pinned digest; verify the applicable GCC runtime
      library exception against the shipped `libstdc++` / `libgcc` /
      `libatomic` versions; and provide corresponding GPL source, or a valid
      accompanying written offer / offer information, for the GPL binaries
      (`busybox`, `apk-tools`, and related packages listed in
      `THIRD-PARTY-LICENSES.md` section 4). Pinning a digest alone is not
      sufficient. This document does not invent a source-offer mechanism or
      claim R4 is resolved.
- [ ] Migration instructions, backup/restore boundaries, configuration
      requirements, and known limitations are in the release notes.
- [ ] The published image digest matches the image built from the tagged
      commit. (No digest is recorded here; none has been published.)
- [ ] The release notes make no managed-hosting, uptime, SLA, or support-time
      promise.

Do not publish a self-host release until every checklist item is evidenced.

## Traceability note — cloud gates remain separate

Cloud charging and its launch gates are **not** evidence of self-host release
readiness. Specifically:

- #40 (pre-charging privacy / terms / tax / support) remains open or deferred
  on its own track.
- #42 (restore drill / RPO–RTO evidence) remains open or deferred on its own
  track.

Closing or progressing #41 must not imply those cloud gates are complete.
