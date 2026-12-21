#!/usr/bin/env bash
# Run from the repository root. Test committed sources without reusing dist,
# node_modules, or a checkout path. Keep the two compilers out of each other's RAM.
set -euo pipefail
umask 022
git diff --quiet HEAD -- || { echo "Commit the release tree before packing." >&2; exit 1; }
git diff --cached --quiet HEAD --
root=$(mktemp -d "${TMPDIR:-/tmp}/absolute-repro.XXXXXXXX")
trap 'rm -rf -- "$root"' EXIT
export TELEMETRY_OFF=1
for dir in first longer/second; do
    mkdir -p "$root/$dir"
    git checkout-index --all --prefix="$root/$dir/"
    (
        cd "$root/$dir"
        bun install --frozen-lockfile
        bun run build
        bun run check:package
        bun pm pack --ignore-scripts --quiet --filename "$root/${dir##*/}.tgz"
        if grep -El '\.angular-partial-tmp-|node_modules/content-tag/pkg/node' dist/{index,build}.js dist/angular/components/*/*.js; then
            echo "Temporary build path in published code" >&2
            exit 1
        fi
    )
done
cmp "$root/first.tgz" "$root/second.tgz"
echo 'Two independent packages match byte for byte.'
bash scripts/testPackedEmber.sh "$root/first.tgz"
if [[ -n ${1:-} ]]; then
    cp "$root/first.tgz" "$1"
    sha256sum "$1"
fi
