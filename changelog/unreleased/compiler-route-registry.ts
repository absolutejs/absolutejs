import type { Change } from '@absolutejs/changelog';
import type * as Api from '../../src/index';

export const change: Change<typeof Api> = {
	detail: 'With Elysia AOT capture enabled, ABSOLUTE_BUILD_TRACE=1 reports file route matches, missing and ambiguous registrations, unverified actions and opaque middleware. The generated declarations for insertedScriptAttributes and scriptAttributes reorder the referrerpolicy union. The accepted values are unchanged.',
	kind: 'added',
	summary:
		'Report file route and Elysia registration matches in the private build journal',
	symbols: ['insertedScriptAttributes', 'scriptAttributes']
};
