import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	installHotResources,
	runAsRequest
} from '../../../../src/dev/hotResources';
import { installHotModulePlugin } from '../../../../src/dev/hot/plugin';
import { applyServerChange } from '../../../../src/dev/hot/reload';
import { rollback } from '../../../../src/dev/hot/runtime';

/* Backend HMR end to end, below the dev server: a small app loaded through
 * the hot runtime, edited, and checked for what changed and what did not
 * (docs/BACKEND_HMR.md). One plugin install serves every test. */

const root = realpathSync(mkdtempSync(join(tmpdir(), 'absolute-backend-hmr-')));
const entry = join(root, 'entry.ts');
const path = (name: string) => join(root, name);
const write = (name: string, source: string) =>
	writeFileSync(path(name), source);
const edit = async (name: string, from: string, to: string) => {
	const source = await Bun.file(path(name)).text();
	if (!source.includes(from)) throw new Error(`${from} not in ${name}`);
	write(name, source.replace(from, to));

	return applyServerChange(path(name), entry);
};

type Counters = Record<string, number>;
declare global {
	var __hotTest: Counters;
}
globalThis.__hotTest = {};
const counter = (name: string) => globalThis.__hotTest[name] ?? 0;
const ENTRY_TAG_BASE = 10_000;
let entryTag = ENTRY_TAG_BASE;
let app: Record<string, unknown> = {};
const loadEntry = async () => {
	entryTag += 1;
	app = Object.fromEntries(
		Object.entries(await import(`${entry}?absolute-hot=${entryTag}`))
	);
};
const call = (name: string, ...args: unknown[]) => {
	const fn = app[name];
	if (typeof fn !== 'function') throw new Error(`${name} is not exported`);

	return fn(...args);
};

beforeAll(async () => {
	write(
		'db.ts',
		'globalThis.__hotTest.pools = (globalThis.__hotTest.pools ?? 0) + 1;\nexport const pool = { id: globalThis.__hotTest.pools };\n'
	);
	write(
		'handler.ts',
		"import { pool } from './db';\nexport const getValue = () => `v1:${pool.id}`;\nexport class Thing { kind = 'thing'; }\n"
	);
	write(
		'plugin.ts',
		"import { getValue } from './handler';\nexport const makeRoutes = () => ({ value: () => getValue(), version: 'p1' });\n"
	);
	/* Two levels of factory: the entry calls makeOuter(), which calls
	 * makeInner() from another module while the entry evaluates (an app
	 * mounting a sub-app built by a factory in a third module). */
	write('inner.ts', "export const makeInner = () => ({ version: 'i1' });\n");
	write('helper.ts', "export const helper = () => 'h1';\n");
	write(
		'outer.ts',
		"import { makeInner } from './inner';\nimport { helper } from './helper';\nexport const makeOuter = () => ({ inner: makeInner(), handle: () => helper() });\n"
	);
	write(
		'cycleA.ts',
		"import { b } from './cycleB';\nexport function a() { return 'a'; }\nexport const fromB = b();\n"
	);
	write(
		'cycleB.ts',
		"import { a } from './cycleA';\nexport const viaA = a();\nexport function b() { return 'b'; }\n"
	);
	write(
		'entry.ts',
		[
			"import { pool } from './db';",
			"import { makeRoutes } from './plugin';",
			"import { Thing } from './handler';",
			"import { fromB, viaA } from './cycleA';",
			"import { viaA as viaAFromB } from './cycleB';",
			"import { makeOuter } from './outer';",
			'export const routes = makeRoutes();',
			'export const nested = makeOuter();',
			'export const nestedVersion = () => nested.inner.version;',
			'export const nestedHandle = () => nested.handle();',
			'globalThis.__hotTest.entryRuns = (globalThis.__hotTest.entryRuns ?? 0) + 1;',
			'setInterval(() => { globalThis.__hotTest.ticks = (globalThis.__hotTest.ticks ?? 0) + 1; }, 10);',
			'let hits = 0;',
			'export const hit = () => ++hits;',
			'export const poolId = () => pool.id;',
			'export const value = () => routes.value();',
			'export const version = () => routes.version;',
			'export const thing = new Thing();',
			'export const isThing = (value: unknown) => value instanceof Thing;',
			'export const cycle = () => `${fromB}${viaAFromB}`;',
			'export const config = await Promise.resolve({ loadedAt: globalThis.__hotTest.entryRuns });',
			'export const startRequestTimer = () => runRequestWork();',
			'const runRequestWork = () => setTimeout(() => { globalThis.__hotTest.requestTimer = 1; }, 150);',
			''
		].join('\n')
	);
	installHotResources();
	const installed = await installHotModulePlugin({
		configPath: path('absolute.config.ts'),
		entryPath: entry,
		excludedDirs: [],
		root
	});
	if (!installed) throw new Error('backend HMR needs typescript');
	globalThis.__absoluteReloadEntry = async () => {
		try {
			await loadEntry();

			return true;
		} catch {
			await rollback(entry);

			return false;
		}
	};
	await loadEntry();
});

