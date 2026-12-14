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
		const server = join(src, 'server.ts');
		writeFileSync(
			server,
			`import {createPool} from '@absolutejs/compute';
 import sum from './sum'; import product from './product';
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
		expect(Object.keys(files)).toHaveLength(4);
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
