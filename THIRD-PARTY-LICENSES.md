# Third-party notices and license inventory

This file records which third-party components are distributed in the
self-host container image built from this repository, where their license
texts come from, and the obligations and compatibility flags with the
tech-lead disposition recorded for each. It is the evidence for the
"third-party rights/compatibility check" acceptance criterion of #41 (AC-18).

It is an engineering record for internal review. It is **not legal advice**,
and it does not claim that the distribution is compliant, or that every
component is compatible with the project's selected MIT licence. The recorded
tech-lead disposition in section 4 is likewise an engineering disposition, not
legal advice and not a claim of distribution compliance. This file describes
the one build in section 1 and must be re-verified for the commit and base
image a release is actually built from.

## 1. Build evidence

| Item | Value |
| --- | --- |
| Commit | `01ef074d0d2eccd01b1ebebfcf41f6b982a9a445` (`task/41-selfhost-release-readiness`) |
| Dockerfile | The two-stage Dockerfile at that commit: `node:22-alpine` build stage, `node:22-alpine` runtime stage that copied `/app/.output` only. After #37 the runtime stage also copies `/app/licenses` (populated from `LICENSE` / `NOTICE` / `THIRD-PARTY-LICENSES.md` when present). Re-verify the image at the release commit. |
| Built | 2026-12-04 with Docker 29.10.1 on linux/amd64. Local inspection build only; the image was never pushed or published |
| Base image | `node:22-alpine` resolved by BuildKit to `node@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a` |
| Base contents | Alpine 3.24.4, Node.js v22.23.5, npm 10.9.9, corepack 0.36.0, yarn 1.22.22 |
| Runtime image vs base | 110 filesystem entries added, all under `/app`; 0 removed; 0 changed outside `/app` (compared per entry on type, mode, uid/gid, size and SHA-256) |
| `/app/.output` | 100 files, 5,406,190 bytes: `nitro.json`, 23 browser assets (22 JS, 1 CSS) under `public/assets`, 76 server `.mjs` files |
| `.output` fingerprint | SHA-256 of the sorted per-file `sha256sum` listing of `.output`: `473b01c5ceeb7f58c0cba8c48a04e4ee649c085fbe3136195c869055671b567b` |

### How the bundled components were identified

1. The runtime image was built with the repository's Dockerfile and
   `/app/.output` was copied out of it. `.output` contains no `node_modules`
   and no license file of any kind: every third-party JavaScript package is
   compiled into chunks, so neither a file listing nor `package-lock.json` can
   show which packages are present.
2. A second build was run from the same build-stage image with an
   inspection-only Vite plugin that records the bundler's own module table
   (`chunk.modules`) for every emitted chunk, in all three build environments.
3. That inspection build reproduces the image build byte-for-byte for 98 of the
   100 files. The other two differ only in embedded build timestamps (`date`
   in `nitro.json`; asset `mtime` values inside `server/index.mjs`), so the
   module tables describe the shipped bytes.
4. The tables were cross-checked against the shipped bytes:
   - path comments of the form `// node_modules/<package>/…` that survive in
     the unminified server chunks name 48 packages; all 48 are in the tables
     and none is outside them;
   - the five packages that occur only inside chunks without such comments
     (`@tanstack/react-start`, `@tanstack/react-start-server`,
     `@tanstack/start-client-core`, `@tanstack/start-server-core`,
     `@tanstack/start-storage-context`) were confirmed by matching distinctive
     identifiers and string literals from their source files against the
     shipped chunks.
5. The shipped files were scanned for preserved license, copyright and
   attribution comments. This is how `scmp` and `qss` in section 2.2 were
   found; a module table cannot show code carried inside another package.

### Limitations

- One platform (linux/amd64), one build. `node:22-alpine` is a moving tag: the
  base-layer package list in section 3 holds for the digest above and changes
  when the tag is rebuilt.
- No unit, integration or E2E tests were run. Nothing here says the image
  works.
- The build is not byte-reproducible from the same commit because of the
  embedded timestamps.
- Each license text was taken from one source, named per component: the
  installed package of the exact shipped version where it carries a license
  file, otherwise the upstream repository at the matching tag or commit. Texts
  were not compared against a second source.
- Tailwind CSS derives the stylesheet from every file in the build context,
  Markdown included, so the wording of this file can change the shipped CSS.
  A draft of this file contained one ordinary English word that is also a
  Tailwind utility name, and the rebuilt stylesheet gained that utility's
  rule (29 bytes), which changed the content-hashed names of 34 output
  files. This version was rebuilt and compared: its `.output` is identical to
  the inspected one apart from the two timestamp files.
- No lawyer has reviewed this file.

## 2. Application layer: what the Dockerfile adds

### 2.1 npm packages compiled into `.output`

55 distinct package names are bundled (56 installed copies,
because two versions of `rou3` are reached from different parents). All
55 are entries in `package-lock.json`. "browser" means code in
`public/assets`; "server" means code under `server/`. 14 names occur in both,
39 only on the server and 2 only in the browser. Declared
licenses: 49 MIT; 3 ISC; 1 Apache-2.0; 1 MIT-0; 1 Unlicense. The full texts are in section 6.

