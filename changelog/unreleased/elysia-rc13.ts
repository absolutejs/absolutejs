import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'Development, packed template checks and the Next.js migration fallback now use Elysia 2.0.0-rc.13. The existing Elysia 2 peer range stays available.',
	kind: 'changed',
	summary: 'Update Elysia 2 to rc.13'
};
