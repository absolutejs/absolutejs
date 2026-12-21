#!/usr/bin/env bash
# Creates a signed package note locally. The caller pushes the note and commit
# together only after the rest of the release gates have passed.
set -euo pipefail
umask 077
key=${1:?pass the path to the external Ed25519 private key}
sha=$(git rev-parse HEAD)
ref="refs/notes/npm-package-$sha"
dir=".git/local-receipts/$sha"
[[ "$(bun --version)" == 1.4.2 && "$(uname -s -m)" == "Linux x86_64" ]] ||
    { echo 'Use the publishing toolchain (Linux x86_64, Bun 1.4.2).' >&2; exit 1; }
[[ -z "$(git status --porcelain)" ]] || { echo 'Commit changes before signing.' >&2; exit 1; }
if git show-ref --verify --quiet "$ref"; then
    echo "Already signed $sha" >&2
    exit 1
fi
mkdir -p "$dir"
version=$(jq -r .version package.json)
tag=latest
case "$version" in *-*) tag=$(printf '%s' "${version#*-}" | sed 's/[.0-9]*$//') ;; esac
archive="$dir/absolutejs-absolute-$version.tgz"
bun --no-env-file src/cli/index.ts proof run --proof "$dir/check.json" --signing-key "$key" -- \
    bash scripts/testReproduciblePackage.sh "$archive" >"$dir/checks.log" 2>&1 ||
    { echo "Reproducibility checks failed. See $dir/checks.log" >&2; exit 1; }
[[ "$(git rev-parse HEAD)" == "$sha" ]]
bun --no-env-file scripts/packageReceipt.ts sign "${tag:-next}" "$archive" "$dir/receipt.json" "$key"
git notes --ref="$ref" add -F "$dir/receipt.json" "$sha"
echo "Signed $archive and $ref"
