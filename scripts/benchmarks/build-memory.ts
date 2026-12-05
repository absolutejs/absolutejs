import { execFileSync } from 'node:child_process';
/* eslint-disable no-await-in-loop, absolute/max-depth-extended -- Trials must run serially so they do not compete for CPU or memory. */
/** Serial, synthetic build benchmark. No credentials, network or customer data.
 * Run: bun scripts/benchmarks/build-memory.ts. Outputs JSON evidence under /tmp.
 */
import {
	statSync,
	cpSync,
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	symlinkSync,
	rmSync,
	readFileSync,
	readdirSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
	availableParallelism,
	freemem,
	platform,
	release,
	totalmem,
	tmpdir
} from 'node:os';
import { createHash } from 'node:crypto';
import { withBuildMeasurement } from '../../src/build/buildPerformance';

if (process.argv[2] === '--child') {
	const root = process.argv[3] ?? '';
	process.chdir(root);
	const { build } = await import('../../src/core/build');
	await withBuildMeasurement(root, true, () =>
		build({
			buildDirectory: './build',
			bundlerConcurrency: Number(process.argv[4]),
			mode: 'production',
			vueDirectory: './vue'
		})
	);
	process.exit(0);
}
const root = mkdtempSync(join(tmpdir(), 'absolute-memory-benchmark-'));
symlinkSync(resolve('node_modules'), join(root, 'node_modules'));
mkdirSync(join(root, 'vue/pages'), { recursive: true });
writeFileSync(
	join(root, 'package.json'),
	JSON.stringify({ name: 'absolute-memory-fixture', type: 'module' })
);
for (let index = 0; index < 48; index++) {
	writeFileSync(
		join(root, 'vue/pages', `Page${index}.vue`),
		`<script setup lang="ts">import { ref } from 'vue';const count=ref(${index});</script><template><main><button @click="count++">{{count}}</button>${Array.from({ length: 100 }, (_, row) => `<p class="row-${row}">Fixture ${index} row ${row}</p>`).join('')}</main></template><style scoped>${Array.from({ length: 100 }, (_, row) => `.row-${row}{padding:${row % 8}px}`).join('')}</style>`
	);
}
const machine: Record<string, string | number> = {
	availableCpus: availableParallelism(),
	freeMemoryBytes: freemem(),
	platform: platform(),
	release: release(),
	totalMemoryBytes: totalmem()
};
const workerSetting = process.env.ABSOLUTE_BENCH_WORKERS ?? '1';
const sourceHasher = createHash('sha256');
const sourceFiles = execFileSync(
	'git',
	[
		'ls-files',
		'-z',
		'--cached',
		'--others',
		'--exclude-standard',
		'src',
		'types',
		'scripts',
		'package.json',
		'bun.lock'
	],
	{ encoding: 'utf8' }
)
	.split('\0')
	.filter(Boolean)
	.sort();
for (const file of sourceFiles) {
	sourceHasher.update(file);
	sourceHasher.update('\0');
	try {
		sourceHasher.update(readFileSync(file));
	} catch {
		sourceHasher.update('<missing>');
	}
	sourceHasher.update('\0');
}
const source: Record<string, string> = {
	commit: execFileSync('git', ['rev-parse', 'HEAD'], {
		encoding: 'utf8'
	}).trim(),
	treeSha256: sourceHasher.digest('hex')
};
const results: Array<Record<string, unknown>> = [];
for (const concurrency of [1, 2, 3, 7]) {
	for (let trial = 0; trial < 3; trial++) {
		for (const cache of ['cold', 'warm']) {
			if (cache === 'cold')
				rmSync(join(root, '.absolutejs', 'compile-cache'), {
					force: true,
					recursive: true
				});
			const before = performance.now();
			const child = Bun.spawn(
				[
					process.execPath,
					import.meta.path,
					'--child',
					root,
					String(concurrency)
				],
				{
					env: {
						...process.env,
						ABSOLUTE_BUILD_TRACE: '1',
						ABSOLUTE_BUILD_WORKERS:
							workerSetting === 'auto'
								? undefined
								: workerSetting,
						TELEMETRY_OFF: '1'
					},
					stderr: Bun.file(join(root, 'last-build-error.log')),
					stdout: Bun.file(join(root, 'last-build.log'))
				}
			);
			let peakRssBytes = 0;
			let killedForBudget = false;
			const sampler = setInterval(() => {
				try {
					const status = readFileSync(
						`/proc/${child.pid}/status`,
						'utf8'
					);
					const rss =
						Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) *
						1024;
					peakRssBytes = Math.max(peakRssBytes, rss);
					if (
						rss > 2 * 1024 ** 3 ||
						performance.now() - before > 120000
					) {
						killedForBudget = true;
						child.kill();
					}
				} catch {
					/* Child finished. */
				}
			}, 50);
			const exitCode = await child.exited;
			clearInterval(sampler);
			if (exitCode !== 0)
				throw new Error(
					`Benchmark failed (${exitCode}, budget=${killedForBudget}); inspect ${root}/last-build.log`
				);
			const hash = createHash('sha256');
			const hashes: Record<string, string> = {};
			for (const name of readdirSync(join(root, 'build'), {
				recursive: true
			})
				.map(String)
				.sort()) {
				if (name.includes('.absolute-trace')) continue;
				if (!statSync(join(root, 'build', name)).isFile()) continue;
				const contents = readFileSync(join(root, 'build', name));
				hashes[name] = createHash('sha256')
					.update(contents)
					.digest('hex');
				hash.update(name);
				hash.update(contents);
			}
			const result: Record<string, unknown> = {
				artifactHash: hash.digest('hex'),
				cache,
				concurrency,
				elapsedMs: performance.now() - before,
				peakSampledRootRssBytes: peakRssBytes,
				trial
			};
			results.push(result);
			writeFileSync(
				join(root, `hashes-${concurrency}-${trial}-${cache}.json`),
				JSON.stringify(hashes, null, 2)
			);
			if (concurrency === 1 && trial === 0)
				cpSync(join(root, 'build'), join(root, `snapshot-${cache}`), {
					recursive: true
				});
			writeFileSync(
				join(root, 'results.json'),
				JSON.stringify(
					{
						bun: Bun.version,
						fixturePages: 48,
						machine,
						results,
						source,
						workers: workerSetting
					},
					null,
					2
				)
			);
			console.log(JSON.stringify(result));
		}
	}
}
console.log(`Evidence: ${root}`);
