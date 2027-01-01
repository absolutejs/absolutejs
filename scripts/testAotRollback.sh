#!/usr/bin/env bash
# Linux. Run from a built checkout with the tested Bun on PATH.
set -euo pipefail
export TELEMETRY_OFF=1 ABSOLUTE_BUILD_WORKERS=2
cli=${AOT_TEST_CLI:-$PWD/dist/cli/index.js}
runtime=$(bun -e 'console.log(process.execPath)')
work=$(mktemp -d)
pid=
cleanup() {
    if [[ -n $pid ]]; then stop; fi
    rm -rf -- "$work"
}
stop() {
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
    pid=
}
trap cleanup EXIT
mkdir "$work/app"
ln -s "$PWD/node_modules" "$work/app/node_modules"
cd "$work/app"
echo '{"type":"module"}' >package.json
echo 'export default {buildDirectory:"./build"}' >absolute.config.ts
for release in one two; do
    mkdir "../$release"
    cat >server.ts <<APP
import { Elysia } from 'elysia';
import { networking, prepare } from '@absolutejs/absolute';
const { absolutejs } = await prepare();
export const server = new Elysia().use(absolutejs)
    .get('/version/:id', () => '$release')
    .use(networking);
APP
    bun "$cli" compile server.ts --outdir build --outfile "../$release/site" --aot
    sha256sum "../$release/site.aot.json" | cut -d' ' -f1 >"../$release.pin"
    rm "../$release/site"
done
cd ..
rm -rf app
port=$(bun -e 'const s=Bun.serve({port:0,fetch:()=>new Response()});console.log(s.port);s.stop()')
url="http://127.0.0.1:$port/version/live"
start() {
    PORT="$port" bun "$cli" run-aot --manifest current/site.aot.json \
        --runtime "$runtime" --sha256 "$(cat "$1.pin")" >server.log 2>&1 &
    pid=$!
    for _ in {1..100}; do
        if ! kill -0 "$pid" 2>/dev/null; then cat server.log; return 1; fi
        if [[ $(curl --max-time 1 -fs "$url" || true) == "$1" ]]; then return 0; fi
        sleep .1
    done
    cat server.log
    return 1
}
reject() {
    local status=0
    timeout 8 bun "$cli" run-aot --runtime "$1" --manifest "$2/site.aot.json" --sha256 "$3" >failure.log 2>&1 || status=$?
    if [[ $status != 1 ]] || ! grep -Fq "$4" failure.log; then cat failure.log; return 1; fi
    [[ $(curl -fsS "$url") == one ]]
}
ln -s one current
start one
reject "$work/missing" two "$(cat two.pin)" ENOENT
reject /bin/false two "$(cat two.pin)" 'runtime SHA-256 mismatch'
reject "$runtime" two "$(cat one.pin)" 'manifest SHA-256 mismatch'
cp -r two damaged
printf x >>damaged/site.aot
reject "$runtime" damaged "$(cat two.pin)" 'program SHA-256 mismatch'
echo 'Failed candidates rejected while release one continued serving'
for release in two one; do
    ln -s "$release" next
    mv -Tf next current
    stop
    start "$release"
    echo "Verified release $release"
done
