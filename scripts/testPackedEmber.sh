#!/usr/bin/env bash
set -euo pipefail
dir=$(mktemp -d "${TMPDIR:-/tmp}/absolute-ember.XXXXXXXX")
trap 'rm -rf -- "$dir"' EXIT
cp "$1" "$dir/absolute.tgz"
cd "$dir"
mkdir -p ember/pages
# Install the public framework and the app's Ember runtime. The framework
# itself must supply content-tag and its WASM without a host devDependency.
cat > package.json <<'JSON'
{
    "private": true,
    "dependencies": {
        "@absolutejs/absolute": "file:./absolute.tgz",
        "@glimmer/component": "2.1.1",
        "@glimmer/tracking": "1.1.2",
        "@simple-dom/document": "1.4.0",
        "@simple-dom/serializer": "1.4.0",
        "@simple-dom/void-map": "1.4.0",
        "elysia": "2.0.0-rc.13",
        "ember-source": "6.12.0"
    }
}
JSON
bun install --ignore-scripts --omit=optional --omit=peer
for ext in gts gjs; do
    echo "import Component from '@glimmer/component';
export default class Page extends Component {
    <template><p>fixture-$ext {{@name}}</p></template>
}" >"ember/pages/Page$ext.$ext"
done
cat > test.ts <<'TS'
import assert from 'node:assert/strict'
import {build} from '@absolutejs/absolute/build'
const {manifest} = await build({emberDirectory:'ember'})
for (const ext of ['gts','gjs']) {
    const path = manifest['Page'+ext]
    assert.ok(path)
    const {renderToHTML} = await import(path)
    assert.equal(renderToHTML({name:'Test'}), '<div><p>fixture-'+ext+' Test</p></div>')
}
TS
TELEMETRY_OFF=1 bun --no-install test.ts
echo "Both packed Ember templates rendered."
