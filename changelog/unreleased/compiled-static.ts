import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Standalone servers keep extracted dependencies available for imports while skipping their HTTP route registration and precompressed asset discovery.',
	kind: 'fixed',
	summary: 'Keep compiled runtime dependencies off static routes'
};
