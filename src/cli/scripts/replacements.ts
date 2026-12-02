/* `absolute migrate --replacements`: the human-facing side of the tooling
 * replacements catalog (src/migrate/replacements.ts).
 *
 * The catalog decides; this reads the project from disk, shows each
 * replacement with what it replaces, what holds between the two and what
 * was measured, and with `--apply` makes the edits. Applying never happens
 * blind: the check the swap touches (lint, the type check) runs before and
 * after, and the report says what changed. A replacement that finds more
 * than the original did (absolute/no-cycle seeing cycles the old resolver
 * hid) shows those as newly found, not as a regression. `--json` hands the
 * same findings to a program (the Studio assistant, the portal). */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
	findReplacements,
	type ReplacementFinding,
	type ReplacementVerification
} from '../../migrate/replacements';
import { colors } from '../tuiPrimitives';

const paint = (code: string, text: string) => `${code}${text}${colors.reset}`;
const bold = (text: string) => paint(colors.bold, text);
const dim = (text: string) => paint(colors.dim, text);
const warn = (text: string) => paint(colors.yellow, text);
const good = (text: string) => paint(colors.green, text);

/** The project on disk, as the catalog reads it. */
export const diskReader = (root: string) => ({
	readText: async (path: string) => {
		try {
			return readFileSync(join(root, path), 'utf8');
		} catch {
			return null;
		}
	}
});

/* Enough of a long list to act on; the count says the rest. */
const SHOWN = 20;

const runCommand = (root: string, command: string[]) => {
	const [first, ...rest] = command;
	const argv =
		first === 'bun'
			? [process.execPath, ...rest]
			: [process.execPath, 'x', '--no-install', ...command];
	const result = Bun.spawnSync(argv, {
		cwd: root,
		/* The original tool can need more heap than Node's default: Embroidery
		 * Place's import/no-cycle lint ran out of it on a developer machine. */
		env: {
			...process.env,
			FORCE_COLOR: '0',
			NO_COLOR: '1',
			NODE_OPTIONS:
				process.env.NODE_OPTIONS ?? '--max-old-space-size=4096'
		},
		stderr: 'pipe',
		stdout: 'pipe'
	});

	return Bun.stripANSI(
		`${result.stdout.toString()}\n${result.stderr.toString()}`
	);
};

type EslintRow = {
	filePath: string;
	messages: { line: number; message: string; ruleId: string | null }[];
};

const parseRows = (output: string) => {
	try {
		const rows: EslintRow[] = JSON.parse(
			output.slice(output.indexOf('['), output.lastIndexOf(']') + 1)
		);

		return rows;
	} catch {
		return null;
	}
};

const eslintFindings = (
	root: string,
	output: string,
	renamed: Record<string, string>
) => {
	const rows = parseRows(output);
	if (!rows) return null;

	return rows.flatMap((row) =>
		row.messages.map((message) => {
			const rule = message.ruleId ?? 'parse';

			return `${renamed[rule] ?? rule} ${relative(root, row.filePath)}:${message.line}`;
		})
	);
};

const diagnostics = (output: string) =>
	output
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => /error TS\d+/.test(line));

/* Findings present after and not before, and the reverse, as multisets. */
const difference = (before: string[], after: string[]) => {
	const left = [...before];
	const added: string[] = [];
	for (const entry of after) {
		const index = left.indexOf(entry);
		if (index < 0) added.push(entry);
		else left.splice(index, 1);
	}

	return { added, removed: left };
};

export type VerificationResult = {
	/** Findings only the replacement reports (a rule that sees more). */
	added: string[];
	/** Findings only the original reported: these need a look. */
	removed: string[];
	unreadable: boolean;
};

const verifyOnce = (
	root: string,
	verification: ReplacementVerification,
	phase: 'after' | 'before'
) => {
	const output = runCommand(root, verification[phase]);

	return verification.compare === 'eslint-json'
		? eslintFindings(root, output, verification.renamedRules ?? {})
		: diagnostics(output);
};

/** Apply one replacement, checking the result before and after. */
export const applyReplacement = (
	root: string,
	finding: ReplacementFinding,
	verify = true
) => {
	const verification = verify ? finding.verify : null;
	const before = verification
		? verifyOnce(root, verification, 'before')
		: null;
	for (const edit of finding.edits)
		writeFileSync(join(root, edit.path), edit.after);
	if (finding.install)
		Bun.spawnSync([process.execPath, 'install'], {
			cwd: root,
			stderr: 'inherit',
			stdout: 'inherit'
		});
	const after = verification ? verifyOnce(root, verification, 'after') : null;
	if (!verification) return null;
	if (!before || !after) return { added: [], removed: [], unreadable: true };

	return { ...difference(before, after), unreadable: false };
};

const renderFinding = (finding: ReplacementFinding) =>
	[
		`  ${bold(finding.title)}`,
		`    ${finding.replaces} → ${good(finding.replacement)}  ${dim(`(${finding.location})`)}`,
		`    ${finding.equivalence}`,
		`    ${dim(`Measured: ${finding.evidence}`)}`,
		finding.blocked
			? `    ${warn(`Not applied: ${finding.blocked}`)}`
			: `    ${dim(`Edits ${finding.edits.map((edit) => edit.path).join(', ')}${finding.install ? ', then installs' : ''}.`)}`
	].join('\n');

const renderVerification = (result: VerificationResult | null) => {
	if (!result) return `    ${dim('Not verified (--no-verify).')}`;
	if (result.unreadable)
		return `    ${warn("The check before or after couldn't be read; compare them by hand.")}`;
	const lines = [
		result.removed.length === 0 && result.added.length === 0
			? `    ${good('Same findings before and after.')}`
			: ''
	];
	if (result.added.length)
		lines.push(
			`    ${warn(`${result.added.length} newly found:`)}`,
			...result.added.slice(0, SHOWN).map((entry) => `      ${entry}`)
		);
	if (result.removed.length)
		lines.push(
			`    ${warn(`${result.removed.length} no longer reported (check these):`)}`,
			...result.removed.slice(0, SHOWN).map((entry) => `      ${entry}`)
		);

	return lines.filter(Boolean).join('\n');
};

/** `absolute migrate --replacements [--apply] [--no-verify] [--json]` */
export const runReplacements = async (args: string[], root = process.cwd()) => {
	const findings = await findReplacements(diskReader(root));
	if (args.includes('--json')) {
		process.stdout.write(
			`${JSON.stringify({ replacements: findings }, null, 2)}\n`
		);

		return;
	}
	if (findings.length === 0) {
		console.log(
			`\n  ${dim('No tooling replacements apply to this project.')}\n`
		);

		return;
	}
	console.log(`\n  ${bold('Better replacements')}\n`);
	const apply = args.includes('--apply');
	const applyAndReport = (finding: ReplacementFinding) => {
		const result = applyReplacement(
			root,
			finding,
			!args.includes('--no-verify')
		);
		console.log(`    ${good('Applied.')}`);
		console.log(renderVerification(result));
	};
	for (const finding of findings) {
		console.log(renderFinding(finding));
		if (apply && !finding.blocked) applyAndReport(finding);
		console.log('');
	}
	if (!apply && findings.some((finding) => !finding.blocked))
		console.log(
			dim(
				'  Nothing was changed. Re-run with --apply to make these swaps.\n'
			)
		);
};
