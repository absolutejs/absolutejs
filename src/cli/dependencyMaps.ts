import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { createHash, createPrivateKey, sign, verify } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isInsideDirectory } from '../utils/isInsideDirectory';
import { digest } from './compileAot';
import { readEd25519PublicKey } from './scripts/proofCore';

const domain = 'absolutejs/private-dependency-maps/v1';
const archiveName = 'dependency-maps.tar.gz';
const receiptName = 'receipt.json';
const signatureName = 'receipt.sig';
const privateMode = 0o600;
const directoryMode = 0o700;
const sha256 = (data: Uint8Array) =>
	createHash('sha256').update(data).digest('hex');
const payload = (bytes: Buffer) =>
	Buffer.concat([Buffer.from(`${domain}\0`), bytes]);

export type MapOptions = { directory: string; signingKey: string };
type Receipt = {
	archive: string;
	binary: string;
	bun: string;
	count: number;
	format: string;
	target: string;
};

// Do not move unrelated .map assets, indexed maps, or inline application maps.
const mapVersion = 3;
const ordinaryMap = (bytes: Buffer) => {
	try {
		const value: unknown = JSON.parse(bytes.toString());

		return (
			typeof value === 'object' &&
			value !== null &&
			'version' in value &&
			value.version === mapVersion &&
			'sources' in value &&
			Array.isArray(value.sources) &&
			'mappings' in value &&
			typeof value.mappings === 'string'
		);
	} catch {
		return false;
	}
};

export const dependencyMaps = (options: MapOptions, outdir: string) => {
	const parent = realpathSync(dirname(resolve(options.directory)));
	const directory = join(parent, basename(resolve(options.directory)));
	const keyPath = realpathSync(options.signingKey);
	for (const root of [
		realpathSync('.'),
		existsSync(outdir) ? realpathSync(outdir) : resolve(outdir)
	]) {
		if (
			isInsideDirectory(root, directory) ||
			isInsideDirectory(root, keyPath)
		)
			throw new Error(
				'Keep private diagnostics and the signing key outside the project and build output.'
			);
	}
	if (existsSync(directory))
		throw new Error('Choose a new private diagnostics directory.');
	const key = createPrivateKey(readFileSync(keyPath));
	if (key.asymmetricKeyType !== 'ed25519')
		throw new Error('Expected an Ed25519 signing key.');
	const maps = new Map<string, Buffer>();

	const collect = (name: string, file: string) => {
		if (!name.startsWith('node_modules/') || !name.endsWith('.map'))
			return false;
		const bytes = readFileSync(file);
		if (!ordinaryMap(bytes)) return false;
		maps.set(name, bytes);

		return true;
	};

	const finish = async (binary: string, target: string) => {
		// Exclusive creation prevents overwriting a prior release. The signature
		// is written last, so a partial directory cannot verify.
		mkdirSync(directory, { mode: directoryMode });
		try {
			const archive = new Bun.Archive(Object.fromEntries(maps), {
				compress: 'gzip'
			});
			const bytes = Buffer.from(
				await (await archive.blob()).arrayBuffer()
			);
			const receipt: Receipt = {
				archive: sha256(bytes),
				binary: await digest(binary),
				bun: Bun.version,
				count: maps.size,
				format: domain,
				target
			};
			const serialized = Buffer.from(`${JSON.stringify(receipt)}\n`);
			const flags: import('node:fs').WriteFileOptions = {
				flag: 'wx',
				mode: privateMode
			};
			writeFileSync(join(directory, archiveName), bytes, flags);
			writeFileSync(join(directory, receiptName), serialized, flags);
			writeFileSync(
				join(directory, signatureName),
				sign(null, payload(serialized), key),
				flags
			);

			return maps.size;
		} catch (error) {
			rmSync(directory, { force: true, recursive: true });
			throw error;
		}
	};

	const publish = (binary: string, outfile: string) => {
		try {
			renameSync(binary, outfile);
		} catch (error) {
			rmSync(directory, { force: true, recursive: true });
			throw error;
		}
	};

	// A signing failure must not replace a working executable.
	const build = async (
		outfile: string,
		target: string,
		compile: (path: string) => Promise<Bun.BuildOutput>
	) => {
		if (
			(existsSync(outfile) && realpathSync(outfile) === keyPath) ||
			isInsideDirectory(directory, outfile)
		)
			throw new Error(
				'Choose an executable outside the private diagnostics and signing key paths.'
			);
		const stage = mkdtempSync(join(dirname(outfile), '.absolute-maps-'));
		const binary = join(stage, basename(outfile));
		try {
			const result = await compile(binary);
			if (!result.success) return result;
			const count = await finish(binary, target);
			publish(binary, outfile);
			console.log(
				`Signed executable and ${count} private dependency maps.`
			);

			return result;
		} finally {
			rmSync(stage, { force: true, recursive: true });
		}
	};

	return { build, collect, finish };
};