afterAll(() => rmSync(root, { force: true, recursive: true }));

describe('backend HMR', () => {
	test('boots with every module evaluated once, cycles intact', () => {
		expect(call('value')).toBe('v1:1');
		expect(call('cycle')).toBe('ba');
		expect(counter('pools')).toBe(1);
		expect(counter('entryRuns')).toBe(1);
	});

	test('a function edit re-runs only its module', async () => {
		const outcome = await edit('handler.ts', '`v1:', '`v2:');
		expect(outcome.status).toBe('applied');
		expect(outcome.status === 'applied' && outcome.modules).toHaveLength(1);
		expect(call('value')).toBe('v2:1');
		expect(counter('entryRuns')).toBe(1);
		expect(counter('pools')).toBe(1);
	});

	test('a class kept unchanged keeps instanceof working', () => {
		expect(call('isThing', app.thing)).toBe(true);
	});

	test('a factory edit re-runs only the importer statements that called it', async () => {
		const outcome = await edit('plugin.ts', "'p1'", "'p2'");
		expect(outcome.status).toBe('applied');
		expect(outcome.status === 'applied' && outcome.entry).toBe(true);
		expect(call('version')).toBe('p2');
		expect(call('value')).toBe('v2:1');
		expect(counter('entryRuns')).toBe(1);
		expect(counter('pools')).toBe(1);
		expect(app.config).toEqual({ loadedAt: 1 });
	});

	test('a factory edit reaches the entry through a factory that calls it', async () => {
		expect(call('nestedVersion')).toBe('i1');
		/* Importers are found among loaded modules under the working
		 * directory, as in a project; this one lives in a temporary dir. */
		const cwd = process.cwd();
		process.chdir(root);
		const outcome = await edit('inner.ts', "'i1'", "'i2'").finally(() =>
			process.chdir(cwd)
		);
		expect(outcome.status).toBe('applied');
		expect(call('nestedVersion')).toBe('i2');
		expect(counter('entryRuns')).toBe(1);
		expect(counter('pools')).toBe(1);
	});

	test('a helper a factory only uses in a callback it creates rebuilds nothing', async () => {
		const cwd = process.cwd();
		process.chdir(root);
		const outcome = await edit('helper.ts', "'h1'", "'h2'").finally(() =>
			process.chdir(cwd)
		);
		expect(outcome.status).toBe('applied');
		expect(outcome.status === 'applied' && outcome.entry).toBe(false);
		expect(outcome.status === 'applied' && outcome.modules).toHaveLength(1);
		expect(call('nestedHandle')).toBe('h2');
	});

	test('module `let` state survives its module re-running', async () => {
		expect(call('hit')).toBe(1);
		expect(call('hit')).toBe(2);
		write(
			'entry.ts',
			(await Bun.file(entry).text()).replace(
				'export const poolId = () => pool.id;',
				'export const poolId = () => pool.id + 0;'
			)
		);
		expect(await globalThis.__absoluteReloadEntry?.('test')).toBe(true);
		expect(call('hit')).toBe(3);
	});

	test('re-running a timer statement stops the replaced timer', async () => {
		const before = counter('ticks');
		await Bun.sleep(100);
		const fast = counter('ticks') - before;
		write(
			'entry.ts',
			(await Bun.file(entry).text()).replace('}, 10);', '}, 50);')
		);
		expect(await globalThis.__absoluteReloadEntry?.('test')).toBe(true);
		await Bun.sleep(20);
		const start = counter('ticks');
		await Bun.sleep(200);
		const slow = counter('ticks') - start;
		expect(fast).toBeGreaterThan(5);
		expect(slow).toBeLessThanOrEqual(5);
		expect(counter('entryRuns')).toBe(1);
	});

	test('work started by a request is not stopped by an edit', async () => {
		runAsRequest(() => call('startRequestTimer'));
		write(
			'entry.ts',
			(await Bun.file(entry).text()).replace(
				'globalThis.__hotTest.requestTimer = 1;',
				'globalThis.__hotTest.requestTimer = 1; /* edited */'
			)
		);
		expect(await globalThis.__absoluteReloadEntry?.('test')).toBe(true);
		await Bun.sleep(250);
		expect(counter('requestTimer')).toBe(1);
	});

	test('a broken edit keeps the previous version; the fix applies', async () => {
		const broken = await edit(
			'handler.ts',
			'export const getValue =',
			'export const getValue = =>'
		);
		expect(broken.status).toBe('failed');
		expect(call('value')).toBe('v2:1');
		const fixed = await edit(
			'handler.ts',
			'export const getValue = =>',
			'export const getValue ='
		);
		expect(fixed.status).toBe('applied');
		expect(call('value')).toBe('v2:1');
	});

	test('a version that throws is rolled back, timers included', async () => {
		const outcome = await edit(
			'handler.ts',
			"export class Thing { kind = 'thing'; }",
			"export class Thing { kind = 'thing'; }\nsetTimeout(() => { globalThis.__hotTest.leaked = 1; }, 100);\nthrow new Error('boom');"
		);
		expect(outcome.status).toBe('failed');
		await Bun.sleep(200);
		expect(counter('leaked')).toBe(0);
		expect(call('value')).toBe('v2:1');
		await edit(
			'handler.ts',
			"\nsetTimeout(() => { globalThis.__hotTest.leaked = 1; }, 100);\nthrow new Error('boom');",
			''
		);
	});

	test('the server entry is left to its own watcher', async () => {
		const outcome = await applyServerChange(entry, entry);
		expect(outcome.status).toBe('entry');
	});

	test('the same source twice is applied once', async () => {
		const outcome = await applyServerChange(path('handler.ts'), entry);
		expect(outcome.status).toBe('unchanged');
	});

	test('queued deletion events keep serving and a recreated module still updates', async () => {
		const name = 'handler.ts';
		const original = await Bun.file(path(name)).text();
		const before = call('value');
		try {
			rmSync(path(name));
			const outcomes = await Promise.all([
				applyServerChange(path(name), entry),
				applyServerChange(path(name), entry)
			]);
			// A file that is gone has nothing to apply: not a failed update.
			expect(outcomes.map((outcome) => outcome.status)).toEqual([
				'unchanged',
				'unchanged'
			]);
			expect(call('value')).toBe(before);
			expect(counter('pools')).toBe(1);
			write(name, original.replace('`v2:', '`recovered:'));
			const recovered = await applyServerChange(path(name), entry);
			expect(recovered.status).toBe('applied');
			expect(call('value')).toBe('recovered:1');
		} finally {
			write(name, original);
			await applyServerChange(path(name), entry);
		}
		expect(call('value')).toBe(before);
	});

	test('a barrel re-exporting with inline `type` specifiers loads', async () => {
		write(
			'types.ts',
			'export type Label = string;\nexport const label = 1;\n'
		);
		write(
			'barrel.ts',
			"export { label, type Label } from './types';\nexport type { Label as Name } from './types';\n"
		);
		const barrel = await import(path('barrel.ts'));
		expect(barrel.label).toBe(1);
	});

	test('a second copy of the runtime, as in another bundle, applies edits', async () => {
		// The published package bundles the bootstrap and the rebuild trigger
		// separately, each with its own copy of these modules.
		const hotDir = join(import.meta.dir, '../../../../src/dev/hot');
		const copyOf = async (name: string, exported: string) => {
			const loaded: unknown = await import(`${hotDir}/${name}?bundle=2`);
			const value: unknown =
				typeof loaded === 'object' && loaded !== null
					? Reflect.get(loaded, exported)
					: undefined;
			if (typeof value !== 'function')
				throw new Error(`${name} has no ${exported}`);

			return (...args: unknown[]) => {
				const result: unknown = Reflect.apply(value, undefined, args);

				return result;
			};
		};
		const isHotManagedCopy = await copyOf('plugin.ts', 'isHotManaged');
		const applyCopy = await copyOf('reload.ts', 'applyServerChange');
		expect(isHotManagedCopy(path('handler.ts'))).toBe(true);
		const source = await Bun.file(path('handler.ts')).text();
		write('handler.ts', source.replace('`v2:', '`v3:'));
		expect(await applyCopy(path('handler.ts'), entry)).toMatchObject({
			status: 'applied'
		});
		expect(call('value')).toBe('v3:1');
		write('handler.ts', source);
		await applyServerChange(path('handler.ts'), entry);
	});

	test('a new export is importable by a later edit', async () => {
		await edit(
			'handler.ts',
			'export class Thing',
			"export const extra = () => 'extra';\nexport class Thing"
		);
		const outcome = await edit(
			'plugin.ts',
			"import { getValue } from './handler';",
			"import { extra, getValue } from './handler';\nexport const extraValue = () => extra();"
		);
		expect(outcome.status).toBe('applied');
		const plugin = await import(`${path('plugin.ts')}?absolute-hot=999`);
		expect(plugin.extraValue()).toBe('extra');
	});

	test('an unchanged statement re-runs when a name it uses gets a new binding', async () => {
		write('greeting.ts', "export const greetingText = () => 'hello';\n");
		write('greeter.ts', 'export const greet = () => greetingText();\n');
		const greeter = await import(path('greeter.ts'));
		// Used before it is imported: a global lookup that fails.
		expect(() => greeter.greet()).toThrow('greetingText');

		// Adding the import leaves `greet`'s text as it was. Keeping the old
		// closure would keep looking `greetingText` up as a global.
		const imported = await edit(
			'greeter.ts',
			'export const greet',
			"import { greetingText } from './greeting';\nexport const greet"
		);
		expect(imported.status).toBe('applied');
		expect(greeter.greet()).toBe('hello');

		// An import swapped for a local declaration of the same name.
		const local = await edit(
			'greeter.ts',
			"import { greetingText } from './greeting';",
			"const greetingText = () => 'local';"
		);
		expect(local.status).toBe('applied');
		expect(greeter.greet()).toBe('local');
	});
});