| Package | Version | Declared license | Bundled in | Notice text source |
| --- | --- | --- | --- | --- |
| `@better-auth/core` | 1.7.28 | MIT | server | package file `LICENSE.md` (6.2) |
| `@better-auth/kysely-adapter` | 1.7.28 | MIT | server | package file `LICENSE.md` (6.2) |
| `@better-auth/memory-adapter` | 1.7.28 | MIT | server | package file `LICENSE.md` (6.2) |
| `@better-auth/telemetry` | 1.7.28 | MIT | server | package file `LICENSE.md` (6.2) |
| `@better-auth/utils` | 0.5.1 | MIT | server | package file `LICENSE` (6.1) |
| `@better-fetch/fetch` | 1.3.3 | MIT | server | package file `LICENSE` (6.1) |
| `@noble/ciphers` | 2.4.0 | MIT | server | package file `LICENSE` (6.2) |
| `@noble/hashes` | 2.4.0 | MIT | server | package file `LICENSE` (6.2) |
| `@tanstack/history` | 1.162.5 | MIT | browser + server | package file `LICENSE` (6.1) |
| `@tanstack/react-router` | 1.170.46 | MIT | browser + server | package file `LICENSE` (6.1) |
| `@tanstack/react-start` | 1.169.7 | MIT | browser + server | package file `LICENSE` (6.1) |
| `@tanstack/react-start-client` | 1.168.45 | MIT | browser | package file `LICENSE` (6.1) |
| `@tanstack/react-start-server` | 1.167.52 | MIT | server | package file `LICENSE` (6.1) |
| `@tanstack/react-store` | 0.11.4 | MIT | browser + server | package file `LICENSE` (6.1) |
| `@tanstack/router-core` | 1.171.39 | MIT | browser + server | package file `LICENSE` (6.1) |
| `@tanstack/start-client-core` | 1.170.39 | MIT | browser + server | package file `LICENSE` (6.1) |
| `@tanstack/start-server-core` | 1.169.45 | MIT | server | package file `LICENSE` (6.1) |
| `@tanstack/start-storage-context` | 1.167.41 | MIT | server | package file `LICENSE` (6.1) |
| `@tanstack/store` | 0.11.3 | MIT | browser + server | package file `LICENSE` (6.1) |
| `better-auth` | 1.7.28 | MIT | server | package file `LICENSE.md` (6.2) |
| `better-call` | 1.4.6 | MIT | server | package file `LICENSE` (6.1) |
| `cookie-es` | 3.1.1 | MIT | browser + server | package file `LICENSE` (6.4) |
| `defu` | 6.1.7 | MIT | server | package file `LICENSE` (6.1) |
| `drizzle-orm` | 0.45.4 | Apache-2.0 | server | upstream — the package has no license file (6.16) |
| `h3` | 2.0.8 | MIT | server | package file `LICENSE` (6.1) |
| `isbot` | 5.2.3 | Unlicense | server | package file `LICENSE` (6.14) |
| `jose` | 6.2.18 | MIT | server | package file `LICENSE.md` (6.1) |
| `kysely` | 0.29.9 | MIT | server | package file `LICENSE` (6.1) |
| `lucide-react` | 0.468.0 | ISC | browser + server | package file `LICENSE` (6.11) |
| `nitro` | 3.0.261103-rc | MIT | server | package file `LICENSE` (6.7) |
| `nodemailer` | 10.6.1 | MIT-0 | server | package file `LICENSE` (6.13) |
| `pg` | 8.23.1 | MIT | server | package file `LICENSE` (6.1) |
| `pg-cloudflare` | 1.4.1 | MIT | server | package file `LICENSE` (6.1) |
| `pg-connection-string` | 2.14.1 | MIT | server | package file `LICENSE` (6.1) |
| `pg-int8` | 1.0.1 | ISC | server | package file `LICENSE` (6.12) |
| `pg-pool` | 3.14.0 | MIT | server | package file `LICENSE` (6.1) |
| `pg-protocol` | 1.16.1 | MIT | server | package file `LICENSE` (6.1) |
| `pg-types` | 2.2.0 | MIT | server | upstream — the package has no license file (6.1) |
| `pgpass` | 1.0.5 | MIT | server | upstream — the package has no license file (6.1) |
| `postgres-array` | 2.0.0 | MIT | server | package file `license` (6.1) |
| `postgres-bytea` | 1.0.1 | MIT | server | package file `license` (6.1) |
| `postgres-date` | 1.0.7 | MIT | server | package file `license` (6.1) |
| `postgres-interval` | 1.2.0 | MIT | server | package file `license` (6.1) |
| `react` | 19.3.1 | MIT | browser + server | package file `LICENSE` (6.1) |
| `react-dom` | 19.3.1 | MIT | browser + server | package file `LICENSE` (6.1) |
| `rou3` (nested under `better-call`) | 0.9.2 | MIT | server | package file `LICENSE` (6.1) |
| `rou3` | 1.0.0 | MIT | server | package file `LICENSE` (6.1) |
| `scheduler` | 0.28.0 | MIT | browser | package file `LICENSE` (6.1) |
| `seroval` | 1.8.2 | MIT | browser + server | package file `LICENSE` (6.3) |
| `seroval-plugins` | 1.8.0 | MIT | browser + server | package file `LICENSE` (6.3) |
| `split2` | 4.2.0 | ISC | server | package file `LICENSE` (6.11) |
| `srvx` | 1.0.8 | MIT | server | package file `LICENSE` (6.1) |
| `stripe` | 23.2.0 | MIT | server | package file `LICENSE` (6.1) |
| `use-sync-external-store` | 1.7.0 | MIT | browser + server | package file `LICENSE` (6.1) |
| `xtend` | 4.0.2 | MIT | server | package file `LICENSE` (6.1) |
| `zod` | 4.6.7 | MIT | server | package file `LICENSE` (6.1) |

### 2.2 Third-party code carried inside shipped packages

None of these is an entry in `package-lock.json`; an inventory derived from
the lockfile cannot see them.

| Component | License | Where it is in `.output` | How it was found | Text |
| --- | --- | --- | --- | --- |
| `hookable` | MIT | inlined in `nitro` (`dist/runtime/_libs/hookable.mjs`) → `server/index.mjs` | module table; listed in nitro's bundled-license file | 6.6 |
| `ufo` | MIT | inlined in `nitro` (`dist/runtime/_libs/ufo.mjs`) → `server/index.mjs` | module table; listed in nitro's bundled-license file | 6.9 |
| `scmp` secure-compare routine | BSD-3-Clause | `secureCompare` in the Stripe SDK → `server/_libs/stripe.mjs` | preserved comment "Secure compare, from https://github.com/freewil/scmp" | 6.15 |
| `qss` | MIT | reimplementation in `@tanstack/router-core` → `server/_libs/@tanstack/react-router+[...].mjs` and `public/assets/createServerFn-DYVBF7T2.js` | preserved comment in the shipped chunk | 6.1 |
| `cookie`, `set-cookie-parser` | MIT | parsing code in `cookie-es`, whose license says it is "based on" both | copyright lines in the `cookie-es` license file | 6.4 |
| Feather (Cole Bemis) | MIT | icon portions of `lucide-react` | copyright line in the `lucide-react` license file | 6.11 |
| `fetchdts` | MIT | listed by `h3` as a bundled dependency; its three exported symbols were not found in the shipped `h3` chunk, so no `fetchdts` code was identified | `h3` bundled-license file | 6.5 |

Notes on two lockfile packages that read differently from their declared
identifier:

