import { afterEach, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	unlinkSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	beginRepair,
	finishRepair,
	recoverInstall
} from '../../../src/cli/doctorJournal';
import { checkSpace } from '../../../src/cli/doctorStage';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { force: true, recursive: true });
});
const fixture = () => {
	const parent = realpathSync(
		mkdtempSync(join(tmpdir(), 'doctor-interrupt-'))
	);
	dirs.push(parent);
	const root = join(parent, 'app');
	mkdirSync(join(root, 'node_modules'), { recursive: true });
	mkdirSync(join(root, 'packages', 'worker'), { recursive: true });
	writeFileSync(join(root, 'package.json'), '{}');
	writeFileSync(join(root, 'node_modules', 'file'), 'old');
	writeFileSync(join(root, 'bun.lock'), 'old');
	writeFileSync(
		join(root, 'absolute.config.ts'),
		"await Bun.write('loaded','1'); export default {}"
	);

	return root;
};
const interrupt = (step: number) => {
	const root = fixture();
	const journal = join(import.meta.dir, '../../../src/cli/doctorJournal.ts');
	const source = `
 import {beginRepair,activateInstall,move} from ${JSON.stringify(journal)};
 import {mkdirSync,writeFileSync} from 'node:fs';
 import {join} from 'node:path';
 const root=process.cwd();
 const dir=beginRepair(root);
 writeFileSync('location',dir);
 const swaps=['node_modules','bun.lock','bun.lockb','package.json'].map((name,i)=>({
 live:join(root,name),fresh:join(dir,'project',name),saved:join(dir,'backup',String(i))
 }));
 mkdirSync(swaps[0].fresh);
 writeFileSync(join(swaps[0].fresh,'file'),'new');
 writeFileSync(swaps[2].fresh,'new');
 writeFileSync(swaps[3].fresh,'{"name":"new"}');
 let count=0;
 activateInstall(dir,root,swaps,(from,to)=>{
 move(from,to);
 if(++count===${step}) process.kill(process.pid,'SIGKILL');
 });
 `;
	const child = Bun.spawnSync([process.execPath, '-e', source], {
		cwd: root
	});
	expect(child.success).toBeFalse();
	const dir = readFileSync(join(root, 'location'), 'utf8');
	expect(existsSync(join(dir, 'journal.json'))).toBeTrue();
	const run = (...args: string[]) =>
		Bun.spawnSync(
			[
				process.execPath,
				join(import.meta.dir, '../../../src/cli/index.ts'),
				'doctor',
				'--json',
				...args
			],
			{
				cwd: join(root, 'packages', 'worker'),
				env: { ...process.env, TELEMETRY_OFF: '1' }
			}
		);

	return { dir, root, run };
};
test('restarts from every swap boundary including a missing manifest, deletion and creation', () => {
	for (let step = 1; step <= 6; step++) {
		const { dir, root } = interrupt(step);
		expect(
			recoverInstall(root, { dryRun: false, fix: true })?.applied
		).toBeTrue();
		expect(readFileSync(join(root, 'node_modules/file'), 'utf8')).toBe(
			'old'
		);
		expect(readFileSync(join(root, 'bun.lock'), 'utf8')).toBe('old');
		expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe('{}');
		expect(existsSync(join(root, 'bun.lockb'))).toBeFalse();
		expect(existsSync(dir)).toBeFalse();
		expect(recoverInstall(root, { dryRun: false, fix: true })).toBeNull();
	}
});
test('CLI finds an interrupted ancestor, previews read-only, then only recovers', () => {
	const { root, run, dir } = interrupt(5);
	for (const args of [[], ['--fix', '--dry-run']]) {
		const preview = run(...args);
		expect(preview.exitCode).toBe(1);
		expect(JSON.parse(preview.stdout.toString()).repairs[0].status).toBe(
			args.length ? 'planned' : 'skipped'
		);
		expect(existsSync(join(root, 'package.json'))).toBeFalse();
		expect(existsSync(join(dir, 'owner-1'))).toBeFalse();
	}
	const result = run('--fix', '--install');
	expect(result.exitCode).toBe(0);
	expect(JSON.parse(result.stdout.toString()).repairs[0].status).toBe(
		'applied'
	);
	expect(existsSync(join(root, 'package.json'))).toBeTrue();
	expect(existsSync(dir)).toBeFalse();
	expect(existsSync(join(root, 'loaded'))).toBeFalse();
});
test('edited installs and backups stop recovery before any rollback', () => {
	for (const backup of [true, false]) {
		const { dir, root } = interrupt(6);
		writeFileSync(
			backup
				? join(dir, 'backup/0/file')
				: join(root, 'node_modules/file'),
			'edited'
		);
		expect(() =>
			recoverInstall(root, { dryRun: false, fix: true })
		).toThrow('conflict');
		expect(readFileSync(join(root, 'package.json'), 'utf8')).toContain(
			'new'
		);
		expect(existsSync(join(dir, 'backup/3'))).toBeTrue();
	}
});
test('rejects escaping journal paths', () => {
	const { dir, root } = interrupt(2);
	const records: Record<string, string>[] = [
		{ after: '', before: '', name: '../node_modules' }
	];
	writeFileSync(
		join(dir, 'journal.json'),
		JSON.stringify({
			checksum: Bun.SHA256.hash(JSON.stringify(records), 'hex'),
			records,
			version: 1
		})
	);
	expect(() => recoverInstall(root, { dryRun: false, fix: true })).toThrow(
		'Invalid recovery journal'
	);
	expect(existsSync(join(dir, 'backup/0'))).toBeTrue();
});
test('refuses an active repair, uses the adjacent filesystem and checks available space', () => {
	const root = fixture();
	const dir = beginRepair(root);
	expect(dir.startsWith(join(root, '..', '.absolute-doctor-'))).toBeTrue();
	expect(() => recoverInstall(root, { dryRun: false, fix: true })).toThrow(
		'active'
	);
	expect(() => beginRepair(root)).toThrow('pending');
	finishRepair(dir);
	expect(() => checkSpace(1024, 1024)).toThrow('Insufficient disk space');
	expect(() => checkSpace(1024, 1e9)).not.toThrow();
});

test('missing journal cannot discard backups', () => {
	const { dir, root } = interrupt(1);
	unlinkSync(join(dir, 'journal.json'));
	expect(() => recoverInstall(root, { dryRun: false, fix: true })).toThrow(
		'Missing recovery journal'
	);
	expect(existsSync(join(dir, 'backup/0/file'))).toBeTrue();
});
test('recovery resumes after a second interruption midway through rollback', () => {
	const { dir, root } = interrupt(6);
	renameSync(join(root, 'package.json'), join(dir, 'project/package.json'));
	renameSync(join(dir, 'backup/3'), join(root, 'package.json'));
	renameSync(join(root, 'bun.lockb'), join(dir, 'project/bun.lockb'));
	expect(
		recoverInstall(root, { dryRun: false, fix: true })?.applied
	).toBeTrue();
	expect(readFileSync(join(root, 'node_modules/file'), 'utf8')).toBe('old');
	expect(readFileSync(join(root, 'bun.lock'), 'utf8')).toBe('old');
	expect(existsSync(dir)).toBeFalse();
});
