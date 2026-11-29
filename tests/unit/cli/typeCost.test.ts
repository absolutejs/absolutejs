import { describe, expect, test } from 'bun:test';
import { typeCostChecks } from '../../../src/cli/scripts/doctor';
import {
	declarationSources,
	packageOf,
	type TypeCostReport
} from '../../../src/cli/typeCost';

/* doctor --types: where a program's declarations come from, which packages
 * are installed twice, and what the report says about it. */

describe('declarations by package', () => {
	test('a scoped or plain package, from its last node_modules', () => {
		expect(packageOf('/app/node_modules/stripe/types/index.d.ts')).toEqual({
			name: 'stripe',
			root: '/app/node_modules/stripe'
		});
		expect(
			packageOf(
				'/app/node_modules/@absolutejs/commerce-stripe/node_modules/stripe/types/a.d.ts'
			)
		).toEqual({
			name: 'stripe',
			root: '/app/node_modules/@absolutejs/commerce-stripe/node_modules/stripe'
		});
		expect(
			packageOf('/app/node_modules/@types/react/index.d.ts')?.name
		).toBe('@types/react');
		expect(packageOf('/app/src/server.ts')).toBeNull();
		expect(packageOf('/app/node_modules/.bin/tsc')).toBeNull();
	});

	test('a package installed twice is a duplicate; a small second copy is not named', () => {
		const { duplicates, packages } = declarationSources([
			{
				lines: 120_000,
				path: '/app/node_modules/stripe/types/index.d.ts'
			},
			{
				lines: 110_000,
				path: '/app/node_modules/adapter/node_modules/stripe/types/index.d.ts'
			},
			{ lines: 300, path: '/app/node_modules/tiny/index.d.ts' },
			{
				lines: 300,
				path: '/app/node_modules/other/node_modules/tiny/index.d.ts'
			},
			{ lines: 50, path: '/app/src/server.ts' }
		]);

		expect(
			duplicates.map(({ copies, lines, name }) => ({
				copies: copies.length,
				lines,
				name
			}))
		).toEqual([{ copies: 2, lines: 230_000, name: 'stripe' }]);
		expect(packages.map(({ name }) => name)).toEqual(['stripe', 'tiny']);
	});
});

const GB = 1024 * 1024 * 1024;
const report = (overrides: Partial<TypeCostReport>): TypeCostReport => ({
	checkMs: 5000,
	declarationLines: 100_000,
	duplicates: [],
	edenClients: [],
	files: 900,
	instantiations: 400_000,
	memoryBytes: 0.5 * GB,
	packages: [],
	projectLines: 20_000,
	slowestFiles: [{ file: 'src/a.ts', milliseconds: 300 }],
	types: 90_000,
	...overrides
});
const statusOf = (checks: ReturnType<typeof typeCostChecks>, label: string) =>
	checks.find((entry) => entry.label === label);

describe('what doctor --types reports', () => {
	test('a small project is all good', () => {
		const checks = typeCostChecks(report({}));

		expect(checks.every(({ status }) => status === 'ok')).toBe(true);
	});

	test('memory over budget says lint runs out of memory; time over budget says it is slow', () => {
		const heavy = statusOf(
			typeCostChecks(report({ memoryBytes: 2 * GB })),
			'Type cost'
		);
		const slow = statusOf(
			typeCostChecks(report({ checkMs: 30_000 })),
			'Type cost'
		);

		expect(heavy?.status).toBe('warn');
		expect(heavy?.detail).toContain('runs out of memory');
		expect(slow?.status).toBe('warn');
		expect(slow?.detail).not.toContain('runs out of memory');
		expect(slow?.detail).toContain('waits on this check');
	});

	test('a wide Eden client is named with its endpoints; sub-app clients are not', () => {
		const checks = typeCostChecks(
			report({
				edenClients: [
					{
						endpoints: 400,
						file: 'src/eden.ts',
						line: 6,
						typeName: 'Server'
					},
					{
						endpoints: 20,
						file: 'src/clients.ts',
						line: 3,
						typeName: 'typeof catalogRoutes'
					}
				]
			})
		);
		const eden = statusOf(checks, 'Eden clients');

		expect(eden?.status).toBe('warn');
		expect(eden?.detail).toContain(
			'src/eden.ts:6 treaty<Server> spans 400 endpoints'
		);
		expect(eden?.detail).not.toContain('src/clients.ts');
	});

	test('a duplicate is named with its versions', () => {
		const duplicate = statusOf(
			typeCostChecks(
				report({
					duplicates: [
						{
							copies: [
								{
									path: '/app/node_modules/stripe',
									version: '22.6.2'
								},
								{
									path: '/app/node_modules/x/node_modules/stripe',
									version: '22.3.2'
								}
							],
							lines: 229_000,
							name: 'stripe'
						}
					]
				})
			),
			'Duplicate typings'
		);

		expect(duplicate?.status).toBe('warn');
		expect(duplicate?.detail).toContain(
			'stripe is loaded 2 times (229k lines: 22.6.2, 22.3.2)'
		);
	});
});