- `@noble/ciphers` declares MIT and its license file carries two copyright
  lines (Paul Miller and Thomas Pornin); `@noble/hashes` declares MIT and
  carries one (Paul Miller). Both are in 6.2.
- `nitro` declares MIT and points to `dist/THIRD-PARTY-LICENSES.md` for its
  bundled dependencies. That file lists 63 dependency entries, two of them
  under Apache-2.0 terms (`@apphosting/common`, `@cloudflare/workers-utils`).
  Of that list, only `hookable` and `ufo` were identified in the nitro runtime
  modules that are shipped; the Apache-2.0 entries are not among them.

### 2.3 Build-tool code and generated output in `.output`

| Component | License | Where it is in `.output` |
| --- | --- | --- |
| rolldown runtime helper (`rolldown@1.2.19`) | MIT | `server/_runtime.mjs`, `server/_ssr/rolldown-runtime-DDijeYup.mjs`, `public/assets/react-DvXU6kJ2.js` |
| Vite modulepreload helper (`vite@8.3.8`) | MIT | `public/assets/index-B8mzXytI.js` |
| Stylesheet generated by Tailwind CSS (`tailwindcss@4.3.5`) | MIT | `public/assets/index-CvmWXxVe.css` (36,616 bytes) |

No module from `lightningcss` 1.33.0 (MPL-2.0) or `caniuse-lite` 1.0.30001827
(CC-BY-4.0) is in the bundled output and `.output` holds no native module;
they are build-time inputs to that stylesheet. The `caniuse-lite` data is not
in `.output` either: a search of the 100 shipped files for its packed support
and usage strings, its numeric tables and its compound browser identifiers
found none (see R6). The other 174 lockfile-only packages are listed in 2.4.
The two Vite optional-peer placeholders (`@opentelemetry/api`, `pg-native`)
are empty stubs; neither package is installed or shipped.

The stylesheet imports DM Sans and Nunito from `fonts.googleapis.com` at
browser run time. The font files are not in the image.

### 2.4 Lockfile entries that are not distributed

`package-lock.json` has 241 package entries (231 distinct names).
55 names are bundled into the image (2.1); the other 176 have no
module in the bundled output. By license identifier:

  - MPL-2.0: `lightningcss`, `lightningcss-android-arm64`, `lightningcss-darwin-arm64`, `lightningcss-darwin-x64`, `lightningcss-freebsd-x64`, `lightningcss-linux-arm-gnueabihf`, `lightningcss-linux-arm64-gnu`, `lightningcss-linux-arm64-musl`, `lightningcss-linux-x64-gnu`, `lightningcss-linux-x64-musl`, `lightningcss-win32-arm64-msvc`, `lightningcss-win32-x64-msvc`
  - ISC: `ansis`, `electron-to-chromium`, `lru-cache`, `picocolors`, `semver`, `yallist`
  - Apache-2.0: `baseline-browser-mapping`, `detect-libc`, `expect-type`, `playwright-core`, `typescript`
  - BSD-3-Clause: `diff`, `source-map`, `source-map-js`
  - 0BSD: `tslib`
  - BlueOak-1.0.0: `graceful-fs`
  - CC-BY-4.0: `caniuse-lite`
  - Python-2.0: `argparse`
  - MIT: 146 packages — see the full list below

Five of these names still relate to the image by another route: `ufo` is
inlined inside `nitro` (2.2), `set-cookie-parser` code is carried by
`cookie-es` (2.2), and the `rolldown` and `vite` runtime helpers and the
`tailwindcss`-generated stylesheet are listed in 2.3.

<details>
<summary>All 176 lockfile-only names</summary>

`@babel/code-frame`, `@babel/compat-data`, `@babel/core`, `@babel/generator`, `@babel/helper-compilation-targets`, `@babel/helper-globals`, `@babel/helper-module-imports`, `@babel/helper-module-transforms`, `@babel/helper-plugin-utils`, `@babel/helper-string-parser`, `@babel/helper-validator-identifier`, `@babel/helper-validator-option`, `@babel/helpers`, `@babel/parser`, `@babel/plugin-transform-react-jsx-self`, `@babel/plugin-transform-react-jsx-source`, `@babel/template`, `@babel/traverse`, `@babel/types`, `@better-auth/drizzle-adapter`, `@better-auth/mongo-adapter`, `@better-auth/prisma-adapter`, `@emnapi/core`, `@emnapi/runtime`, `@emnapi/wasi-threads`, `@jridgewell/gen-mapping`, `@jridgewell/remapping`, `@jridgewell/resolve-uri`, `@jridgewell/sourcemap-codec`, `@jridgewell/trace-mapping`, `@napi-rs/wasm-runtime`, `@oozcitak/dom`, `@oozcitak/infra`, `@oozcitak/url`, `@oozcitak/util`, `@oxc-project/types`, `@rolldown/binding-android-arm-eabi`, `@rolldown/binding-android-arm64`, `@rolldown/binding-darwin-arm64`, `@rolldown/binding-darwin-x64`, `@rolldown/binding-freebsd-x64`, `@rolldown/binding-linux-arm-gnueabihf`, `@rolldown/binding-linux-arm64-gnu`, `@rolldown/binding-linux-arm64-musl`, `@rolldown/binding-linux-ppc64-gnu`, `@rolldown/binding-linux-s390x-gnu`, `@rolldown/binding-linux-x64-gnu`, `@rolldown/binding-linux-x64-musl`, `@rolldown/binding-openharmony-arm64`, `@rolldown/binding-wasm32-wasi`, `@rolldown/binding-win32-arm64-msvc`, `@rolldown/binding-win32-x64-msvc`, `@rolldown/pluginutils`, `@standard-schema/spec`, `@tailwindcss/node`, `@tailwindcss/oxide`, `@tailwindcss/oxide-android-arm64`, `@tailwindcss/oxide-darwin-arm64`, `@tailwindcss/oxide-darwin-x64`, `@tailwindcss/oxide-freebsd-x64`, `@tailwindcss/oxide-linux-arm-gnueabihf`, `@tailwindcss/oxide-linux-arm64-gnu`, `@tailwindcss/oxide-linux-arm64-musl`, `@tailwindcss/oxide-linux-x64-gnu`, `@tailwindcss/oxide-linux-x64-musl`, `@tailwindcss/oxide-wasm32-wasi`, `@tailwindcss/oxide-win32-arm64-msvc`, `@tailwindcss/oxide-win32-x64-msvc`, `@tailwindcss/vite`, `@tanstack/react-start-rsc`, `@tanstack/router-generator`, `@tanstack/router-plugin`, `@tanstack/router-utils`, `@tanstack/start-fn-stubs`, `@tanstack/start-plugin-core`, `@tanstack/virtual-file-routes`, `@tybys/wasm-util`, `@types/babel__core`, `@types/babel__generator`, `@types/babel__template`, `@types/babel__traverse`, `@types/chai`, `@types/deep-eql`, `@types/estree`, `@types/node`, `@types/pg`, `@types/react`, `@types/react-dom`, `@vitejs/plugin-react`, `@vitest/mocker`, `@vitest/spy`, `ansis`, `argparse`, `assertion-error`, `babel-dead-code-elimination`, `baseline-browser-mapping`, `browserslist`, `caniuse-lite`, `chai`, `chokidar`, `convert-source-map`, `crossws`, `csstype`, `debug`, `detect-libc`, `diff`, `electron-to-chromium`, `enhanced-resolve`, `env-runner`, `es-module-lexer`, `escalade`, `estree-walker`, `expect-type`, `exsolve`, `fdir`, `fetchdts`, `fsevents`, `gensync`, `graceful-fs`, `jiti`, `js-tokens`, `js-yaml`, `jsesc`, `json5`, `lightningcss`, `lightningcss-android-arm64`, `lightningcss-darwin-arm64`, `lightningcss-darwin-x64`, `lightningcss-freebsd-x64`, `lightningcss-linux-arm-gnueabihf`, `lightningcss-linux-arm64-gnu`, `lightningcss-linux-arm64-musl`, `lightningcss-linux-x64-gnu`, `lightningcss-linux-x64-musl`, `lightningcss-win32-arm64-msvc`, `lightningcss-win32-x64-msvc`, `lru-cache`, `magic-string`, `ms`, `nanoid`, `nanostores`, `node-releases`, `obug`, `ocache`, `pathe`, `picocolors`, `picomatch`, `playwright-core`, `postcss`, `prettier`, `react-refresh`, `readdirp`, `rolldown`, `semver`, `set-cookie-parser`, `source-map`, `source-map-js`, `std-env`, `tailwindcss`, `tapable`, `tinybench`, `tinyexec`, `tinyglobby`, `tslib`, `typescript`, `ufo`, `undici-types`, `unplugin`, `update-browserslist-db`, `vite`, `vitefu`, `vitest`, `webpack-virtual-modules`, `why-is-node-running`, `xmlbuilder2`, `yallist`

