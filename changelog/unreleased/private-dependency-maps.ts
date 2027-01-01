import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'JIT builds can move external dependency maps into a private archive with an Ed25519 signature covering the executable and archive hashes. Use absolute resolve-stack to verify the pair and map generated stack frames offline. Default builds keep their maps.',
	kind: 'added',
	summary: 'Sign and resolve private JIT dependency maps'
};
