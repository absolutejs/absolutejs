import type { BunPlugin } from 'bun';
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	sign,
	verify
} from 'node:crypto';
import {
	closeSync,
	existsSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isInsideDirectory } from '../utils/isInsideDirectory';
import { digest } from './compileAot';

const domain = 'absolute/local-aot-pair/v1';
const bufferSize = 262_144;
const ownerExecute = 0o100;

const readBlocks = (
	descriptor: number,
	size: number,
	buffer: Buffer,
	hash: ReturnType<typeof createHash>
) => {
	let remaining = size;
	while (remaining > 0) {
		const length = readSync(
			descriptor,
			buffer,
			0,
			Math.min(remaining, buffer.length),
			null
		);
		if (!length) throw new Error('input changed');
		hash.update(buffer.subarray(0, length));
		remaining -= length;
	}
};

const appendFile = (
	path: string,
	size: number,
	buffer: Buffer,
	hash: ReturnType<typeof createHash>
) => {
	const descriptor = openSync(path, 'r');
	try {
		readBlocks(descriptor, size, buffer, hash);
	} finally {
		closeSync(descriptor);
	}
};

// Frame names, lengths and file modes separately from bytes. Hash installed
// dependencies as well as the lockfile. Do not follow external workspace links.
const tree = (root: string, skip: Set<string>) => {
	const hash = createHash('sha256');
	const buffer = Buffer.allocUnsafe(bufferSize);
	const visit = (path: string) => {
		if (skip.has(path)) return;
		const stat = lstatSync(path);
		const name = relative(root, path).replaceAll('\\', '/');
		if (stat.isSymbolicLink()) {
			const target = realpathSync(path);
			if (
				!isInsideDirectory(root, target) ||
				!name.includes('node_modules/') ||
				!name.includes('/.bin/')
			)
				throw new Error('linked input');
			hash.update(JSON.stringify([name, 'link', target]));

			return;
		}
		if (stat.isDirectory()) {
			hash.update(JSON.stringify([name, 'directory']));
			for (const file of readdirSync(path).sort())
				visit(join(path, file));

			return;
		}
		if (!stat.isFile()) throw new Error('non-file input');
		hash.update(JSON.stringify([name, stat.mode, stat.size]));
		appendFile(path, stat.size, buffer, hash);
	};
	visit(root);

	return hash.digest('hex');
};

type Options = {
	aotAllowCodeFromDisk?: boolean;
	key: string;
	outfile: string;
	dist: string;
	entry: string;
	config?: string;
	compiler: string;
};
const fingerprint = (value: unknown) =>
	createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Concurrent page builders can finish in either order. Stabilize the actual
// manifest before bundling, prerendering and embedding, not just its digest.
export const orderAotManifest = (dist: string) => {
	const file = join(dist, 'manifest.json');
	if (!existsSync(file)) return;
	const manifest: Record<string, unknown> = JSON.parse(
		readFileSync(file, 'utf8')
	);
	const ordered = Object.fromEntries(
		Object.keys(manifest)
			.sort()
			.map((name) => [name, manifest[name]])
	);
	writeFileSync(file, JSON.stringify(ordered, null, '\t'));
};

// Only timed revalidation reads these timestamps. Remove them before payload
// generation so the signed bytes are exactly the bytes the compiler embeds.
export const prepareAotPages = (
	dist: string,
	pages: Iterable<string>,
	revalidate?: number
) => {
	if (revalidate) return;
	const root = resolve(dist, '_prerendered');
	for (const page of pages) {
		if (page.endsWith('.html') && isInsideDirectory(root, resolve(page)))
			rmSync(page.replace(/\.html$/, '.meta'), { force: true });
	}
};

