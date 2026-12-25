# Governance

How AbsoluteJS is run, and what happens if one of the people running it steps
away.

## Maintainers

AbsoluteJS has two maintainers:

- Alex Kahn, who started the project and is the licensor named in
  [`LICENSE`](./LICENSE);
- [eugenegraves](https://github.com/eugenegraves).

## How decisions are made

Decisions about the project are made by both maintainers together: its
direction, what is in or out of scope, breaking changes, the licence, how
releases work, and who else becomes a maintainer.

Day to day, either maintainer reviews and merges pull requests and cuts
releases. Contributions from anyone are welcome; [`CONTRIBUTING.md`](./CONTRIBUTING.md)
covers how.

## How releases work

A release is a version bump, with its changelog entry, merged to `main`.
From there it is automatic: the publish workflow puts the version on npm
through npm's trusted publishing, which needs no personal token, and the tag
workflow tags the commit `v<version>`. Either maintainer can release, and
neither needs the other's machine or credentials to do it.

## Continuity

Releases do not depend on one person's machine or credentials:

- **Both maintainers can merge and release.** The repositories live under the
  [absolutejs](https://github.com/absolutejs) GitHub account, which Alex Kahn
  administers. Account and repository settings are managed there.
- **Publishing is tied to the repository, not a person.** npm trusts this
  repository's publish workflow directly, so whoever can merge to `main` can
  release.
- **The code stays available.** The licence converts to Apache 2.0 on
  29 May 2030 whatever happens to the project, and building and running your
  own applications on it is allowed in production today
  ([`LICENSING.md`](./LICENSING.md)).

If a maintainer steps away, the project says so here.

## Contact

Bugs and questions go to the
[issue tracker](https://github.com/absolutejs/absolutejs/issues); security
reports follow [`SECURITY.md`](./SECURITY.md).
