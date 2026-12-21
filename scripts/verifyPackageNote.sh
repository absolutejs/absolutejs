#!/usr/bin/env bash
set -euo pipefail
out=${1:?expected the publisher output directory}
sha=$(git rev-parse HEAD)
[[ "$sha" == "${GITHUB_SHA:?}" && "${GITHUB_REPOSITORY:?}" == absolutejs/absolutejs ]]
ref="refs/notes/npm-package-$sha"
# Only a confirmed absent ref enables the ordinary CI-only publication.
if git ls-remote --exit-code --refs origin "$ref" >/dev/null; then
    git fetch --no-tags --depth=1 origin "$ref:$ref"
else
    status=$?
    if [[ $status == 2 ]]; then
        echo "No signed local package for $sha. Using the checked CI build."
        exit 0
    fi
    exit "$status"
fi
note=$(mktemp)
trap 'rm -f -- "$note"' EXIT
git notes --ref="$ref" show "$sha" >"$note"
while IFS=$'\t' read -r file name version tag; do
    if [[ "$name" == @absolutejs/absolute ]]; then
        [[ "$file" == "absolutejs-absolute-$version.tgz" ]]
        [[ "$version" == "$(jq -r .version package.json)" ]]
        bun scripts/packageReceipt.ts verify "$tag" "$out/$file" "$note"
        exit 0
    fi
done < "$out/plan.tsv"
echo "Signed package missing from the publication plan" >&2
exit 1
