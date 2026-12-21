import { generateKeyPairSync } from 'node:crypto';
import { expect, test } from 'bun:test';
import {
	packageContext,
	signPackage,
	verifyPackage
} from '../../../scripts/packageReceipt';

const keys = generateKeyPairSync('ed25519');
const archive = Buffer.from('fixture archive');
const context = packageContext('beta');
const diagnostics: Parameters<typeof signPackage>[2] = {
	logSha256: 'a'.repeat(64),
	proofSha256: 'b'.repeat(64)
};
const receipt = signPackage(context, archive, diagnostics, keys.privateKey);

test('package verification binds the exact archive and independently trusted key', () => {
	verifyPackage(context, archive, receipt, keys.publicKey);
	expect(() =>
		verifyPackage(
			context,
			Buffer.from('different'),
			receipt,
			keys.publicKey
		)
	).toThrow();
	expect(() =>
		verifyPackage(
			context,
			archive,
			receipt,
			generateKeyPairSync('ed25519').publicKey
		)
	).toThrow();
	for (const field of [
		'signature',
		'archiveSignature',
		'statement'
	] as const) {
		expect(() =>
			verifyPackage(
				context,
				archive,
				{ ...receipt, [field]: 'changed' },
				keys.publicKey
			)
		).toThrow();
	}
});

test('a valid signature cannot be reused for another release context', () => {
	for (const field of Object.keys(context)) {
		expect(() =>
			verifyPackage(
				{ ...context, [field]: 'other' },
				archive,
				receipt,
				keys.publicKey
			)
		).toThrow();
	}
	const incomplete = signPackage(
		context,
		archive,
		{ ...diagnostics, proofSha256: '' },
		keys.privateKey
	);
	expect(() =>
		verifyPackage(context, archive, incomplete, keys.publicKey)
	).toThrow();
});
