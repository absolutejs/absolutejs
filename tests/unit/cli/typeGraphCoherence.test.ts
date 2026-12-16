import {
	mkdirSync,
	realpathSync,
	writeFileSync,
	readFileSync,
	existsSync,
	cpSync,
	rmSync
} from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import {
	activateInstall,
	beginRepair,
	move
} from '../../../src/cli/doctorJournal';
import { repairTypeGraph } from '../../../src/cli/doctorInstall';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
	ANGULAR_RUNTIME_PACKAGES,
	typeGraphCoherence
} from '../../../src/cli/typeGraphCoherence';

const temporaryDirectories: string[] = [];

const writePackage = async (
	directory: string,
	manifest: Record<string, unknown>
) => {
	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, 'package.json'),
		`${JSON.stringify(manifest, null, '\t')}\n`
	);
	await writeFile(join(directory, 'index.js'), 'export {};\n');
};

const simulateInstall =
	(
		directory: string,
		report: ReturnType<typeof typeGraphCoherence.inspectTypeGraph>
	) =>
	(stage: string) => {
		const path = join(stage, 'node_modules');
		cpSync(join(directory, 'node_modules'), path, {
			recursive: true
		});
		for (const stale of typeGraphCoherence.planTypeGraph([report])?.paths ??
			[])
			rmSync(join(stage, relative(realpathSync(directory), stale)), {
				recursive: true
			});

		return true;
	};
const fixture = async (duplicate: boolean) => {
	const directory = await mkdtemp(join(tmpdir(), 'absolute-type-graph-'));
	temporaryDirectories.push(directory);
	await writeFile(join(directory, 'bun.lock'), 'lock-v1');
	await writePackage(directory, {
		dependencies: { elysia: '2.0.0-beta.6', plugin: '1.0.0' },
		name: 'fixture',
		version: '1.0.0'
	});
	await writePackage(join(directory, 'node_modules', 'elysia'), {
		name: 'elysia',
		peerDependencies: { 'exact-mirror': '>=1.2.2', typebox: '>=1.3.0' },
		version: '2.0.0-beta.6'
	});
	await writePackage(join(directory, 'node_modules', 'typebox'), {
		name: 'typebox',
		version: '1.3.16'
	});
	await writePackage(join(directory, 'node_modules', 'exact-mirror'), {
		name: 'exact-mirror',
		version: '1.2.4'
	});
	const pluginDirectory = join(directory, 'node_modules', 'plugin');
	await writePackage(pluginDirectory, {
		name: 'plugin',
		peerDependencies: { elysia: '^2.0.0-beta.6' },
		version: '1.0.0'
	});
	if (duplicate) {
		const nestedElysia = join(pluginDirectory, 'node_modules', 'elysia');
		await writePackage(nestedElysia, {
			name: 'elysia',
			peerDependencies: {
				'exact-mirror': '>=1.2.2',
				typebox: '>=1.3.0'
			},
			version: '2.0.0-beta.5'
		});
		await writePackage(join(nestedElysia, 'node_modules', 'typebox'), {
			name: 'typebox',
			version: '1.3.15'
		});
		await writePackage(join(nestedElysia, 'node_modules', 'exact-mirror'), {
			name: 'exact-mirror',
			version: '1.2.2'
		});
	}

	return directory;
};

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => rm(directory, { force: true, recursive: true }))
	);
});

describe('Elysia type graph coherence', () => {
	test('accepts one physical package identity across consumers', async () => {
		const directory = await fixture(false);
		const report = typeGraphCoherence.inspectTypeGraph(directory);

		expect(report.unresolved).toEqual([]);
		expect(typeGraphCoherence.duplicateTypeGraphPackages(report)).toEqual(
			[]
		);
	});

	test('inspects the invoked workspace package and ancestor install root', async () => {
		const directory = await fixture(false);
		await writePackage(directory, {
			name: 'workspace-root',
			version: '1.0.0',
			workspaces: ['apps/*']
		});
		const application = join(directory, 'apps', 'site');
		await writePackage(application, {
			dependencies: { elysia: '2.0.0-beta.6', plugin: '1.0.0' },
			name: 'site',
			version: '1.0.0'
		});
		const report = typeGraphCoherence.inspectTypeGraph(application);

		expect(report.installRoot).toBe(directory);
		expect(
			report.identities.some((identity) => identity.consumer === 'site')
		).toBeTrue();
		expect(typeGraphCoherence.duplicateTypeGraphPackages(report)).toEqual(
			[]
		);
	});

	test('finds peer-context duplicates and aligns root overrides', async () => {
		const directory = await fixture(true);
		const report = typeGraphCoherence.inspectTypeGraph(directory);

		expect(
			typeGraphCoherence
				.duplicateTypeGraphPackages(report)
				.map((entry) => entry.name)
		).toEqual(['elysia', 'typebox', 'exact-mirror']);
		expect(typeGraphCoherence.planTypeGraph([report])?.changes).toEqual([
			'elysia@2.0.0-beta.6',
			'typebox@1.3.16',
			'exact-mirror@1.2.4'
		]);
		const applied = repairTypeGraph(
			[report],
			{ dryRun: false, install: true },
			simulateInstall(directory, report)
		);
		const manifest = await Bun.file(join(directory, 'package.json')).json();
		expect(manifest.overrides).toEqual({
			elysia: '2.0.0-beta.6',
			'exact-mirror': '1.2.4',
			typebox: '1.3.16'
		});
		expect(
			applied.filter((r) => r.action === 'Replace stale package')
		).toHaveLength(1);
		expect(
			await Bun.file(
				join(
					directory,
					'node_modules',
					'plugin',
					'node_modules',
					'elysia',
					'package.json'
				)
			).exists()
		).toBeFalse();
	});
});