</details>

### 2.5 Notices that survive inside the shipped files

The 23 browser assets are minified and contain no license or copyright
comment. The server chunks are unminified and keep eleven comment blocks:

| File | Preserved comment |
| --- | --- |
| `server/_libs/react.mjs` | React license banner (`react.production.js`, Meta Platforms, Inc. and affiliates) |
| `server/_libs/@tanstack/react-router+[...].mjs` | the `qss` attribution; React license banners for `react-jsx-runtime`, `use-sync-external-store-shim`, `use-sync-external-store-shim/with-selector`, `react-dom`, `react-dom-server-legacy.node`, `react-dom-server.node` |
| `server/_libs/noble__ciphers.mjs` | `/*! noble-ciphers - MIT License (c) 2023 Paul Miller (paulmillr.com) */` |
| `server/_libs/lucide-react.mjs`, `server/_libs/lucide-react2.mjs` | `@license lucide-react v0.468.0 - ISC` |

No other component's notice is present in the image.

## 3. Base image layer (unmodified `node:22-alpine`)

### 3.1 Alpine packages

License strings are copied from the image's own apk database
(`/lib/apk/db/installed`). No license text for any of these packages is
present in the image.

| Alpine package | Version | License string in the image's apk database | Description |
| --- | --- | --- |
| `alpine-baselayout` | 3.7.2-r1 | GPL-2.0-only | Alpine base dir structure and init scripts |
| `alpine-baselayout-data` | 3.7.2-r1 | GPL-2.0-only | Alpine base dir structure and init scripts |
| `alpine-keys` | 2.6-r0 | MIT | Public keys for Alpine Linux packages |
| `alpine-release` | 3.24.4-r0 | MIT | Alpine release data |
| `apk-tools` | 3.0.9-r0 | GPL-2.0-only | Alpine Package Keeper - package manager for alpine |
| `busybox` | 1.37.0-r31 | GPL-2.0-only | Size optimized toolbox of many common UNIX utilities |
| `busybox-binsh` | 1.37.0-r31 | GPL-2.0-only | busybox ash /bin/sh |
| `ca-certificates-bundle` | 20261020-r0 | MPL-2.0 AND MIT | Pre generated bundle of Mozilla certificates |
| `libapk` | 3.0.9-r0 | GPL-2.0-only | Alpine Package Keeper - package manager for alpine |
| `libatomic` | 15.2.0-r5 | GPL-2.0-or-later AND LGPL-2.1-or-later | GCC Atomic library |
| `libcrypto3` | 3.5.9-r0 | Apache-2.0 | Crypto library from openssl |
| `libgcc` | 15.2.0-r5 | GPL-2.0-or-later AND LGPL-2.1-or-later | GNU C compiler runtime libraries |
| `libssl3` | 3.5.9-r0 | Apache-2.0 | SSL shared libraries |
| `libstdc++` | 15.2.0-r5 | GPL-2.0-or-later AND LGPL-2.1-or-later | GNU C++ standard runtime library |
| `musl` | 1.2.6-r3 | MIT | the musl c library (libc) implementation |
| `musl-utils` | 1.2.6-r3 | MIT AND BSD-2-Clause AND GPL-2.0-or-later | the musl c library (libc) implementation |
| `scanelf` | 1.3.9-r1 | GPL-2.0-only | Scan ELF binaries for stuff |
| `ssl_client` | 1.37.0-r31 | GPL-2.0-only | External ssl_client for busybox wget |
| `zlib` | 1.3.2-r1 | Zlib | A compression/decompression Library |

### 3.2 Node.js v22.23.5

