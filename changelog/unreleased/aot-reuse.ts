import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Use --aot-reuse-key with a dedicated external Ed25519 key in a trusted, self-contained project. The compiler regenerates assets and verifies the complete local pair before skipping both native builds.',
	kind: 'added',
	summary: 'Opt into signed local reuse of unchanged AOT builds'
};
