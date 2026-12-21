import { filename, hostTarget } from '@absolutejs/compute/native';
import { expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { computeTasks } from '../../../src/build/computeTasks';
import { COMPUTE_DIRECTORY } from '../../../src/core/computeFiles';
import {
	readProductionRuntime,
	writeProductionRuntime
} from '../../../src/core/productionRuntime';
import {
	productionStaticIgnorePatterns,
	isServerOnlyBuildFile
} from '../../../src/core/serverOnlyStaticFiles';
import { shouldEmbedCompiledAsset } from '../../../src/cli/scripts/compile';

test('the relocated server can run two tasks without source or node_modules', async () => {
	const root = mkdtempSync(join(tmpdir(), 'absolute-compute-'));
	const src = join(root, 'src');
	const out = join(root, 'build');
	const moved = join(root, 'release');
	try {
		mkdirSync(src);
		symlinkSync(
			join(process.cwd(), 'node_modules'),
			join(src, 'node_modules'),
			'dir'
		);
		writeFileSync(join(src, 'helper.ts'), 'export const amount=2;');
		for (const [name, op] of [
			['sum', '+'],
			['product', '*']
		]) {
			writeFileSync(
				join(src, `${name}.ts`),
				`import {defineTask} from '@absolutejs/compute';
 import {amount} from './helper';
 import {isMainThread} from 'node:worker_threads';
 export default defineTask(import.meta.url,(input:number)=>{if(isMainThread)throw Error('inline'); return input ${op} amount;});`
			);
		}
		writeFileSync(join(src, 'product.rs'), 'unrelated source');
		mkdirSync(join(src, 'sum.native'));
		writeFileSync(join(src, 'sum.native', 'math.node'), 'fixture');
		const server = join(src, 'server.ts');
		writeFileSync(
			server,
			`import {createPool} from '@absolutejs/compute';
 import sum from './sum'; import product from './product';
 const small=createPool({maxWorkers:1,maxReplyBytes:1});
 try {
   const failure=await small.run(sum,5).then(()=>null,error=>error);
   if(!failure?.message.includes("maxReplyBytes")) throw Error("missing worker reply bound");
 } finally {await small.close();}
 const pool=createPool({maxWorkers:1});
 try {console.log(await pool.run(sum,5),await pool.run(product,5));}
 finally {await pool.close();}`
		);
		const tasks = computeTasks(out);
		await Bun.build({
			entrypoints: [server],
			outdir: out,
			plugins: [tasks.plugin],
			target: 'bun'
		});
		const files = await tasks.emit();
		expect(Object.keys(files)).toHaveLength(5);
		writeProductionRuntime({}, out, files);
		renameSync(out, moved);
		rmSync(src, { force: true, recursive: true });
		const entry = join(moved, 'server.js');
		const privateFile = isServerOnlyBuildFile(
			productionStaticIgnorePatterns(moved, entry)
		);
		for (const name of Object.keys(files)) {
			const path = `${COMPUTE_DIRECTORY}/${name}`;
			expect(privateFile(`/${path}`)).toBe(true);
			expect(shouldEmbedCompiledAsset(path)).toBe(false);
		}
		expect(readProductionRuntime(moved)?.buildDirectory).toBe(moved);
		const child = Bun.spawn([process.execPath, entry], {
			cwd: moved,
			stderr: 'inherit',
			stdout: 'pipe'
		});
		expect(await child.exited).toBe(0);
		expect((await new Response(child.stdout).text()).trim()).toBe('7 10');
		const native = Object.keys(files).find((name) =>
			name.endsWith('/sum.native/math.node')
		);
		if (!native) throw new Error('missing addon');
		const addon = join(moved, COMPUTE_DIRECTORY, native);
		const extra = join(addon, '..', 'extra.so');
		writeFileSync(extra, 'unexpected');
		expect(() => readProductionRuntime(moved)).toThrow(
			'Compute artifact mismatch'
		);
		rmSync(extra);
		writeFileSync(addon, 'changed');
		expect(() => readProductionRuntime(moved)).toThrow(
			'Compute artifact mismatch'
		);
		rmSync(addon);
		expect(() => readProductionRuntime(moved)).toThrow(
			'Compute artifact mismatch'
		);
		writeFileSync(addon, 'fixture');
		expect(readProductionRuntime(moved)?.buildDirectory).toBe(moved);
		const worker = Object.keys(files).find((name) =>
			name.endsWith('thread.js')
		);
		if (!worker) throw new Error('missing worker');
		writeFileSync(join(moved, COMPUTE_DIRECTORY, worker), 'changed');
		expect(() => readProductionRuntime(moved)).toThrow(
			'Compute artifact mismatch'
		);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}, 15000);

test('Compute refuses links and unrelated files in native inputs', async () => {
	const root = mkdtempSync(join(tmpdir(), 'absolute-native-'));
	const entry = join(root, 'score.ts');
	const folder = join(root, 'score.native');
	try {
		writeFileSync(
			entry,
			"import {defineTask} from '@absolutejs/compute'; export default defineTask(import.meta.url,()=>1);"
		);
		const build = () =>
			Bun.build({
				entrypoints: [entry],
				plugins: [computeTasks(join(root, 'build')).plugin],
				target: 'bun'
			});
		mkdirSync(folder);
		await expect(build()).rejects.toThrow();
		writeFileSync(join(folder, 'notes.txt'), 'not a library');
		await expect(build()).rejects.toThrow();
		rmSync(join(folder, 'notes.txt'));
		symlinkSync(entry, join(folder, 'library.so'));
		await expect(build()).rejects.toThrow();
		rmSync(folder, { recursive: true });
		symlinkSync(root, folder, 'dir');
		await expect(build()).rejects.toThrow();
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});

test('a stale native library cannot hide an invalid Rust source', async () => {
	const root = mkdtempSync(join(tmpdir(), 'absolute-native-'));
	const entry = join(root, 'score.ts');
	const folder = join(root, 'score.native');
	try {
		symlinkSync(
			join(process.cwd(), 'node_modules'),
			join(root, 'node_modules'),
			'dir'
		);
		writeFileSync(
			entry,
			`import {defineTask} from '@absolutejs/compute';
import {nativeLibrary} from '@absolutejs/compute/native';
export default defineTask(import.meta.url,()=>nativeLibrary(import.meta.dir,'score'));`
		);
		mkdirSync(folder);
		writeFileSync(join(folder, filename(hostTarget())), 'stale');
		symlinkSync(entry, join(root, 'score.rs'));
		const emit = async () => {
			const tasks = computeTasks(join(root, 'build'));
			await Bun.build({
				entrypoints: [entry],
				plugins: [tasks.plugin],
				target: 'bun'
			});

			return tasks.emit();
		};
		await expect(emit()).rejects.toThrow('regular Rust task source');
		rmSync(join(root, 'score.rs'));
		const project = join(root, 'score.rust');
		mkdirSync(project);
		await expect(emit()).rejects.toThrow('regular Cargo manifest');
		writeFileSync(join(project, 'Cargo.toml'), '[package]');
		await expect(emit()).rejects.toThrow('Cargo.lock');
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});
