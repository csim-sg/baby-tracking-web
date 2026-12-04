# Third-party license inventory (draft)

This inventory is derived from the committed `package-lock.json` metadata at
the start of issue #41 work. Its dependency graph contains 188 packages
reachable from declared runtime dependencies and 241 package entries in total.
It is a review aid, not a complete notice bundle or a conclusion that every
dependency is compatible with the selected MIT license. The production image
is assembled from Nitro's `.output`; the exact distributed-component set and
corresponding license texts still need to be checked against the packaged
image before release.

The lockfile reports these license identifiers among dependency packages:

- MIT
- ISC
- MIT-0
- 0BSD
- Unlicense
- Python-2.0
- Apache-2.0
- BSD-3-Clause
- CC-BY-4.0
- MPL-2.0

Notable non-MIT entries include `drizzle-orm` (Apache-2.0),
`lightningcss` and its platform packages (MPL-2.0), `caniuse-lite`
(CC-BY-4.0), `diff`/`source-map`/`source-map-js` (BSD-3-Clause), and
`argparse` (Python-2.0). Package-lock metadata alone does not establish which
of these are present in the final image or satisfy their notice and attribution
conditions.

Before publication, record the exact image/build, scan the distributed output,
include the applicable third-party license texts and attribution notices, and
have the resulting inventory reviewed. Do not treat this draft as the completed
rights/compatibility check required by issue #41.