export type MapCollector = ReturnType<typeof dependencyMaps>;

export const resolveStack = async (stack: string, files: Map<string, Blob>) => {
	const cache = new Map<string, Promise<TraceMap>>();
	const frame = async (line: string) => {
		const match =
			/\b(node_modules[\\/].+?):([1-9]\d*):([1-9]\d*)(?=\)?\s*$)/.exec(
				line
			);
		if (!match) return line;
		const [, path, row, column] = match;
		const name = `${path?.replaceAll('\\', '/')}.map`;
		const file = files.get(name);
		if (!file) return line;
		const map =
			cache.get(name) ??
			file.text().then((text) => new TraceMap(text, name));
		cache.set(name, map);
		const original = originalPositionFor(await map, {
			column: Number(column) - 1,
			line: Number(row)
		});

		return original.source === null
			? line
			: `${line} => ${original.source}:${original.line}:${original.column + 1}`;
	};

	return (await Promise.all(stack.split('\n').map(frame))).join('\n');
};
export const runResolveStack = async (args: string[]) => {
	const flags = ['--diagnostics', '--binary', '--public-key'];
	if (args.includes('--stack')) flags.push('--stack');
	if (
		args.length !== flags.length * 2 ||
		!flags.every((flag) => args.indexOf(flag) % 2 === 0)
	)
		throw new Error(
			'Expected --diagnostics <dir> --binary <file> --public-key <pem> [--stack <file>]'
		);
	const value = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
	const maps = await verifyDependencyMaps(
		value('--diagnostics'),
		value('--binary'),
		value('--public-key')
	);
	if (args.includes('--stack'))
		process.stdout.write(
			await resolveStack(readFileSync(value('--stack'), 'utf8'), maps)
		);
	else
		console.log(
			`Verified executable and ${maps.size} private dependency maps.`
		);
};
export const verifyDependencyMaps = async (
	directory: string,
	binary: string,
	publicKey: string
) => {
	const key = readEd25519PublicKey(
		process.cwd(),
		publicKey,
		'dependency maps'
	);
	const serialized = readFileSync(join(directory, receiptName));
	const signature = readFileSync(join(directory, signatureName));
	if (!verify(null, payload(serialized), key, signature))
		throw new Error('Invalid dependency map signature.');
	const receipt: Receipt = JSON.parse(serialized.toString());
	if (receipt.format !== domain || receipt.binary !== (await digest(binary)))
		throw new Error('Dependency map executable mismatch.');
	// Consume the same bytes that were checked, without extracting any paths.
	const bytes = readFileSync(join(directory, archiveName));
	if (receipt.archive !== sha256(bytes))
		throw new Error('Dependency map archive mismatch.');
	const maps = await new Bun.Archive(bytes).files();
	if (maps.size !== receipt.count)
		throw new Error('Incomplete dependency map archive.');

	return maps;
};