/* scopedState written inline in a statement that re-runs (the
 * create-absolutejs scaffold's `.use([absolutejs, api, scopedState({…})])`).
 * The fake package keeps its sessions in a closure, as
 * @absolutejs/scoped-state 0.3 does, so only the same instance keeps state. */
describe('inline stateful factory calls', () => {
	const STATEFUL_TAG_BASE = 20_000;
	let statefulTag = STATEFUL_TAG_BASE;
	const loadStateful = async () => {
		statefulTag += 1;
		const loaded: Record<string, unknown> = await import(
			`${path('stateful.ts')}?absolute-hot=${statefulTag}`
		);

		return loaded;
	};
	const pluginsOf = (loaded: Record<string, unknown>) => {
		const built = loaded.app;
		const plugins: unknown =
			typeof built === 'object' && built !== null
				? Reflect.get(built, 'plugins')
				: undefined;
		if (!Array.isArray(plugins)) throw new Error('app has no plugins');

		return [...plugins];
	};
	const editStateful = async (from: string, to: string) => {
		const source = await Bun.file(path('stateful.ts')).text();
		if (!source.includes(from))
			throw new Error(`${from} not in stateful.ts`);
		write('stateful.ts', source.replace(from, to));

		return loadStateful();
	};
	const captured = (method: 'log' | 'warn') => {
		const lines: string[] = [];
		const original = console[method];
		console[method] = (...args: unknown[]) => {
			lines.push(args.map(String).join(' '));
		};

		return {
			lines,
			restore: () => {
				console[method] = original;
			}
		};
	};

	beforeAll(() => {
		const pkg = path('node_modules/@absolutejs/scoped-state');
		mkdirSync(pkg, { recursive: true });
		writeFileSync(
			join(pkg, 'package.json'),
			'{"name":"@absolutejs/scoped-state","type":"module","main":"index.js"}\n'
		);
		writeFileSync(
			join(pkg, 'index.js'),
			'let made = 0;\nexport const scopedState = (setup) => { made += 1; return { id: made, sessions: new Map(), setup }; };\n'
		);
		write(
			'stateful.ts',
			[
				"import { scopedState } from '@absolutejs/scoped-state';",
				"import * as scoped from '@absolutejs/scoped-state';",
				'',
				'const initial = { count: { value: 0 } };',
				"export const label = 'L1';",
				'export const app = {',
				"\tplugins: [scopedState({ count: { value: 0 } }), scoped.scopedState({ other: { value: 'x' } }), scopedState({ count: { value: 0 } })],",
				"\tversion: 'one'",
				'};',
				"export const dynamic = { plugin: scopedState(initial), version: 'one' };",
				''
			].join('\n')
		);
	});

	test('a re-run statement keeps every inline instance, two identical calls apart', async () => {
		const [first, second, third] = pluginsOf(await loadStateful());
		expect(first).not.toBe(third);
		const next = pluginsOf(
			await editStateful("version: 'one'\n", "version: 'two'\n")
		);
		expect(next[0]).toBe(first);
		expect(next[1]).toBe(second);
		expect(next[2]).toBe(third);
	});

	test('a version that keeps the statement keeps its instances for later', async () => {
		const before = pluginsOf(await loadStateful());
		await editStateful("'L1'", "'L2'");
		const next = pluginsOf(
			await editStateful("version: 'two'\n", "version: 'three'\n")
		);
		next.forEach((plugin, index) => expect(plugin).toBe(before[index]));
	});

	test('a call whose arguments change starts empty; the others keep theirs', async () => {
		const [first, second, third] = pluginsOf(await loadStateful());
		const logs = captured('log');
		const next = pluginsOf(
			await editStateful(
				"{ other: { value: 'x' } }",
				"{ other: { value: 'y' } }"
			)
		);
		logs.restore();
		expect(next[0]).toBe(first);
		expect(next[1]).not.toBe(second);
		expect(next[2]).toBe(third);
		expect(logs.lines.join('\n')).toContain('scopedState(…) on line 7 of');
	});

	test('a removed call is dropped, so adding it back starts empty', async () => {
		const [, second] = pluginsOf(await loadStateful());
		const removed = "scoped.scopedState({ other: { value: 'y' } }), ";
		await editStateful(removed, '');
		const back = pluginsOf(
			await editStateful('plugins: [', `plugins: [${removed}`)
		);
		expect(back[1]).not.toBe(second);
	});

	test('a call with non-literal arguments warns how to keep its state', async () => {
		const before = (await loadStateful()).dynamic;
		const warnings = captured('warn');
		const after = (
			await editStateful("version: 'one' }", "version: 'two' }")
		).dynamic;
		warnings.restore();
		expect(Reflect.get(Object(after), 'plugin')).not.toBe(
			Reflect.get(Object(before), 'plugin')
		);
		expect(warnings.lines.join('\n')).toContain(
			'Create it in its own top-level const'
		);
	});
});

test('Compute refreshes task and helper imports after backend edits without replacing the pool', async () => {
	const { createPool } = await import('@absolutejs/compute');
	const pool = createPool({ maxWorkers: 1 });
	const file = 'double.task.ts';
	write('multiply.ts', 'export const factor=2;');
	write(
		file,
		`import {defineTask} from ${JSON.stringify(Bun.resolveSync('@absolutejs/compute', process.cwd()))};
 import {factor} from './multiply';
 export default defineTask(import.meta.url,(n:number)=>n*factor);`
	);
	try {
		const task: {
			default: { url: string; execute: (n: number) => number };
		} = await import(path(file));
		const run = () => pool.run(task.default, 7);
		expect(await run()).toBe(14);
		expect((await edit('multiply.ts', 'factor=2', 'factor=3')).status).toBe(
			'applied'
		);
		expect(await run()).toBe(21);
		expect((await edit(file, 'n*factor', 'n+factor')).status).toBe(
			'applied'
		);
		expect(await run()).toBe(10);
	} finally {
		await pool.close();
	}
});
