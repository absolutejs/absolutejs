import { execFileSync } from 'node:child_process';
import {
	createHash,
	createPublicKey,
	sign,
	verify,
	type KeyObject
} from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { verifyCommandProof } from '../src/cli/scripts/commandProof';
import { readEd25519PrivateKey } from '../src/cli/scripts/proofCore';
import { name, version } from '../package.json';

const git = (...args: string[]) =>
	execFileSync('git', args, { encoding: 'utf8' }).trim();
const digest = (data: Uint8Array) =>
	createHash('sha256').update(data).digest('hex');

export const packageContext = (tag: string) => ({
	arch: process.arch,
	bun: Bun.version,
	bunRevision: Bun.revision,
	commit: git('rev-parse', 'HEAD'),
	contract: 'absolutejs/npm-package/v1',
	environment: 'npm-publish',
	name,
	platform: process.platform,
	registry: 'https://registry.npmjs.org',
	repository: 'absolutejs/absolutejs',
	tag,
	tree: git('rev-parse', 'HEAD^{tree}'),
	version
});

type Context = ReturnType<typeof packageContext>;
type Diagnostics = { logSha256: string; proofSha256: string };
const payload = (
	context: Context,
	bytes: Uint8Array,
	diagnostics: Diagnostics
) =>
	JSON.stringify({
		...context,
		archiveSha256: digest(bytes),
		logSha256: diagnostics.logSha256,
		proofSha256: diagnostics.proofSha256
	});

export const signPackage = (
	context: Context,
	bytes: Uint8Array,
	diagnostics: Diagnostics,
	key: KeyObject
) => {
	const statement = payload(context, bytes, diagnostics);

	return {
		archiveSignature: sign(null, bytes, key).toString('base64'),
		signature: sign(null, Buffer.from(statement), key).toString('base64'),
		statement
	};
};

export const verifyPackage = (
	context: Context,
	bytes: Uint8Array,
	receipt: ReturnType<typeof signPackage>,
	key: KeyObject
) => {
	if (
		key.asymmetricKeyType !== 'ed25519' ||
		!verify(
			null,
			Buffer.from(receipt.statement),
			key,
			Buffer.from(receipt.signature, 'base64')
		) ||
		!verify(
			null,
			bytes,
			key,
			Buffer.from(receipt.archiveSignature, 'base64')
		)
	)
		throw new Error('Invalid release signature or package bytes');
	const diagnostics: Diagnostics = JSON.parse(receipt.statement);
	const hash = /^[a-f0-9]{64}$/;
	if (
		!hash.test(diagnostics.logSha256) ||
		!hash.test(diagnostics.proofSha256) ||
		receipt.statement !== payload(context, bytes, diagnostics)
	)
		throw new Error('Signed release context or archive digest differs');
};

const main = () => {
	const [action, tag, file, note, keyFile] = process.argv.slice(2);
	if (!tag || !file || !note)
		throw new Error('Expected sign|verify TAG ARCHIVE NOTE [KEY]');
	const context = packageContext(tag);
	const bytes = readFileSync(file);
	if (action === 'verify') {
		const pem = process.env.ABSOLUTE_PACKAGE_PUBLIC_KEY;
		if (!pem) throw new Error('Missing trusted package public key');
		verifyPackage(
			context,
			bytes,
			JSON.parse(readFileSync(note, 'utf8')),
			createPublicKey(pem)
		);
		console.log('Verified signed package', context.commit, digest(bytes));

		return;
	}
	if (action !== 'sign' || !keyFile)
		throw new Error('Expected sign with a private key');
	const key = readEd25519PrivateKey(process.cwd(), keyFile, 'package');
	const pub = createPublicKey(key);
	const dir = `.git/local-receipts/${context.commit}`;
	const proofLocation = `${dir}/check.json`;
	const publicFile = `${dir}/public.pem`;
	writeFileSync(publicFile, pub.export({ format: 'pem', type: 'spki' }));
	const proof = verifyCommandProof(
		['bash', 'scripts/testReproduciblePackage.sh', file],
		publicFile,
		{ proofLocation }
	);
	if (!proof.valid) throw new Error(proof.reason);
	if (proof.proof.sourceTree !== context.tree)
		throw new Error('Commit all source changes before signing');
	const log = readFileSync(`${dir}/checks.log`);
	if (!log.includes(`${digest(bytes)}  ${file}\n`))
		throw new Error('Checked archive digest missing');
	const receipt = signPackage(
		context,
		bytes,
		{
			logSha256: digest(log),
			proofSha256: digest(readFileSync(proofLocation))
		},
		key
	);
	verifyPackage(context, bytes, receipt, pub);
	writeFileSync(note, `${JSON.stringify(receipt)}\n`);
};
if (import.meta.main) main();