Node.js is MIT-licensed. `/usr/local/LICENSE`
(SHA-256 `c738ae413cf561f174e34f6961f8ca458aae2369a73640dda6234c629b98bcc4`) is
in the image and reproduces the license texts of Node.js and of 43 bundled
components: `Acorn`, `c-ares`, `cjs-module-lexer`, `ittapi`, `amaro`, `swc`, `ICU`, `libuv`, `llhttp`, `corepack`, `undici`, `postject`, `OpenSSL`, `Punycode.js`, `V8`, `SipHash`, `zlib`, `simdjson`, `simdutf`, `ada`, `minimatch`, `npm`, `GYP`, `inspector_protocol`, `jinja2`, `markupsafe`, `cpplint.py`, `gypi_to_gn.py`, `gtest`, `nghttp2`, `large_pages`, `caja`, `brotli`, `zstd`, `HdrHistogram`, `node-heapdump`, `rimraf`, `uvwasi`, `ngtcp2`, `nghttp3`, `node-fs-extra`, `on-exit-leak-free`, `sonic-boom`. That file also lists further third-party
licenses inside ICU.

### 3.3 npm, corepack and yarn

These are present in the image but never invoked by its `CMD`
(`node .output/server/index.mjs`).

| Component | Version | Declared license | License files in the image |
| --- | --- | --- | --- |
| npm | 10.9.9 | Artistic-2.0 | `/usr/local/lib/node_modules/npm/LICENSE` (SHA-256 `7610d223851f421d315df5e77974f1c68a04b97e02060e5bbbcf13d95e3ca257`), plus 196 license-named text files beside its 163 bundled packages |
| corepack | 0.36.0 | MIT | `/usr/local/lib/node_modules/corepack/LICENSE.md` (SHA-256 `30a7b8ba5c4483d97d6123f5634da2362d578fb81f42ed6e1dfbb84fb1cd8fe4`) |
| yarn | 1.22.22 | BSD-2-Clause | `/opt/yarn-v1.22.22/LICENSE` (SHA-256 `ae09761b5d27e237571245437653b483bbb85de3cc64b802e8ef47d03aabec1e`) |

## 4. Obligations and compatibility flags with their tech-lead disposition

Among the components the Dockerfile adds (2.1–2.3 and the carried-along code
in 2.2), the licenses are MIT, ISC, MIT-0, Unlicense, Apache-2.0 and
BSD-3-Clause. None is a copyleft license. Copyleft-licensed binaries exist
only in the base image layer.

