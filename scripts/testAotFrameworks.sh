#!/usr/bin/env bash
# Run from a built, self-linked checkout on Linux x64 with Bun 1.5.
# Each offline container sees one artifact and, for shared mode, the exact
# compiler runtime. No checkout, installed application packages or host ports.
set -euo pipefail
root=$PWD
runtime=$(bun -e 'console.log(process.execPath)')
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export TELEMETRY_OFF=1
export ABSOLUTE_BUILD_WORKERS=${ABSOLUTE_BUILD_WORKERS:-2}
image=${AOT_TEST_IMAGE:-node:22-bookworm}
if (( $# == 0 )); then set -- react vue svelte angular; fi
for framework in "$@"; do
    case $framework in
        react|vue|svelte|angular) ;;
        *) echo "Unknown framework $framework" >&2; exit 2 ;;
    esac
    fixture=$framework
    marker=${framework^^}_COMPILE_HOME
    if [[ $framework == react ]]; then fixture=stress; marker=GOOD_PAGE; fi
    project=$work/$framework
    mkdir -p "$project"
    cp -r "tests/fixtures/compile-$fixture/." "$project/"
    rm -rf -- "$project/node_modules" "$project/.absolutejs" "$project/build"
    ln -s "$root/node_modules" "$project/node_modules"
    # Force SSR on the first request. The original root route can be prerendered.
    sed -i "s@\.get('/',@.get('/dynamic/:id',@" "$project/server.ts"
    if [[ $framework == angular ]]; then
        bun -e 'const f=Bun.file(process.argv[1]);const config=await f.json();config.extends=process.cwd()+"/tsconfig.json";await Bun.write(f.name,JSON.stringify(config))' "$project/tsconfig.json"
    fi
    (cd "$project" && bun "$root/src/cli/index.ts" compile server.ts --aot --outdir build --outfile ../site)
    for suffix in '' .aot; do
        mounts=()
        if [[ $suffix == .aot ]]; then mounts=(-v "$runtime:/bun:ro"); fi
        docker run --rm --network none --memory 768m --user "$(id -u):$(id -g)" \
            -e HOME=/tmp -e PORT=3199 -e TELEMETRY_OFF=1 -e MARKER="$marker" \
            -v "$work/site$suffix:/site:ro" "${mounts[@]}" -w /tmp "$image" bash -ec '
            if [[ -f /bun ]]; then /bun --aot-program-file /site & else /site & fi
            pid=$!
            trap "kill $pid 2>/dev/null || true" EXIT
            base=http://127.0.0.1:3199
            for i in {1..100}; do
                if curl -s --max-time 2 "$base/dynamic/42" >home; then break; fi
                kill -0 "$pid"
                sleep 0.1
            done
            grep -q "$MARKER" home
            curl -fsS "$base/api/env" | grep -q "\"ok\":true"
            grep -oE "/_absolute/assets/[^\" ]+\.js" home >scripts
            while read -r asset; do
                curl -fsS "$base$asset" >script
                test -s script
            done <scripts'
        echo "$framework site$suffix passed"
    done
done