/* An app on one Angular version with `@absolutejs/absolute` peering on
 * another gets a nested copy installed under the framework package. Two
 * copies of `@angular/core` are two runtime instances, and `inject()`
 * then fails with NG0203. `absolute doctor` reports it and `--fix` pins
 * the app's version and removes the nested copy. */
const angularFixture = async (duplicate: boolean) => {
	const directory = await mkdtemp(join(tmpdir(), 'absolute-angular-graph-'));
	temporaryDirectories.push(directory);
	await writeFile(join(directory, 'bun.lock'), 'lock-v1');
	await writePackage(directory, {
		dependencies: {
			'@absolutejs/absolute': '1.0.0',
			'@angular/core': '21.2.6'
		},
		name: 'angular-app',
		version: '1.0.0'
	});
	await writePackage(join(directory, 'node_modules', '@angular', 'core'), {
		name: '@angular/core',
		version: '21.2.6'
	});
	const absoluteDirectory = join(
		directory,
		'node_modules',
		'@absolutejs',
		'absolute'
	);
	await writePackage(absoluteDirectory, {
		name: '@absolutejs/absolute',
		peerDependencies: { '@angular/core': '^21.0.0' },
		version: '1.0.0'
	});
	if (duplicate) {
		await writePackage(
			join(absoluteDirectory, 'node_modules', '@angular', 'core'),
			{ name: '@angular/core', version: '21.1.0' }
		);
	}

	return directory;
};

describe('Angular runtime coherence', () => {
	test('accepts one @angular/core across the app and the framework', async () => {
		const directory = await angularFixture(false);
		const report = typeGraphCoherence.inspectTypeGraph(
			directory,
			ANGULAR_RUNTIME_PACKAGES
		);

		expect(typeGraphCoherence.duplicateTypeGraphPackages(report)).toEqual(
			[]
		);
	});

	test('finds a nested @angular/core copy and repairs it', async () => {
		const directory = await angularFixture(true);
		const report = typeGraphCoherence.inspectTypeGraph(
			directory,
			ANGULAR_RUNTIME_PACKAGES
		);

		expect(
			typeGraphCoherence
				.duplicateTypeGraphPackages(report)
				.map((entry) => entry.name)
		).toEqual(['@angular/core']);
		expect(typeGraphCoherence.planTypeGraph([report])?.changes).toEqual([
			'@angular/core@21.2.6'
		]);
		const applied = repairTypeGraph(
			[report],
			{ dryRun: false, install: true },
			simulateInstall(directory, report)
		);
		const manifest = await Bun.file(join(directory, 'package.json')).json();
		expect(manifest.overrides).toEqual({ '@angular/core': '21.2.6' });
		expect(
			applied.filter((r) => r.action === 'Replace stale package')
		).toHaveLength(1);
		expect(
			await Bun.file(
				join(
					directory,
					'node_modules',
					'@absolutejs',
					'absolute',
					'node_modules',
					'@angular',
					'core',
					'package.json'
				)
			).exists()
		).toBeFalse();
		expect(
			await Bun.file(
				join(
					directory,
					'node_modules',
					'@angular',
					'core',
					'package.json'
				)
			).exists()
		).toBeTrue();
	});
});

