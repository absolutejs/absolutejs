#!/usr/bin/env bash
# Linux x64. Run from a built, self-linked checkout with Docker, Node,
# Playwright Chromium and the Bun 1.5 runtime under test on PATH.
set -euo pipefail
root=$PWD
runtime=$(bun -e 'console.log(process.execPath)')
work=$(mktemp -d)
cid=
cleanup() {
    if [[ -n $cid ]]; then docker stop -t 1 "$cid" >/dev/null || true; fi
    rm -rf -- "$work"
}
trap cleanup EXIT
export TELEMETRY_OFF=1
export ABSOLUTE_BUILD_WORKERS=${ABSOLUTE_BUILD_WORKERS:-2}
fixtures=$root/tests/fixtures
mkdir -p "$work/site"/{react,svelte,angular,vue}/pages "$work/site/public"
cd "$work/site"
ln -s "$root/node_modules" node_modules
cp "$fixtures/compile-angular/package.json" .
bun -e 'const config=await Bun.file(process.argv[1]).json();config.extends=process.argv[2];await Bun.write("tsconfig.json",JSON.stringify(config))' "$fixtures/compile-angular/tsconfig.json" "$root/tsconfig.json"
cp "$fixtures/compile-stress/public/stress.css" public/
sed 's@href="/linked"@href="/vue/42"@' "$fixtures/compile-stress/react/pages/good.tsx" >react/pages/good.tsx
cp "$fixtures/compile-vue/vue/pages/Home.vue" vue/pages/VueDemo.vue
cp "$fixtures/compile-svelte/svelte/pages/Home.svelte" svelte/pages/SvelteDemo.svelte
sed 's/class HomePage {}/class HomePage { count=0; }/; /<h1>/a\            <button id="counter" (click)="count=count+1">Count {{count}}</button>' "$fixtures/compile-angular/angular/pages/home.ts" >angular/pages/angular-demo.ts
sed -e "1c import { StreamSlot } from '@absolutejs/absolute/react/components';" \
    -e '2,5d' -e 's/REACT_STREAM_SLOT_FAST_DELAY_MS/100/g;s/REACT_STREAM_SLOT_SLOW_DELAY_MS/650/g' \
    "$fixtures/react-streaming-dev/react/pages/StreamingPage.tsx" >react/pages/StreamingPage.tsx
cat >absolute.config.ts <<'CONFIG'
import { defineConfig } from '@absolutejs/absolute';
export default defineConfig({
	reactDirectory: './react',
	vueDirectory: './vue',
	angularDirectory: './angular',
	svelteDirectory: './svelte',
	publicDirectory: './public',
	buildDirectory: './build',
	compile: {
		nativeAssets: [
			{
				env: 'MIX_NATIVE',
				import: './node_modules/@rollup/rollup-linux-x64-gnu/rollup.linux-x64-gnu.node'
			}
		]
	}
});
CONFIG
cat >server.ts <<'SERVER'
import { StreamingPage } from './react/pages/StreamingPage';
import { websocket } from 'elysia/websocket';
import { Elysia } from 'elysia';
import { networking, prepare, asset } from '@absolutejs/absolute';
import { handleReactPageRequest } from '@absolutejs/absolute/react';
import { handleSveltePageRequest } from '@absolutejs/absolute/svelte/server';
import { handleAngularPageRequest } from '@absolutejs/absolute/angular/server';
import { handleVuePageRequest } from '@absolutejs/absolute/vue/server';
import { GoodPage } from './react/pages/good';
const { absolutejs, manifest } = await prepare();
const paths = (k: string) => ({
	indexPath: asset(manifest, k + 'Index'),
	pagePath: asset(manifest, k)
});
export const server = new Elysia()
	.use(websocket())
	.use(absolutejs)
	.get('/react/:id', () =>
		handleReactPageRequest({
			index: asset(manifest, 'GoodIndex'),
			Page: GoodPage
		})
	)
	.get('/svelte/:id', () =>
		handleSveltePageRequest({
			headContent: '<title>Svelte</title>',
			...paths('SvelteDemo')
		})
	)
	.get('/vue/:id', () =>
		handleVuePageRequest({
			headTag: '<head><title>Vue</title></head>',
			props: {},
			...paths('VueDemo')
		})
	)
	.get('/angular/:id', ({ request }) =>
		handleAngularPageRequest({
			headTag: '<head><title>Angular</title></head>',
			request,
			...paths('AngularDemo')
		})
	)
	.get('/api/env', () => ({ ok: true }))
	.get('/addon', () =>
		require(process.env.MIX_NATIVE!).xxhashBase16(Buffer.from('mixed'))
	)
	.get('/wasm', async () => {
		const { instance } = await WebAssembly.instantiate(
			Buffer.from(
				'0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b',
				'hex'
			)
		);
		return instance.exports.add(19, 23);
	})
	.get('/slots/:id', () =>
		handleReactPageRequest({
			collectStreamingSlots: true,
			index: asset(manifest, 'StreamingPageIndex'),
			Page: StreamingPage
		})
	)
	.get(
		'/stream',
		() =>
			new Response(
				new ReadableStream({
					async start(c) {
						c.enqueue(new TextEncoder().encode('start'));
						await Bun.sleep(450);
						c.enqueue(new TextEncoder().encode('end'));
						c.close();
					}
				})
			)
	)
	.ws('/echo', {
		message(ws, m) {
			ws.send('echo:' + m);
		}
	})
	.use(networking);
SERVER
for mode in jit aot; do
    bun "$root/src/cli/index.ts" compile server.ts --outdir build --outfile ../site-bin --"$mode"
    suffixes=('')
    if [[ $mode == aot ]]; then suffixes+=(.aot); fi
    for suffix in "${suffixes[@]}"; do
        mounts=()
        cmd=(/site)
        if [[ -n $suffix ]]; then
            mounts=(-v "$runtime:/bun:ro")
            cmd=(/bun --aot-program-file /site)
        fi
        cid=$(docker run -d --rm --memory 1g --user "$(id -u):$(id -g)" \
            -e HOME=/tmp -e PORT=3199 -e TELEMETRY_OFF=1 -v "$work/site-bin$suffix:/site:ro" \
            "${mounts[@]}" -w /tmp -p 127.0.0.1::3199 "${AOT_TEST_IMAGE:-node:22-bookworm}" "${cmd[@]}")
        port=$(docker port "$cid" 3199/tcp | cut -d: -f2)
        if ! curl -fsS --max-time 5 --retry 5 --retry-all-errors --retry-delay 1 "http://127.0.0.1:$port/api/env" >/dev/null ||
            ! timeout 70 node "$root/scripts/checkMixedAot.mjs" "$port"; then
            docker logs "$cid"
            exit 1
        fi
        docker stop -t 1 "$cid" >/dev/null
        cid=
        echo "$mode$suffix mixed checks passed"
    done
done
