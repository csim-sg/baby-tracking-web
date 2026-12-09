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
  The 2026-12-09 note below observes the moving `node:22-alpine` tag only.
  It is not that re-run, and it does not pin the Dockerfile.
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

- [x] #36 self-host/core acceptance evidence is complete (closed 2026-12-08;
      board Done).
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
      repository tree). **Engineering evidence, not a release:** on
      2026-12-09 a local linux/amd64 image built from commit `9f91585`
      contained `/app/licenses/LICENSE`, `NOTICE`, and
      `THIRD-PARTY-LICENSES.md`, byte-identical to that commit. The image
      was not tagged for publication and was not pushed. Repeat the check
      on the tagged release commit before publication. Commands, digests,
      and checksums are in the R1 section below.
- [ ] **R4 — Alpine / `node:22-alpine` GPL base-image obligations (open).**
      The retrieval map below covers the package versions already
      inventoried (Alpine 3.24.4). `GPL-SOURCE-OFFER.md` is an unpublished
      template with blanks for a later founder signature. That template is
      not a written offer, is not in force, and does not ship corresponding
      source. The 2026-12-09 image is Alpine 3.25.0, so the 3.24 map does
      not describe it. R4 stays open.
- [ ] Migration instructions, backup/restore boundaries, configuration
      requirements, and known limitations are in the release notes.
- [ ] The published image digest matches the image built from the tagged
      commit. No release digest is published. Digests of the moving
      `node:22-alpine` tag recorded below are observations, not a pin.
- [ ] The release notes make no managed-hosting, uptime, SLA, or support-time
      promise.

Do not publish a self-host release until every checklist item is evidenced.

## R4 — base-image source retrieval (engineering record)

This section is an engineering record of where the sources named by Alpine
for specific inventoried package versions can be found, and of what a
GPL-2.0 written offer would have to be. It is not legal advice, not a
compliance certification, and not a statement that any image meets the
licences of its base packages.

