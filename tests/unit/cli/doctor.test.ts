import { expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const cli = join(import.meta.dir, '../../../src/cli/index.ts');
const fixture = () => {
	const root = mkdtempSync(join(tmpdir(), 'absolute-doctor-'));
	writeFileSync(join(root, 'package.json'), '{}');
	const run = (...args: string[]) =>
		Bun.spawnSync([process.execPath, cli, 'doctor', ...args], {
			cwd: root,
			env: { ...process.env, TELEMETRY_OFF: '1' }
		});
	const close = () => rmSync(root, { force: true, recursive: true });

	return { close, root, run };
};

test('doctor keeps framework labels, failure exit and JSON fields', () => {
	const { close, run } = fixture();
	try {
		const result = run('--json');
		if (!result.stdout.length) throw Error(result.stderr.toString());
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stdout.toString())).toMatchObject({
			absoluteDuplicates: [],
			checks: expect.arrayContaining([
				expect.objectContaining({ label: 'Bun runtime', status: 'ok' }),
				expect.objectContaining({ label: 'Config', status: 'fail' }),
				expect.objectContaining({ label: 'Env vars' }),
				expect.objectContaining({ label: 'Dev port' })
			]),
			fixes: null
		});
		expect(run('--help').stdout.toString()).toContain(
			'absolute doctor [--fix]'
		);
	} finally {
		close();
	}
});

test('package mode matches standalone Doctor and skips framework configuration', () => {
	const { close, root, run } = fixture();
	try {
		const dir = join(root, 'node_modules', '@vendor', 'jobs');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(root, 'package.json'),
			JSON.stringify({ dependencies: { '@vendor/jobs': '1.0.0' } })
		);
		writeFileSync(
			join(root, 'absolute.config.ts'),
			"await Bun.write('loaded','1');export default {}"
		);
		writeFileSync(
			join(dir, 'package.json'),
			JSON.stringify({
				absolutejs: { doctorContract: 1, manifestContract: 2 },
				exports: {
					'./diagnostics': './checks.js',
					'./manifest.json': './manifest.json'
				},
				name: '@vendor/jobs',
				version: '1.0.0'
			})
		);
		writeFileSync(
			join(dir, 'manifest.json'),
			JSON.stringify({
				contract: 2,
				identity: {
					category: 'jobs',
					name: '@vendor/jobs',
					tagline: 'Jobs'
				},
				requires: {
					peers: [{ name: 'missing-peer-fixture', range: '^1' }]
				},
				settings: { type: 'object' },
				wiring: []
			})
		);
		writeFileSync(
			join(dir, 'checks.js'),
			"export default {contract:1,check:({scope})=>[{id:'jobs',label:'Jobs',detail:scope,status:'ok'}]}"
		);
		const args = ['--package', '@vendor/jobs', '--json'];
		const standalone = join(
			dirname(Bun.resolveSync('@absolutejs/doctor', import.meta.dir)),
			'cli.js'
		);
		const reference = Bun.spawnSync(
			[process.execPath, standalone, ...args],
			{ cwd: root }
		);
		const result = run(...args);
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stdout.toString())).toEqual(
			JSON.parse(reference.stdout.toString())
		);
		expect(result.stdout.toString()).toContain('focused');
		expect(run('--list', '--json').exitCode).toBe(0);
		expect(run('--metadata-only', '--json').stdout.toString()).toContain(
			'Provider execution skipped'
		);
		expect(run('--fix', ...args).exitCode).toBe(1);
		expect(run('--fix', '--install', ...args).exitCode).toBe(2);
		expect(run('--build', ...args).exitCode).toBe(2);
		expect(run('--all', '--build').exitCode).toBe(2);
		expect(existsSync(join(root, 'loaded'))).toBe(false);
		expect(
			run('--framework-only', '--json').stdout.toString()
		).not.toContain('provider/jobs');
		expect(run('--json').stdout.toString()).toContain('provider/jobs');
	} finally {
		close();
	}
}, 30000);

