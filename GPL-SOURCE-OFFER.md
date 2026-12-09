# GPL source offer — unpublished template

**Status: unpublished template. This file is not a written offer. It is not
in force. Antpolis has not signed it and has not published it as an offer.
It does not claim that any image complies with the GPL or with any other
licence. Do not distribute an image in reliance on this file.**

A founder may adopt the text in the last section only by filling every
blank, signing that filled text, and publishing it together with one
immutable image digest. Until that happens, R4 in
[`SELF-HOST-RELEASE.md`](SELF-HOST-RELEASE.md) stays open. Committing this
template to git is not publication of an offer.

## Blanks required before any publication

- Effective date: _______________
- Offeror legal name (proposed: Antpolis Pte Ltd — confirm before signing): _______________
- Image this text accompanies (immutable digest, not a moving tag): _______________
- Git commit that image was built from: _______________
- How any third party requests the source (a monitored channel the founder chooses): _______________
- How the source will be delivered, on a medium customarily used for software interchange: _______________
- Signature and the place the signed text is published: _______________

Do not fill the request channel with an address that has not been confirmed
as monitored. `SECURITY.md` already says `support@antpolis.com` must be
confirmed before that security policy is treated as published. This template
does not appoint that address, or any other address, as an offer channel.

## What the filled text would have to cover

GPL-2.0 section 3 allows object-code distribution when the distributor also
does one of the following: accompanies the object code with the complete
corresponding machine-readable source; accompanies it with a written offer,
valid for at least three years, to give any third party that source for a
charge no more than the cost of physically performing the distribution; or,
for noncommercial distribution only, passes on an offer the distributor
received. This template is a draft of the second alternative. It does not
choose the third, and it does not put source into an image.

For Alpine packages, corresponding source is the build input named by the
image actually shipped. Where `/lib/apk/db/installed` has a `c:` repo-commit,
that commit (upstream files named by its APKBUILD, plus the patches in that
commit) is the input to read. The upstream tarball alone is not that input.
The package list has to be taken from the image named in the blanks. The
Alpine 3.24.4 retrieval map in `SELF-HOST-RELEASE.md` does not describe the
Alpine 3.25.0 image observed on 2026-12-09.

This draft does not say that the GCC Runtime Library Exception applies to
`libgcc`, `libstdc++`, or `libatomic` in any image. That question stays
unverified, as recorded under R4.

## Offer text (not effective while any blank above is empty)

Replace each blank, then sign and publish this section with the named image.
Until then, ignore this section. It creates no obligation and grants no
permission.

> For the single container image identified by the digest written above, and
> for no other image, the offeror named above offers, for three years from
> the effective date written above, to give any third party a complete
> machine-readable copy of the corresponding source for the GNU GPL-covered
> object code in that image.
>
> The charge will not exceed the cost of physically performing that
> distribution. A request uses the channel written above. Delivery uses the
> medium written above.
>
> Corresponding source for an Alpine package in that image means the sources
> that image's apk database points at: the `c:` repo-commit when present,
> including the upstream files and patches that commit's APKBUILD names.
> The upstream tarball by itself is not the corresponding source.
>
> This text does not cover components under other licences. It does not
> state that a GCC runtime-library exception applies to any library in the
> image.