test('repair requires install permission and restores nested copies on failure', async () => {
	const root = await fixture(true);
	const path = join(root, 'package.json');
	const read = () => Bun.file(path).text();
	const before = await read();
	const report = typeGraphCoherence.inspectTypeGraph(root);
	let starts = 0;
	const fail = (stage: string) => {
		starts++;
		expect(stage).not.toBe(root);
		writeFileSync(join(stage, 'bun.lock'), 'overwritten');
		writeFileSync(join(stage, 'bun.lockb'), 'new binary');
		mkdirSync(join(stage, 'node_modules', 'partial'), { recursive: true });
		expect(readFileSync(path, 'utf8')).toBe(before);

		return false;
	};
	for (const options of [
		{ dryRun: false, install: false },
		{ dryRun: true, install: true }
	]) {
		const plan = repairTypeGraph([report], options, fail);
		expect(plan.map((r) => r.status)).toEqual(
			Array(options.install ? 6 : 3).fill(
				options.install ? 'planned' : 'skipped'
			)
		);
		expect(await read()).toBe(before);
	}
	expect(starts).toBe(0);
	expect(() =>
		repairTypeGraph([report], { dryRun: false, install: true }, fail)
	).toThrow('failed in staging');
	expect(await Bun.file(join(root, 'bun.lock')).text()).toBe('lock-v1');
	expect(existsSync(join(root, 'bun.lockb'))).toBeFalse();
	expect(existsSync(join(root, 'node_modules', 'partial'))).toBeFalse();
	expect(starts).toBe(1);
	expect(await read()).toBe(before);
	for (const id of report.identities)
		expect(await Bun.file(id.packagePath).exists()).toBeTrue();
});

const hookFixture = async () => {
	const root = await fixture(true);
	await rm(join(root, 'bun.lock'));
	const marker = join(root, 'hook-ran');
	const hooks = ['preinstall', 'install', 'postinstall', 'prepare'];
	const scripts = Object.fromEntries(
		hooks.map((hook) => [hook, 'bun mark.js'])
	);
	const writeHooks = async (dir: string, name: string) => {
		await writePackage(dir, { name, scripts, version: '1.0.0' });
		await writeFile(
			join(dir, 'mark.js'),
			`await Bun.write(${JSON.stringify(marker)}, 'executed')`
		);
	};
	await writeFile(
		join(root, 'mark.js'),
		`await Bun.write(${JSON.stringify(marker)}, 'executed')`
	);
	await writeHooks(join(root, 'packages', 'worker'), 'worker');
	await writeHooks(join(root, 'local', 'plugin'), 'plugin');
	await writePackage(join(root, 'local', 'second'), {
		name: 'second',
		version: '1.0.0'
	});
	// Two stale installed consumers resolve different Elysia versions. Their
	// local replacements have no registry dependencies, so this test works offline.
	await writePackage(join(root, 'node_modules', 'second'), {
		dependencies: { elysia: '*' },
		name: 'second',
		version: '1.0.0'
	});
	await writePackage(root, {
		dependencies: {
			plugin: 'file:./local/plugin',
			second: 'file:./local/second'
		},
		name: 'fixture',
		scripts,
		trustedDependencies: ['plugin'],
		version: '1.0.0',
		workspaces: ['packages/*']
	});

	return { marker, root };
};
test('real Doctor installs suppress root, workspace and trusted dependency lifecycle scripts', async () => {
	const { root, marker } = await hookFixture();
	const report = typeGraphCoherence.inspectTypeGraph(root);
	const preview = repairTypeGraph([report], { dryRun: true, install: true });
	expect(preview.at(-1)?.action).toContain('--ignore-scripts');
	expect(await Bun.file(join(root, 'bun.lock')).exists()).toBeFalse();
	const applied = repairTypeGraph([report], { dryRun: false, install: true });
	expect(applied.at(-1)?.status).toBe('applied');
	expect(await Bun.file(join(root, 'bun.lock')).exists()).toBeTrue();
	expect(
		await Bun.file(join(root, 'node_modules', 'plugin', 'mark.js')).exists()
	).toBeTrue();
	expect(await Bun.file(marker).exists()).toBeFalse();
}, 30000);

test('an unresolved local dependency fails without running hooks and restores Doctor edits', async () => {
	const { root, marker } = await hookFixture();
	const path = join(root, 'package.json');
	const before = await Bun.file(path).text();
	const report = typeGraphCoherence.inspectTypeGraph(root);
	await rm(join(root, 'local', 'second'), { recursive: true });
	expect(() =>
		repairTypeGraph([report], { dryRun: false, install: true })
	).toThrow('--ignore-scripts failed');
	expect(await Bun.file(marker).exists()).toBeFalse();
	expect(await Bun.file(path).text()).toBe(before);
	for (const id of report.identities)
		expect(await Bun.file(id.packagePath).exists()).toBeTrue();
}, 30000);