export const startAotReuse = (options: Options) => {
	const root = process.cwd();
	const { outfile, dist, compiler } = options;
	const keyPath = realpathSync(options.key);
	if (isInsideDirectory(root, keyPath) || isInsideDirectory(dist, keyPath))
		throw new Error('use a dedicated Ed25519 key outside the project');
	const key = createPrivateKey(readFileSync(keyPath));
	if (key.asymmetricKeyType !== 'ed25519')
		throw new Error('expected Ed25519 key');
	const publicKey = createPublicKey(key);
	for (const path of [
		compiler,
		options.entry,
		options.config ?? compiler,
		dist
	]) {
		if (!isInsideDirectory(root, resolve(path)))
			throw new Error('external input');
	}
	if (dist === root || isInsideDirectory(dist, outfile))
		throw new Error('overlapping output paths');
	const files = [outfile, `${outfile}.aot`, `${outfile}.aot.json`];
	const receipt = `${outfile}.aot.receipt.sig`;
	const skip = new Set([
		...files,
		receipt,
		dist,
		join(root, '.git'),
		join(root, '.absolutejs'),
		join(root, 'sourcemaps')
	]);
	const source = () => tree(root, skip);
	const before = source();
	const environment = () =>
		fingerprint(
			Object.keys(process.env)
				.sort()
				.map((name) => [name, process.env[name]])
		);
	const initial = environment();

	return async (
		entrypoint: string,
		payload: string,
		defines: unknown,
		native: string[]
	) => {
		for (const file of native)
			if (!isInsideDirectory(root, realpathSync(file)))
				throw new Error('external native asset');
		// Observe actual Bun file loads, including transitive native and package
		// imports. External files and excluded transient state must never be signed.
		let untracked = false;
		const observer: BunPlugin = {
			name: 'absolute-aot-local-inputs',
			setup(builder) {
				builder.onLoad({ filter: /.*/ }, ({ path }) => {
					if (isInsideDirectory(payload, path)) return undefined;
					if (
						!isInsideDirectory(root, path) ||
						files.includes(path) ||
						path === receipt ||
						isInsideDirectory(join(root, '.git'), path) ||
						isInsideDirectory(join(root, '.absolutejs'), path)
					)
						untracked = true;

					return undefined;
				});
			}
		};
		const snapshot = async () => {
			if (before !== source()) throw new Error('sources changed');
			const text = readFileSync(entrypoint, 'utf8')
				.replace(
					/^const RUNTIME_BUILD_ID = "[^"\n]+";$/m,
					'const RUNTIME_BUILD_ID = "<extraction-id>";'
				)
				.replaceAll(JSON.stringify(payload).slice(1, -1), '<payload>');
			const generated = tree(
				root,
				new Set([
					...files,
					receipt,
					entrypoint,
					join(root, '.git'),
					join(root, 'node_modules'),
					...['cache', 'compile-cache', 'build.lock'].map((name) =>
						join(root, '.absolutejs', name)
					)
				])
			);

			return fingerprint([
				domain,
				root,
				options,
				initial,
				environment(),
				process.platform,
				process.arch,
				process.execPath,
				Bun.version,
				Bun.revision,
				await digest(process.execPath),
				process.execArgv,
				before,
				generated,
				text,
				tree(payload, new Set()),
				defines,
				native
			]);
		};
		const inputs = await snapshot();
		const message = (hashes: string[]) =>
			Buffer.from(JSON.stringify([domain, inputs, ...hashes]));
		const hit = async () => {
			try {
				if (
					!lstatSync(receipt).isFile() ||
					files.some((file) => !lstatSync(file).isFile())
				)
					return false;
				if (
					process.platform !== 'win32' &&
					!(lstatSync(outfile).mode & ownerExecute)
				)
					return false;
				const signature = readFileSync(receipt, 'utf8');
				if (!/^[A-Za-z0-9+/]{86}==\n$/.test(signature)) return false;
				const hashes = await Promise.all(files.map(digest));

				return (
					verify(
						null,
						message(hashes),
						publicKey,
						Buffer.from(signature, 'base64')
					) && inputs === (await snapshot())
				);
			} catch {
				return false;
			}
		};
		const record = async (hashes: string[]) => {
			if (untracked) throw new Error('untracked input');
			if (inputs !== (await snapshot()))
				throw new Error('inputs changed while compiling');
			const temporary = join(
				dirname(receipt),
				`.aot-receipt-${crypto.randomUUID()}`
			);
			try {
				writeFileSync(
					temporary,
					`${sign(null, message(hashes), key).toString('base64')}\n`,
					{ flag: 'wx', mode: 0o600 }
				);
				renameSync(temporary, receipt);
			} finally {
				rmSync(temporary, { force: true });
			}
		};

		return { hit, observer, record };
	};
};