test('Doctor grants build access only on explicit Compute builds', () => {
	const { close, root, run } = fixture();
	try {
		const name = '@absolutejs/compute';
		const dir = join(root, 'node_modules', name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(root, 'package.json'),
			JSON.stringify({ dependencies: { [name]: '0.12.0' } })
		);
		writeFileSync(
			join(dir, 'package.json'),
			JSON.stringify({
				absolutejs: {
					doctorCapabilities: ['build'],
					doctorContract: 1
				},
				exports: { './diagnostics': './checks.js' },
				name,
				version: '0.12.0'
			})
		);
		writeFileSync(
			join(dir, 'checks.js'),
			"export default {contract:1,check:({capabilities})=>[{id:'native',label:'Task',status:'ok',detail:capabilities.join(',')}]}"
		);
		for (const build of [false, true]) {
			const result = run(
				'--compute',
				'--json',
				...(build ? ['--build'] : [])
			);
			expect(result.exitCode).toBe(0);
			expect(JSON.parse(result.stdout.toString()).checks[0].detail).toBe(
				build ? 'local,build' : 'local'
			);
		}
	} finally {
		close();
	}
}, 30000);

test('Doctor previews and applies only project-local repairs', async () => {
	const { root, run, close } = fixture();
	try {
		writeFileSync(
			join(root, 'absolute.config.ts'),
			"export default {reactDirectory:'./src/web',vueDirectory:'../outside-doctor-project'}"
		);
		writeFileSync(join(root, 'app.ts'), "getEnv('DOCTOR_SAMPLE_KEY')");
		const repair = (...args: string[]) =>
			JSON.parse(run('--fix', '--json', ...args).stdout.toString());
		const preview = repair('--dry-run');
		expect(preview.fixes).toEqual([]);
		expect(preview.repairs).toContainEqual(
			expect.objectContaining({
				status: 'planned',
				target: 'src/web/pages'
			})
		);
		expect(preview.repairs).toContainEqual(
			expect.objectContaining({ status: 'skipped' })
		);
		expect(existsSync(join(root, 'src'))).toBeFalse();
		const file = join(root, '.env.example');
		expect(existsSync(file)).toBeFalse();
		const applied = repair();
		expect(applied.fixes).toHaveLength(2);
		expect(existsSync(join(root, 'src/web/pages'))).toBeTrue();
		expect(await Bun.file(file).text()).toBe('DOCTOR_SAMPLE_KEY=\n');
		expect(repair().fixes).toEqual([]);
		expect(run('--install', '--json').exitCode).toBe(2);
	} finally {
		close();
	}
}, 30000);

test('production mode checks the configured frontend without building or executing browser code', () => {
	const { close, root, run } = fixture();
	try {
		mkdirSync(join(root, 'web/pages'), { recursive: true });
		writeFileSync(join(root, 'web/pages/example.html'), '');
		writeFileSync(
			join(root, 'absolute.config.ts'),
			"export default {htmlDirectory:'web',buildDirectory:'output'}"
		);
		const report = (...args: string[]) =>
			JSON.parse(
				run('--framework-only', '--json', ...args).stdout.toString()
			).checks;
		const missing = expect.objectContaining({
			label: 'Production manifest',
			status: 'fail'
		});
		expect(report()).not.toContainEqual(missing);
		expect(report('--production')).toContainEqual(missing);
		expect(existsSync(join(root, 'output'))).toBe(false);
		mkdirSync(join(root, 'output'));
		const example = join(root, 'output/example.html');
		writeFileSync(example, '<script src="/main.js"></script>');
		writeFileSync(
			join(root, 'output/main.js'),
			"throw Error('browser only')"
		);
		writeFileSync(
			join(root, 'output/manifest.json'),
			JSON.stringify({ example })
		);
		expect(report('--production')).toContainEqual(
			expect.objectContaining({
				label: 'Production frontend',
				status: 'ok'
			})
		);
	} finally {
		close();
	}
});

test('lists scenarios offline and rejects invalid selections before launch', () => {
	const { root, run, close } = fixture();
	try {
		writeFileSync(
			join(root, 'absolute.config.ts'),
			"export default {doctor:{browser:{store:{path:'/private',steps:[{navigate:'/next'}]}}}}"
		);
		const result = run('--list-scenarios', '--json');
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual({
			scenarios: [{ name: 'store', steps: 1 }],
			schemaVersion: 1
		});
		expect(run('--list-scenarios', '--fix').exitCode).toBe(2);
		const missing = run(
			'--browser',
			'http://localhost:3000',
			'--scenario',
			'missing',
			'--json'
		);
		expect(missing.exitCode).toBe(2);
		expect(missing.stdout.toString()).toContain('--list-scenarios');
	} finally {
		close();
	}
});