test('a failed install cannot overwrite existing workspace packages or either lockfile', async () => {
	const { root } = await hookFixture();
	const workspace = join(root, 'packages/worker/node_modules');
	await mkdir(workspace);
	await writeFile(join(workspace, 'original'), 'unchanged');
	await writeFile(join(root, 'bun.lockb'), new Uint8Array([0, 1, 2]));
	const report = typeGraphCoherence.inspectTypeGraph(root);
	let staging = '';
	const fail = (stage: string) => {
		staging = stage;
		writeFileSync(join(stage, 'bun.lockb'), 'changed');
		writeFileSync(join(stage, 'bun.lock'), 'new');
		mkdirSync(join(stage, 'packages/worker/node_modules'));
		writeFileSync(
			join(stage, 'packages/worker/node_modules/original'),
			'replaced'
		);

		return false;
	};
	expect(() =>
		repairTypeGraph([report], { dryRun: false, install: true }, fail)
	).toThrow('failed in staging');
	expect(staging).not.toBe('');
	expect(existsSync(staging)).toBeFalse();
	expect(await Bun.file(join(workspace, 'original')).text()).toBe(
		'unchanged'
	);
	expect(existsSync(join(root, 'bun.lock'))).toBeFalse();
	expect([...readFileSync(join(root, 'bun.lockb'))]).toEqual([0, 1, 2]);
});

test('edits made during installation cancel promotion', async () => {
	for (const file of [
		'package.json',
		'bun.lock',
		'node_modules/plugin/index.js'
	]) {
		const root = await fixture(true);
		const report = typeGraphCoherence.inspectTypeGraph(root);
		const install = (stage: string) => {
			simulateInstall(root, report)(stage);
			writeFileSync(
				join(root, file),
				file === 'package.json' ? '{"name":"edited"}' : 'edited'
			);

			return true;
		};
		expect(() =>
			repairTypeGraph([report], { dryRun: false, install: true }, install)
		).toThrow('change');
		expect(readFileSync(join(root, file), 'utf8')).toContain('edited');
		expect(
			existsSync(join(root, 'node_modules/plugin/node_modules/elysia'))
		).toBeTrue();
	}
});

test('activation failure restores both replaced and newly-created paths in reverse order', async () => {
	const root = await fixture(true);
	const dir = beginRepair(realpathSync(root));
	const moves = ['bun.lock', 'bun.lockb', 'package.json'].map(
		(name, index) => ({
			fresh: join(dir, 'project', name),
			live: join(root, name),
			saved: join(dir, 'backup', String(index))
		})
	);
	for (const item of moves) writeFileSync(item.fresh, 'new');
	expect(() =>
		activateInstall(dir, root, moves, (from, to) => {
			if (to === join(dir, 'backup', '2')) throw Error('blocked');
			move(from, to);
		})
	).toThrow('Restored previous paths');
	expect(existsSync(dir)).toBeFalse();
	expect(await Bun.file(join(root, 'bun.lock')).text()).toBe('lock-v1');
	expect(existsSync(join(root, 'bun.lockb'))).toBeFalse();
	expect(await Bun.file(join(root, 'package.json')).json()).toHaveProperty(
		'name',
		'fixture'
	);
});

test('linked workspace packages and local files still resolve after promotion', async () => {
	const { root } = await hookFixture();
	const worker = join(root, 'packages/worker');
	await writePackage(worker, {
		dependencies: { second: 'file:../../local/second' },
		name: 'worker',
		version: '1.0.0'
	});
	await writePackage(root, {
		dependencies: {
			plugin: 'file:./local/plugin',
			second: 'file:./local/second',
			worker: 'workspace:*'
		},
		name: 'fixture',
		workspaces: ['packages/*']
	});
	await writeFile(join(root, 'local/second/index.js'), 'export default 42');
	const report = typeGraphCoherence.inspectTypeGraph(root);
	repairTypeGraph([report], { dryRun: false, install: true });
	expect(realpathSync(join(root, 'node_modules/worker'))).toBe(
		realpathSync(worker)
	);
	const entry = Bun.resolveSync('second', worker);
	expect(await Bun.file(entry).text()).toBe('export default 42');
	expect(await Bun.file(join(root, 'bun.lock')).text()).not.toContain(
		'absolute-doctor-install-'
	);
}, 30000);

test('a successful installer exit cannot activate a still-duplicated package graph', async () => {
	const root = await fixture(true);
	const report = typeGraphCoherence.inspectTypeGraph(root);
	const before = await Bun.file(join(root, 'package.json')).text();
	const install = (stage: string) => {
		cpSync(join(root, 'node_modules'), join(stage, 'node_modules'), {
			recursive: true
		});
		writeFileSync(join(stage, 'bun.lock'), 'bad update');

		return true;
	};
	expect(() =>
		repairTypeGraph([report], { dryRun: false, install: true }, install)
	).toThrow('duplicate package');
	expect(await Bun.file(join(root, 'package.json')).text()).toBe(before);
	expect(await Bun.file(join(root, 'bun.lock')).text()).toBe('lock-v1');
});
