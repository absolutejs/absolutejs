import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'When compile.elysiaAot is enabled, generating pages without an explicit static configuration no longer makes Elysia recompile routes at startup.',
	kind: 'fixed',
	summary: 'Keep captured Elysia handlers when compilation pre-renders pages'
};
