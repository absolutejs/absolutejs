import {
	lstatSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { installDirectories, locks, stageInputs, stat } from './doctorStage';
import { DoctorError, type Repair } from '@absolutejs/doctor';
import { typeGraphCoherence, type TypeGraphReport } from './typeGraphCoherence';

type Plan = NonNullable<ReturnType<typeof typeGraphCoherence.planTypeGraph>>;

const regular = (path: string) => {
	const file = stat(path);

	return file?.isFile() && file.nlink === 1;
};
// Never run project, workspace or trusted dependency hooks during repairs.
// Keep the preview and failure report tied to the exact arguments we execute.
const installArgs = ['install', '--force', '--ignore-scripts'];
const installCommand = `bun ${installArgs.join(' ')}`;
const installDependencies = (cwd: string) =>
	Bun.spawnSync([process.execPath, ...installArgs], {
		cwd,
		stderr: 'ignore',
		stdout: 'ignore'
	}).success;

type Swap = {
	live: string;
	saved: string;
	fresh: string;
	displaced: boolean;
	activated: boolean;
};
const restore = (swap: Swap) => {
	try {
		if (swap.activated) renameSync(swap.live, swap.fresh);
		if (!swap.displaced) return true;
		if (stat(swap.live)) return false;
		renameSync(swap.saved, swap.live);

		return true;
	} catch {
		return false;
	}
};
const activate = (swap: Swap) => {
	if (stat(swap.live)) {
		renameSync(swap.live, swap.saved);
		swap.displaced = true;
	}
	if (stat(swap.fresh)) {
		renameSync(swap.fresh, swap.live);
		swap.activated = true;
	}
};

const changesFor = (
	plan: Plan,
	stage: string,
	modules: string[],
	backup: string
) => {
	const { root, path, before, after } = plan;
	const files = [
		...modules,
		...locks.map((name) => join(root, name)),
		...(before === after ? [] : [path])
	];

	return files.map((live, index): Swap => {
		const fresh = join(stage, relative(root, live));
		if (
			realpathSync(dirname(live)) !== dirname(live) ||
			realpathSync(dirname(fresh)) !== dirname(fresh)
		)
			throw new DoctorError('Linked install target.');
		const entry = stat(fresh);
		if (
			entry &&
			!(modules.includes(live) ? entry.isDirectory() : regular(fresh))
		)
			throw new DoctorError('Unexpected staged output.');

		return {
			activated: false,
			displaced: false,
			fresh,
			live,
			saved: join(backup, String(index))
		};
	});
};

const validateGraph = (plan: Plan, stage: string, modules: string[]) => {
	const cwd = realpathSync(process.cwd());
	const project = modules.includes(join(cwd, 'node_modules'))
		? join(stage, relative(plan.root, cwd))
		: stage;
	const report = typeGraphCoherence.inspectTypeGraph(project, plan.targets);
	if (
		report.unresolved.length ||
		typeGraphCoherence.duplicateTypeGraphPackages(report).length
	)
		throw new DoctorError(
			'The staged install still has unresolved or duplicate package identities. Kept the live installation.'
		);
};

const prepareInstall = (
	plan: Plan,
	stage: string,
	install: typeof installDependencies
) => {
	const { root, after, before, paths } = plan;
	const { modules, verify } = stageInputs(root, stage, paths);
	const manifest = join(stage, 'package.json');
	if (readFileSync(manifest, 'utf8') !== before)
		throw new DoctorError('Project manifest changed.');
	if (before !== after) writeFileSync(manifest, after);
	if (!install(stage))
		throw new DoctorError(
			`${installCommand} failed in staging. The live installation was not replaced.`
		);
	if (
		!stat(join(stage, 'node_modules'))?.isDirectory() ||
		!locks.some((name) => regular(join(stage, name))) ||
		readFileSync(manifest, 'utf8') !== after
	)
		throw new DoctorError(
			'Incomplete staged installation. Check the Bun lockfile and install settings.'
		);
	validateGraph(plan, stage, modules);
	verify();

	return modules;
};

// Save each original by rename, then reverse every completed move if a later one fails.
export const activateInstall = (swaps: Swap[]) => {
	try {
		swaps.forEach(activate);

		return 'applied';
	} catch {
		return swaps.reverse().map(restore).every(Boolean)
			? 'reverted'
			: 'incomplete';
	}
};

const applyPlan = (plan: Plan, install: typeof installDependencies) => {
	const transaction = realpathSync(
		mkdtempSync(join(tmpdir(), 'absolute-doctor-install-'))
	);
	const stage = join(transaction, 'project');
	const backup = join(transaction, 'backup');
	let retain = false;
	try {
		if (
			transaction.startsWith(plan.root + sep) ||
			lstatSync(transaction).dev !== lstatSync(plan.root).dev
		)
			throw new DoctorError(
				'Set TMPDIR to a directory outside the project on the same filesystem.'
			);
		mkdirSync(stage);
		mkdirSync(backup);
		const modules = prepareInstall(plan, stage, install);
		const swaps = changesFor(plan, stage, modules, backup);
		writeFileSync(
			join(backup, 'paths.json'),
			JSON.stringify(swaps.map((s) => s.live))
		);
		const result = activateInstall(swaps);
		if (result === 'applied') return;
		retain = result === 'incomplete';
		throw new DoctorError(
			retain
				? `Could not restore every path. Inspect ${backup} and paths.json.`
				: 'Could not activate the staged install. Restored previous paths.'
		);
	} finally {
		if (!retain) rmSync(transaction, { force: true, recursive: true });
	}
};

type InstallOptions = { install: boolean; dryRun: boolean };
export const repairTypeGraph = (
	reports: TypeGraphReport[],
	options: InstallOptions,
	install = installDependencies
) => {
	let plan;
	try {
		plan = typeGraphCoherence.planTypeGraph(reports);
	} catch {
		throw new DoctorError(
			'Cannot safely plan dependency repairs. Check package.json and dependency paths.'
		);
	}
	if (!plan) return [];
	const { root, path, paths, changes } = plan;
	const permittedStatus = options.dryRun ? 'planned' : 'applied';
	const status: Repair['status'] = options.install
		? permittedStatus
		: 'skipped';
	const lockPaths = locks.map((name) => join(root, name));
	if (
		!regular(path) ||
		lockPaths.some((lock) => stat(lock) && !regular(lock))
	)
		throw new DoctorError(`Unsafe manifest or lockfile. Check ${root}`);
	const result: Repair[] = [];
	if (options.install)
		for (const target of [...installDirectories(root), ...lockPaths])
			result.push({ action: 'Stage dependency output', status, target });
	if (changes.length)
		result.push({
			action: `Align overrides ${changes.join(', ')}`,
			status,
			target: path
		});
	for (const target of paths)
		result.push({ action: 'Replace stale package', status, target });
	result.push({
		action: `Stage ${installCommand} and replace lockfiles and dependency trees on success. Lifecycle scripts are disabled.`,
		status,
		target: root
	});
	if (!options.install)
		return result.map((r) => ({
			...r,
			reason: 'Requires --fix --install.'
		}));
	if (!options.dryRun) applyPlan(plan, install);

	return result;
};