The flags below were dispositioned by the tech lead on 2026-12-04 in a
read-only review of this inventory at commit
`c83a002e35caf2537b8d99c398db9a1cdf3f8ea9`
([PR #71 comment 7417738748](https://github.com/csim-sg/baby-tracking-web/pull/71#issuecomment-7417738748)).
That disposition is an engineering disposition, not legal advice and not a
claim of distribution compliance. Summary:

| Flag | Subject | Disposition |
| --- | --- | --- |
| R1 | notices absent from the image | packaging path present (#37); verify notices inside the release image before publication |
| R2 | Apache-2.0 `drizzle-orm` | no MIT incompatibility identified; notice text stays required under R1 |
| R3 | BSD-3-Clause `scmp` | no incompatibility identified; notice text stays required under R1 |
| R4 | base image layer | open release gate |
| R5 | Lucide/Feather ISC | no incompatibility identified; notice text stays required under R1 |
| R6 | build-time `lightningcss` / `caniuse-lite` | closed for the inspected build; recheck if the release build inputs change |

| License | Components | What the license text says (quoted or paraphrased) | State in the inspected image | Flag |
| --- | --- | --- | --- | --- |
| MIT | 49 packages, the carried-along code in 2.2 except `scmp`, the rolldown and Vite helpers, the Tailwind-generated stylesheet | "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software." | No notice in `.output`; React banners survive only in server chunks | R1 |
| ISC | `lucide-react` (with Feather), `pg-int8`, `split2` | Permission "provided that the above copyright notice and this permission notice appear in all copies" | The lucide banner survives in two server chunks; the browser copy of lucide has none | R1, R5 |
| BSD-3-Clause | `scmp` routine inside the Stripe SDK | Binary redistributions "must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution"; the project and contributor names may not be used to endorse derived products | Not present | R1, R3 |
| Apache-2.0 | `drizzle-orm` 0.45.4 | §4(a): recipients get "a copy of this License"; §4(c): retain attribution notices; §4(d): reproduce a NOTICE file if the work includes one; §3: patent grant and termination on patent litigation; §6: no trademark rights | Not present. Upstream has no NOTICE file at tag `0.45.4`, and the LICENSE there is the unmodified Apache text with its placeholder copyright line | R1, R2 |
| MIT-0 | `nodemailer` | The MIT permission grant without the notice-preservation sentence | — | — |
| Unlicense | `isbot` | Public-domain dedication; no conditions | — | — |
| GPL-2.0-only (apk database) | `busybox`, `busybox-binsh`, `ssl_client`, `apk-tools`, `libapk`, `scanelf`, `alpine-baselayout`, `alpine-baselayout-data` | §3: object-code distribution must be accompanied by the corresponding source, a written offer, or the offer information received | No license text and no source in the image | R4 |
| GPL-2.0-or-later AND LGPL-2.1-or-later (apk database) | `libstdc++`, `libgcc`, `libatomic`; `musl-utils` (MIT AND BSD-2-Clause AND GPL-2.0-or-later) | The apk database gives the license strings only. GCC publishes a Runtime Library Exception for these libraries upstream; whether and how it applies here was not verified | None | R4 |
| Apache-2.0 | `libcrypto3`, `libssl3` (OpenSSL 3.5.9) | As for `drizzle-orm` above | None | R4 |
| MPL-2.0 AND MIT | `ca-certificates-bundle` | MPL-2.0 conditions apply to its Covered Software | None | R4 |
| MIT | `musl`, `alpine-keys`, `alpine-release` | Notice preservation | None | R4 |
| Zlib | `zlib` | "an acknowledgment in the product documentation would be appreciated but is not required"; "This notice may not be removed or altered from any source distribution" | None | R4 |
| Node.js and its 43 bundled components; npm and its 163 bundled packages; corepack; yarn | see section 3 | Varies; includes Artistic-2.0 (npm), BSD-2-Clause (yarn), Apache-2.0, Unicode-3.0 and ISC components | The license texts are inside the image at the paths in section 3 | — |

Flags:

- **R1 — notices must travel with the image. Packaging path present; image
  verification still required before publication.** At the inspected commit
  the texts in section 6 existed only in this repository file and the
  Dockerfile copied `.output` only. #37 added a build-stage copy of
  `LICENSE` / `NOTICE` / `THIRD-PARTY-LICENSES.md` into `/app/licenses` when
  those files are present, and the runtime stage copies that directory.
  `LICENSE` and `NOTICE` are now present in the repository (OD-08). This
  does not by itself prove a published image contains the notices: verify
  `/app/licenses` inside the image built from the release commit.
- **R2 — Apache-2.0 code is bundled into the server chunks. No MIT
  incompatibility identified.** `drizzle-orm` is the only Apache-2.0
  component in the application layer. Disposition: the Apache-2.0 license
  text and attribution stay required in the notices packaged with the image
  under R1. Redistribution under Apache-2.0 includes giving recipients a
  copy of the license, and upstream has no `NOTICE` file at tag `0.45.4`, so
  there is no upstream NOTICE text to reproduce. The project's selected MIT
  licence remains a separate licence for the project's own work; it is now
  recorded in `LICENSE` (Antpolis Pte Ltd, 2026) and does not relicense
  this Apache-2.0 component.
- **R3 — `scmp` is BSD-3-Clause and absent from `package-lock.json`. No
  incompatibility identified.** Disposition: its copyright notice,
  conditions, disclaimer and non-endorsement restriction are transcribed in
  6.15 and stay required in the notices packaged with the image under R1.
- **R4 — base image layer. Open release gate.** The image redistributes
  GPL-2.0-only binaries without license text or source, the base tag is not
  digest-pinned (so this inventory drifts), and the GPL/LGPL strings for the
  GCC runtime libraries need to be read together with upstream's
  runtime-library exception. Disposition: unresolved. Pinning a digest would
  make the inventory reproducible, but pinning alone does not satisfy the
  source-availability terms and is not sufficient. Before an image release
  the release must record the exact base packages and license texts, verify
  the applicable GCC runtime exception against the shipped library versions,
  and provide the corresponding GPL source or a valid accompanying written
  offer for the GPL binaries. A 2026-12-08 engineering note in
  `SELF-HOST-RELEASE.md` records a retrieval map for the package versions in
  section 3.1 (aports commits on `3.24-stable` whose APKBUILDs declare those
  versions, plus the upstream URLs those APKBUILDs name) and records the
  upstream GCC 15.2.0 runtime-library exception text next to the apk license
  string. That note does not ship the source, does not publish an offer, and
  does not verify the exception against objects installed in an image. The
  `node:22-alpine` tag digest observed the same day differs from the digest
  in section 3, so the map does not describe a fresh build. R4 stays open.
  No lawyer is a project gate for this engineering record.
- **R5 — Lucide and Feather. No incompatibility identified.** The ISC notice
  covers both Lucide and the Feather-derived icon portions and is absent from
  the browser chunks that carry the icons. Disposition: the ISC text and both
  copyright attributions stay required in the notices packaged with the image
  under R1.
- **R6 — build-time inputs whose output ships. Closed for the inspected
  build.** The stylesheet is generated by Tailwind CSS (MIT) with
  `lightningcss` (MPL-2.0) and `caniuse-lite` (CC-BY-4.0) as inputs. No
  `lightningcss` code and no `caniuse-lite` data was identified in `.output`
  (2.3); they are build inputs only, and no separate attribution requirement
  is identified for this image. Recheck if the release build inputs change.

None of these licenses grants rights in third-party names or trademarks (see
Apache-2.0 §6 above and the non-endorsement clause of `scmp`). The project's
own fork and name guidance is in `CONTRIBUTING.md`.

## 5. Open items

- R1 packaging path is present (#37 Dockerfile `/app/licenses` copy). Project
  `LICENSE` and application-layer `NOTICE` (R2/R3/R5) now exist in the
  repository. Remaining R1 work before publication: verify those files are
  present inside the image built from the release commit. R4 remains an open
  release gate. R2, R3 and R5 have no MIT incompatibility identified, and
  their notice texts stay required for image packaging under R1. R6 is closed
  for the inspected build and must be rechecked if the release build inputs
  change.
- R4 is unresolved. `SELF-HOST-RELEASE.md` now records how to retrieve the
  Alpine build inputs named for the inventoried GPL package versions, and
  the upstream GCC 15.2.0 runtime-library exception notice found in
  `COPYING.RUNTIME` and `libatomic/libatomic_i.h`. Corresponding source is
  still not in the image, no written offer is published, the exception is
  not verified on shipped libraries, the Alpine package license texts are
  not included, and the moving `node:22-alpine` tag is not the inventoried
  digest. Do not treat the retrieval map or digest pinning alone as
  satisfaction of R4.
- The project's own MIT `LICENSE` (copyright holder Antpolis Pte Ltd, year
  2026) and aggregated `NOTICE` are now present. They cover only the project's
  own work plus the recorded third-party attributions; they do not claim
  third-party components are MIT and do not claim distribution compliance.
- This inventory must be re-run for the release commit and the pinned base
  digest; the scripts used for this run are not committed.
- Build hygiene (not changed here): a documentation-only edit changed the
  shipped stylesheet (see Limitations). Restricting Tailwind's sources to
  application code would remove that coupling.
- No merge, release or publication is authorized by this inventory or by the
  disposition in section 4. Cloud gate #40 is Done on its own track and
  stays separate from self-host release readiness. #42 remains open and
  deferred on its own track. Neither is implied complete by an R4 note.

## 6. Full notice texts

Each license text below is reproduced verbatim from the source named in
its heading. Components whose license files differ only in whitespace and
in the copyright line are grouped: the full text is printed once and every
member's own copyright line is listed under it. This section covers the
application layer (sections 2.1–2.3). For the base image layer the license
texts are inside the image at the paths in section 3, except for the Alpine
packages, whose texts are neither in the image nor here (R4).

### 6.1 MIT — 41 components with the same license text

Source: license file `LICENSE` in the installed package. Text as shipped:

```text
MIT License

Copyright (c) 2024 - present, Bereket Engida

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The license body is identical (ignoring whitespace) in these other components; each one's own copyright notice line(s), with where its text was read from:

- @better-fetch/fetch@1.3.3 — “Copyright (c) Bereket Engida”  (package `LICENSE`)
- @tanstack/history@1.162.5 — “Copyright (c) 2021-present Tanner Linsley”  (package `LICENSE`)
- @tanstack/react-router@1.170.46 — “Copyright (c) 2021-present Tanner Linsley”  (package `LICENSE`)
- @tanstack/react-start@1.169.7 — “Copyright (c) 2021-present Tanner Linsley”  (package `LICENSE`)
- @tanstack/react-start-client@1.168.45 — “Copyright (c) 2021-present Tanner Linsley”  (package `LICENSE`)
- @tanstack/react-start-server@1.167.52 — “Copyright (c) 2021-present Tanner Linsley”  (package `LICENSE`)
- @tanstack/react-store@0.11.4 — “Copyright (c) 2021 Tanner Linsley”  (package `LICENSE`)
- @tanstack/router-core@1.171.39 — “Copyright (c) 2021-present Tanner Linsley”  (package `LICENSE`)
- @tanstack/start-client-core@1.170.39 — “Copyright (c) 2021-present Tanner Linsley”  (package `LICENSE`)
- @tanstack/start-server-core@1.169.45 — “Copyright (c) 2021-present Tanner Linsley”  (package `LICENSE`)
- @tanstack/start-storage-context@1.167.41 — “Copyright (c) 2021-present Tanner Linsley”  (package `LICENSE`)
- @tanstack/store@0.11.3 — “Copyright (c) 2021 Tanner Linsley”  (package `LICENSE`)
- better-call@1.4.6 — “Copyright (c) 2025 Bereket Engida”  (package `LICENSE`)
- rou3@0.9.2 — “Copyright (c) Pooya Parsa <pooya@pi0.io>”  (package `LICENSE`)
- defu@6.1.7 — “Copyright (c) Pooya Parsa <pooya@pi0.io>”  (package `LICENSE`)
- h3@2.0.8 — “Copyright (c) Pooya Parsa <pooya@pi0.io>”  (package `LICENSE`)
- jose@6.2.18 — “Copyright (c) 2018 Filip Skokan”  (package `LICENSE.md`)
- kysely@0.29.9 — “Copyright (c) 2022 Sami Koskimäki”  (package `LICENSE`)
- pg@8.23.1 — “Copyright (c) 2010 - 2021 Brian Carlson”  (package `LICENSE`)
- pg-cloudflare@1.4.1 — “Copyright (c) 2010 - 2021 Brian Carlson”  (package `LICENSE`)
- pg-connection-string@2.14.1 — “Copyright (c) 2014 Iced Development”  (package `LICENSE`)
- pg-pool@3.14.0 — “Copyright (c) 2017 Brian M. Carlson”  (package `LICENSE`)
- pg-protocol@1.16.1 — “Copyright (c) 2010 - 2021 Brian Carlson”  (package `LICENSE`)
- postgres-array@2.0.0 — “Copyright (c) Ben Drucker <bvdrucker@gmail.com> (bendrucker.me)”  (package `license`)
- postgres-bytea@1.0.1 — “Copyright (c) Ben Drucker <bvdrucker@gmail.com> (bendrucker.me)”  (package `license`)
- postgres-date@1.0.7 — “Copyright (c) Ben Drucker <bvdrucker@gmail.com> (bendrucker.me)”  (package `license`)
- postgres-interval@1.2.0 — “Copyright (c) Ben Drucker <bvdrucker@gmail.com> (bendrucker.me)”  (package `license`)
- react@19.3.1 — “Copyright (c) Meta Platforms, Inc. and affiliates.”  (package `LICENSE`)
- react-dom@19.3.1 — “Copyright (c) Meta Platforms, Inc. and affiliates.”  (package `LICENSE`)
- rou3@1.0.0 — “Copyright (c) Pooya Parsa <pooya@pi0.io>”  (package `LICENSE`)
- scheduler@0.28.0 — “Copyright (c) Meta Platforms, Inc. and affiliates.”  (package `LICENSE`)
- srvx@1.0.8 — “Copyright (c) Pooya Parsa <pooya@pi0.io>”  (package `LICENSE`)
- stripe@23.2.0 — “Copyright (C) 2011 Ask Bjørn Hansen”; “Copyright (C) 2013 Stripe, Inc. (https://stripe.com)”  (package `LICENSE`)
- use-sync-external-store@1.7.0 — “Copyright (c) Meta Platforms, Inc. and affiliates.”  (package `LICENSE`)
- xtend@4.0.2 — “Copyright (c) 2012-2014 Raynos.”  (package `LICENSE`)
- zod@4.6.7 — “Copyright (c) 2025 Colin McDonnell”  (package `LICENSE`)
- pg-types@2.2.0 — “Copyright (c) 2014 Brian M. Carlson”  (upstream `brianc/node-pg-types` `README.md` at tag `v2.2.0`)
- pgpass@1.0.5 — “Copyright (c) 2013-2016 Hannes Hörl”  (upstream `hoegaarden/pgpass` `README.md` at commit `4230ed5`)
- qss — “Copyright (c) Luke Edwards <luke.edwards05@gmail.com> (lukeed.com)”  (upstream `lukeed/qss` `license.md`)
- tailwindcss@4.3.5 — “Copyright (c) Tailwind Labs, Inc.”  (package `LICENSE`)

### 6.2 MIT — 7 components with the same license text

Source: license file `LICENSE.md` in the installed package. Text as shipped:

```text
The MIT License (MIT)
Copyright (c) 2024 - present, Bereket Engida

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the “Software”), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
```

The license body is identical (ignoring whitespace) in these other components; each one's own copyright notice line(s), with where its text was read from:

- @better-auth/kysely-adapter@1.7.28 — “Copyright (c) 2024 - present, Bereket Engida”  (package `LICENSE.md`)
- @better-auth/memory-adapter@1.7.28 — “Copyright (c) 2024 - present, Bereket Engida”  (package `LICENSE.md`)
- @better-auth/telemetry@1.7.28 — “Copyright (c) 2024 - present, Bereket Engida”  (package `LICENSE.md`)
- @noble/ciphers@2.4.0 — “Copyright (c) 2022 Paul Miller (https://paulmillr.com)”; “Copyright (c) 2016 Thomas Pornin <pornin@bolet.org>”  (package `LICENSE`)
- @noble/hashes@2.4.0 — “Copyright (c) 2022 Paul Miller (https://paulmillr.com)”  (package `LICENSE`)
- better-auth@1.7.28 — “Copyright (c) 2024 - present, Bereket Engida”  (package `LICENSE.md`)

### 6.3 MIT — 2 components with the same license text

Source: license file `LICENSE` in the installed package. Text as shipped:

```text
MIT License Copyright (c) 2025 Alexis Munsayac <alexis.munsayac@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice (including the next paragraph) shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

The license body is identical (ignoring whitespace) in these other components; each one's own copyright notice line(s), with where its text was read from:

- seroval-plugins@1.8.0 — “MIT License Copyright (c) 2025 Alexis Munsayac <alexis.munsayac@gmail.com>”  (package `LICENSE`)

### 6.4 MIT — cookie-es@3.1.1

Source: license file `LICENSE` in the installed package. Text as shipped:

```text
MIT License

Cookie-es copyright (c) Pooya Parsa <pooya@pi0.io>

Cookie parsing based on https://github.com/jshttp/cookie
Copyright (c) 2012-2014 Roman Shtylman <shtylman@gmail.com>
Copyright (c) 2015 Douglas Christopher Wilson <doug@somethingdoug.com>

Set-Cookie parsing based on https://github.com/nfriedly/set-cookie-parser
Copyright (c) 2015 Nathan Friedly <nathan@nfriedly.com> (http://nfriedly.com/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 6.5 MIT — fetchdts

Source: `fetchdts` entry in `h3/dist/THIRD-PARTY-LICENSES.md.gz` of the installed `h3@2.0.8`:

```text
## fetchdts

License: MIT
By: Daniel Roe
Repository: https://github.com/unjs/fetchdts

MIT License

Copyright (c) 2024 Daniel Roe

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 6.6 MIT — hookable

Source: `hookable` entry in `nitro/dist/THIRD-PARTY-LICENSES.md.gz` of the installed `nitro@3.0.261103-rc`:

```text
## hookable

License: MIT
Repository: https://github.com/unjs/hookable

The MIT License (MIT)

Copyright (c) Pooya Parsa <pooya@pi0.io>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 6.7 MIT — nitro@3.0.261103-rc

Source: license file `LICENSE` in the installed package. Text as shipped:

```text
MIT License

Copyright (c) Pooya Parsa <pooya@pi0.io> and Nitro contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Third-Party Licenses

This software includes bundled third-party dependencies. The licenses and
copyright notices for these dependencies are available in
`dist/THIRD-PARTY-LICENSES.md` within the distributed package.
```

### 6.8 MIT — rolldown@1.2.19

Source: license file `LICENSE` in the installed `rolldown@1.2.19`. Reproduced for the runtime helper in 2.3. Text as shipped:

```text
MIT License

Copyright (c) 2024-present VoidZero Inc. & Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

end of terms and conditions

The licenses of externally maintained libraries from which parts of the Software is derived are listed [here](https://github.com/rolldown/rolldown/blob/main/THIRD-PARTY-LICENSE).
```

The same package ships this `THIRD-PARTY-LICENSE` file. It names the projects rolldown says parts of its software are derived from; whether the shipped runtime helper contains such code was not determined. Text as shipped:

```text
The MIT License (MIT)

Copyright (c) 2017 [these people](https://github.com/rollup/rollup/graphs/contributors)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

---

MIT License

Copyright (c) 2020 Evan Wallace

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 6.9 MIT — ufo

Source: `defu, rendu, scule, ufo` entry in `nitro/dist/THIRD-PARTY-LICENSES.md.gz` of the installed `nitro@3.0.261103-rc` (`ufo` is also listed in the file's `c12, citty, …` entry):

```text
## defu, rendu, scule, ufo

License: MIT
Repositories: https://github.com/unjs/defu, https://github.com/h3js/rendu, https://github.com/unjs/scule, https://github.com/unjs/ufo

MIT License

Copyright (c) Pooya Parsa <pooya@pi0.io>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 6.10 MIT — vite@8.3.8

Source: “Vite core license” section of `LICENSE.md` in the installed `vite@8.3.8`. Reproduced for the modulepreload helper in 2.3. The file's “Licenses of bundled dependencies” section covers Vite's own build-time code and is not reproduced. Text as shipped:

```text
# Vite core license
Vite is released under the MIT license:

MIT License

Copyright (c) 2019-present, VoidZero Inc. and Vite contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 6.11 ISC — 2 components with the same license text

Source: license file `LICENSE` in the installed package. Text as shipped:

```text
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

The license body is identical (ignoring whitespace) in these other components; each one's own copyright notice line(s), with where its text was read from:

- split2@4.2.0 — “Copyright (c) 2014-2018, Matteo Collina <hello@matteocollina.com>”  (package `LICENSE`)

### 6.12 ISC — pg-int8@1.0.1

Source: license file `LICENSE` in the installed package. Text as shipped:

```text
Copyright © 2017, Charmander <~@charmander.me>

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED “AS IS” AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
```

### 6.13 MIT-0 — nodemailer@10.6.1

Source: license file `LICENSE` in the installed package. Text as shipped:

```text
Copyright (c) 2011-2023 Andris Reinman

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 6.14 Unlicense — isbot@5.2.3

Source: license file `LICENSE` in the installed package. Text as shipped:

```text
# Unlicense

This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <http://unlicense.org/>
```

### 6.15 BSD-3-Clause — scmp

Source: `LICENSE` at commit `b19932eef799f6fccfd1401d14d4ea1533b2c8e9` (default branch) of `freewil/scmp`. The Stripe SDK does not state which `scmp` release it adapted:

```text
Copyright (c) 2014, Sean Lavine
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:
    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright
      notice, this list of conditions and the following disclaimer in the
      documentation and/or other materials provided with the distribution.
    * Neither the name of the scmp project nor the
      names of its contributors may be used to endorse or promote products
      derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### 6.16 Apache-2.0 — `drizzle-orm@0.45.4`

Source: `LICENSE` at tag `0.45.4` of `drizzle-team/drizzle-orm` (commit `eab8bedbb65d5429c54e612ddbd88aa23091d398`). The npm package carries no license file. The file is the unmodified Apache License 2.0 document; the bracketed line in the appendix is upstream's placeholder. No `NOTICE` file exists at that tag:

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```
