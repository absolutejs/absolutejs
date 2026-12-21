# Verifying an AbsoluteJS release

Run `bun run test:reproducible` from a clean, committed checkout. It packs two independent trees sequentially, compares the full tarballs and installs one in an isolated Ember app. Each tree gets its own dependencies, build directories and Angular compiler workspace. The Ember test renders both template formats without installing content-tag directly.

## Maintainer signing

Use Linux x86-64 and the publisher's Bun 1.4.2. Use Bun 1.4.4 for the regular formatting and release checks. Keep an Ed25519 private key outside the repository with owner-only access. Register its public PEM as the GitHub Actions repository variable `ABSOLUTE_PACKAGE_PUBLIC_KEY` using an independently trusted channel. Never take the trusted key from a note. Coordinate rotations with pending releases.

After the normal local checks and build, run the following from the framework root.

```bash
bash scripts/signPackage.sh /path/to/private.pem
sha=$(git rev-parse HEAD)
git fetch origin main
git merge-base --is-ancestor origin/main HEAD &&
    git push --atomic origin HEAD:main "refs/notes/npm-package-$sha"
```

Sign the final commit. A rebase or merge needs a fresh build and signature. Keep the private checks log, command proof, public key and signed archive in `.git/local-receipts/<commit>/`. The command proof records the clean package checks. The separate release signature authenticates the actual tarball and binds it to the commit, tree, package version, registry, distribution tag, environment, Bun revision, operating system, architecture and hashes of both diagnostics.

The publisher still builds from source and runs package checks. With a signed note, GitHub verifies the freshly packed bytes and release context before uploading the archive to the npm job. A mismatch, missing trusted key, unreadable note or failed remote lookup stops publication. Only a confirmed absent note permits the normal CI-only fallback. Never push main before the note for a signed release.

After publication, compare the registry tarball with the retained signed archive. The standalone verification command also works with a fresh npm download.

```bash
dir=".git/local-receipts/$(git rev-parse HEAD)"
ABSOLUTE_PACKAGE_PUBLIC_KEY="$(cat /trusted/path/public.pem)" \
    bun scripts/packageReceipt.ts verify beta /path/to/download.tgz "$dir/receipt.json"
```