The `Dockerfile` still uses the moving tag `node:22-alpine`. It is not
digest-pinned. `THIRD-PARTY-LICENSES.md` records one earlier BuildKit
resolution, `node@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a`
(Alpine 3.24.4 and the package versions in that file's section 3.1). On
2026-12-08, and again on 2026-12-09, the Docker Hub tag
`library/node:22-alpine` reported tag digest
`sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694`
and linux/amd64 digest
`sha256:6a0bf90f61533d4e81c50cde9fef48e29ee57f96ad8c8fe55b1d2dbeb234cb5f`.
Neither equals the inventoried digest. These two digests are observations
of the moving tag. They are not a release pin, and the Dockerfile was not
changed to use them. The retrieval map below applies only to the
inventoried 3.24.4 versions. A recipient of a different image must read
that image, not this map.

### How a recipient locates the Alpine build inputs

1. In the image actually received, read `/lib/apk/db/installed`. apk-tools
   3.0.9 (`doc/apk-package.5.scd` at tag `v3.0.9`) names the keys used there:
   `P` package, `V` version, `L` license, `o` origin, and `c` repo-commit
   ("repository commit hash from which the package was built"). If `c:` is
   present, that commit is the one to check out. This check did not re-read
   an image, so it does not claim `c:` is populated in the inventoried
   image. Subpackages share the origin's APKBUILD: `busybox-binsh` and
   `ssl_client` with `busybox`; `libapk` with `apk-tools`;
   `alpine-baselayout-data` with `alpine-baselayout`; `scanelf` with
   `pax-utils`; `libgcc`, `libstdc++` and `libatomic` with `gcc`;
   `musl-utils` with `musl`.
2. If `c:` is absent, use aports branch `3.24-stable`
   (`https://gitlab.alpinelinux.org/alpine/aports`) for an Alpine 3.24 image
   and find the commit whose APKBUILD `pkgver` and `pkgrel` equal `V:`. Do
   not use the branch tip when it has moved. On 2026-12-08 the tip of
   `main/busybox` was `1.37.0-r32` and the tip of `main/apk-tools` was
   `3.0.11-r0`; the inventoried image has `1.37.0-r31` and `3.0.9-r0`. The
   commits in the table below were found that way.
3. The build inputs named by that APKBUILD are the upstream file in
   `source=` plus the patch and extra files in the same commit. The upstream
   tarball alone is not the Alpine build.

Checked on 2026-12-08 through the GitLab aports API: each commit below is
on `3.24-stable`, and that commit's APKBUILD declares the inventoried
`pkgver`/`pkgrel` and license string. Upstream URLs were probed only as
noted. Nothing here was rebuilt, and no binary in an image was hash-matched
to these inputs.

| Origin | Image packages | Version | aports commit | What `source=` names |
| --- | --- | --- | --- | --- |
| `main/busybox` | `busybox`, `busybox-binsh`, `ssl_client` | 1.37.0-r31 | `c3ef5d10e6ef6528852c51f0564963e2f8c1be19` | `https://busybox.net/downloads/busybox-1.37.0.tar.bz2` (HTTP 200) plus patches in that commit. License field `GPL-2.0-only`. |
| `main/apk-tools` | `apk-tools`, `libapk` | 3.0.9-r0 | `13685e8f2cf1c103cbba2fb9efcfcf19f4918df0` | `https://gitlab.alpinelinux.org/alpine/apk-tools/-/archive/v3.0.9/apk-tools-v3.0.9.tar.gz` (HTTP 200, `application/octet-stream`; body not hashed) plus `repo-hash-sha1.patch`. License field `GPL-2.0-only`. |
| `main/alpine-baselayout` | `alpine-baselayout`, `alpine-baselayout-data` | 3.7.2-r1 | `60a7585bbab2fa0f762504eb617dbca90216e31f` | Files in that commit, plus the netbase v6.4 `protocols` and `services` URLs named in the APKBUILD. Those two URLs were not confirmed as file content in this check. License field `GPL-2.0-only`. |
| `main/pax-utils` | `scanelf` | 1.3.9-r1 | `c61801eeacb3ffcd9c2025b09e402153bb93fb39` | `https://dev.gentoo.org/~sam/distfiles/app-misc/pax-utils/pax-utils-1.3.9.tar.xz` (HTTP 200). License field `GPL-2.0-only`. |
| `main/gcc` | `libgcc`, `libstdc++`, `libatomic` | 15.2.0-r5 | `fd4fecacbfd0cd40be42efa3c9d72bc03a88428c` | `https://gcc.gnu.org/pub/gcc/releases/gcc-15.2.0/gcc-15.2.0.tar.xz` (HTTP 200) plus Alpine patches in that commit. License field `GPL-2.0-or-later AND LGPL-2.1-or-later`. |
| `main/musl` | `musl-utils` | 1.2.6-r3 | `8f79d39391b46d6dbf1800fb68b8212a21d5ee2e` | Subpackage license field `MIT AND BSD-2-Clause AND GPL-2.0-or-later`. The musl tarball URL named by the APKBUILD was not fetched (connection to `musl.libc.org` timed out). The GPL input found in that commit is `main/musl/iconv.c`, whose header says it is licensed under GPL version 2 or later. `getent.c` and `getconf.c` in the same commit are BSD-2-Clause. The `musl` package license field itself is `MIT`. |

License texts for these Alpine packages are still absent from the image, as
recorded in `THIRD-PARTY-LICENSES.md` section 3.1. Other base-image packages
in that section (OpenSSL, `ca-certificates-bundle`, `musl`, `zlib`,
`alpine-keys`, `alpine-release`) are also still without their license texts
in the image. This section does not close that gap.

### Written offer

The rows whose license field is `GPL-2.0-only` are busybox, apk-tools,
alpine-baselayout and pax-utils. `main/musl/iconv.c` at the musl commit
above states GPL version 2 or later. GPL-2.0 section 3 allows object-code
distribution when the distributor also either accompanies the object code
with the complete corresponding machine-readable source, or accompanies it
with a written offer, valid for at least three years, to give any third
party that source for a charge no more than the cost of physically
performing the distribution. Passing on someone else's offer is limited to
noncommercial distribution.

This repository does not put that source in the image. `GPL-SOURCE-OFFER.md`
is a template a founder could fill, sign, and publish later. Until that
happens the template is not a written offer, is not in force, and does not
accompany any image. The retrieval map is for the inventoried 3.24.4
versions only. It is not source accompanying a distributed image, and it is
not a written offer from Antpolis. Publishing the map or the template does
not meet either GPL-2.0 section 3 alternative.

### GCC runtime-library exception

The inventoried apk database and the gcc APKBUILD at
`fd4fecacbfd0cd40be42efa3c9d72bc03a88428c` both give
`libgcc`, `libstdc++` and `libatomic` 15.2.0-r5 the license string
`GPL-2.0-or-later AND LGPL-2.1-or-later`. That string does not name a
runtime exception.

Upstream GCC 15.2.0, the tarball named by that APKBUILD, ships
`COPYING.RUNTIME`: "GCC RUNTIME LIBRARY EXCEPTION, Version 3.1, 31 March
2009". Fetched from the `gcc-mirror/gcc` tag `releases/gcc-15.2.0`, that
text says the exception is an additional permission under GPLv3 section 7
and applies to a given file that bears a notice that the file is governed
by GPLv3 along with the exception. `libatomic/libatomic_i.h` at that same
tag carries that notice (GPL version 3 or later, plus exception 3.1).

Not verified, and therefore not claimed: that the Alpine patches at the
commit above preserve that notice; that the installed `libgcc`,
`libstdc++` or `libatomic` objects in any Toddlebook or `node:22-alpine`
image were built from that tarball plus those patches; that `libstdc++`
and `libgcc` headers in the tarball were each inspected; or that the
exception covers any program those libraries are linked into. The exception
is the upstream document to read next to the apk license string. It is not
a verified property of the shipped libraries.

### R4 stays open

R4 remains an open release gate. Still required before any image
publication: pin and re-inventory the digest that is actually built; ship
the base-package license texts or otherwise keep them with the image;
accompany the GPL object code with its corresponding source or with a real
written offer from the distributor; and verify the GCC runtime exception
against the shipped library versions. Digest pinning alone does not close
R4. This section does not close it. `GPL-SOURCE-OFFER.md` does not close
it either: the file is an unpublished template.

## Traceability note — cloud gates remain separate

Cloud charging and its launch gates are **not** evidence of self-host release
readiness, and self-host release work is not evidence that cloud charging
may start. Specifically:

- #40 (pre-charging privacy / terms / tax / support) is Done on the cloud
  track (closed 2026-12-08; board Done on 2026-12-09). That closure stays
  on the cloud track. It does not satisfy a self-host release checklist
  item and does not mean a self-host release is a cloud launch.
- #38 (cloud deployment, configuration, and secrets) remains open. On
  2026-12-09 the issue is open and the board state is Blocked. It is not a
  self-host release gate and is not completed by this slice.
- #42 (restore drill / RPO–RTO evidence) remains open and deferred. On
  2026-12-09 the issue is open and the board state is Blocked. Progress on
  #41 does not complete it.

Closing or progressing #41 must not imply that the cloud track and the
self-host release track are the same gate.

## R1 — notices inside an image built from current main

Checked on 2026-12-09 against commit `9f915858ca0c6486d3add2ae7a1c75b3d092c443`
(`origin/main` at the start of this slice; merge of PR #85). Docker client
and server 29.10.1. The worktree was
`/home/chrissim/Projects/worktree/baby-tracking-web/issue-41-finish`. The
local image tag `toddlebook-r1-verify:9f91585` was not pushed and is not a
release tag. Local image id
`sha256:f7fe55bb733d84da3b9bffad40e33fe3f9aae8c6532afd5fb5f3b9888ebfdad3`
(created 2026-12-09T01:53:21Z). That id is a local build identifier only.

Commands:

```sh
docker pull node:22-alpine
docker buildx imagetools inspect node:22-alpine
docker build -t toddlebook-r1-verify:9f91585 .
docker run --rm --entrypoint ls toddlebook-r1-verify:9f91585 -la /app/licenses
docker run --rm --entrypoint sha256sum toddlebook-r1-verify:9f91585 \
  /app/licenses/LICENSE /app/licenses/NOTICE /app/licenses/THIRD-PARTY-LICENSES.md
sha256sum LICENSE NOTICE THIRD-PARTY-LICENSES.md
```

The runtime user is `node` (uid 1000). That user can list `/app/licenses`.
The directory contains only these three files, mode `0644`, owner `node`:

| File | Bytes | SHA-256 (image and worktree match) |
| --- | --- | --- |
| `LICENSE` | 1073 | `040e308bdf1016378cdd08eb7b97e6d01af3040b4c8e3e5c9e2adcd4608e3d46` |
| `NOTICE` | 5129 | `463f17fc4352419eb910fe951c1e26a51cadaef8a254c9ecb5b013b9de4fb845` |
| `THIRD-PARTY-LICENSES.md` | 74154 | `0be6267264601a8027c2d893f61bec004c31eaf6fb5016c2343c94f29f12fdf6` |

`LICENSE` in that tree begins `MIT License` / `Copyright (c) 2026 Antpolis Pte Ltd`.
This documentation commit does not modify those three files, so the same
checksums still identify them here. This check does not re-run the
application-layer bundler inventory in `THIRD-PARTY-LICENSES.md` section 1
(that record remains the 2026-12-04 inspection at `01ef074`). It also does
not make this commit a tagged release. The checklist item for a published
release image stays open.

## Base-image observation on 2026-12-09 (not a release pin)

`docker image inspect` and `docker buildx imagetools inspect` on
`node:22-alpine`, after `docker pull`, reported the same digests as the
2026-12-08 observation:

- tag / index digest: `sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694`
- linux/amd64 manifest: `sha256:6a0bf90f61533d4e81c50cde9fef48e29ee57f96ad8c8fe55b1d2dbeb234cb5f`

The linux/amd64 manifest annotations name base `alpine:3.25` at
`sha256:9a02d613f3a6d99870f9a9dd74a8cd2fe7cd1e61ff8d0b44381464e26b8b8d0d`,
image created 2026-12-04T17:43:13Z, source revision
`805b69a35b265509ab9ce22d404282825c0d1a50` on
`nodejs/docker-node` path `22/alpine3.25`. The Dockerfile was not changed
to pin either digest.

The app image and `node:22-alpine` had the same `/lib/apk/db/installed`
(19 packages) and the same `/etc/alpine-release` (`3.25.0`). Node in that
image is v22.23.5, npm 10.9.9, corepack 0.36.0. License labels match
section 3.1 of `THIRD-PARTY-LICENSES.md`. Versions do not: the inventoried
image is Alpine 3.24.4. The `c:` repo-commit field is populated in this
image. Those commits were read from the image and were not checked out, and
no upstream tarball was fetched for them. The 3.24 retrieval map above does
not describe this image.

| Package | Inventoried 3.24.4 | Observed 3.25.0 | Observed `c:` |
| --- | --- | --- | --- |
| `alpine-baselayout`, `alpine-baselayout-data` | 3.7.2-r1 | 3.8.0-r0 | `5b1304f9d08f9bd7f8780f7d0cf47f99518b6a65` |
| `alpine-keys` | 2.6-r0 | 2.6-r0 | `b9f23becced4d7b3ccc0fa0f28530243ccd314a0` |
| `alpine-release` | 3.24.4-r0 | 3.25.0-r0 | `9ab452d70bdd82da9bb573e02c95d5ef0ba45892` |
| `apk-tools`, `libapk` | 3.0.9-r0 | 3.0.11-r0 | `2352a603e541c6c9f08c6099c8c101178779fb7d` |
| `busybox`, `busybox-binsh`, `ssl_client` | 1.37.0-r31 | 1.38.0-r9 | `670c4c332e98ff2e88db95867c088c82161d1cf5` |
| `ca-certificates-bundle` | 20261020-r0 | 20261020-r0 | `1c5642bff0a86736a8ae3a78f13977867add64ff` |
| `libgcc`, `libstdc++`, `libatomic` | 15.2.0-r5 | 15.2.0-r9 | `21530a8b7b00b34c648a6b3744d461f32203a885` |
| `libcrypto3`, `libssl3` | 3.5.9-r0 | 3.5.10-r0 | `50ad5d792191f346db948d0ca6614c561e3d3b4b` |
| `musl`, `musl-utils` | 1.2.6-r3 | 1.2.6-r7 | `68e3a21a1aa6cc7d2b493f6dcf2e3489d85bccac` |
| `scanelf` | 1.3.9-r1 | 1.3.11-r0 | `b52be3442ea62ff9338745ccac4792fd4c57ab46` |
| `zlib` | 1.3.2-r1 | 1.4-r0 | `b2950bb0ed4be3c96c018350a4d1848316bf211c` |

No base-package license text was added to the image. No corresponding
source was added. This observation does not close R4.

## AC-19 traceability (this slice does not close AC-19)

AC-19 asks for a final AC/FR/TR traceability record in which self-host
release gates are satisfied and cloud gates are not treated as done by
implication. This slice records the split. It does not re-audit every
acceptance criterion, and it does not close AC-19, because R4, a tagged
image, and release notes for a real self-host release are still open.

GitHub issue state on 2026-12-09 for milestone SPEC-002, from `gh issue list`
(board state only where this pass read the project item):

| Issues | GitHub | Board read this pass | Relation to self-host release |
| --- | --- | --- | --- |
| #18–#37, #67 | closed | #36 Done | Implementation and self-host acceptance inputs. #36 and #37 are the checklist items already marked above. Closing them does not publish a release. |
| #40 | closed | Done | Cloud pre-charging track. Not a self-host release gate. |
| #38 | open | Blocked | Cloud deployment and secrets. Open, and not implied done. |
| #39 | open | Backlog | GOV-001 / runbook. Open, and separate from this release. |
| #41 | open | In Progress at the start of this slice | This issue. R1 has local image evidence. R4 and the published tag stay open. |
| #42 | open | Blocked | Restore drill. Deferred, and not implied done. |
| #63 | open | In Progress | Cloud GTM follow-up. Not a self-host release gate. |
| #64, #65 | open | no canonical Workflow State | Cloud retention follow-ups. Not implied done. |
