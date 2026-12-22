import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { setAngularChangeDetection } from '../../../src/angular/zoneRuntime';
import { generateIslandEntryPoints } from '../../../src/build/islandEntries';

/* `angular.changeDetection: 'zone'`: an Angular island's entry imports
 * zone.js before anything else, so the island runs with zone change
 * detection on any page; other frameworks' entries never do. */

const generateEntries = async (mode: 'zone' | 'zoneless') => {
	setAngularChangeDetection(mode);
	const root = mkdtempSync(join(tmpdir(), 'absolute-island-zone-'));
	const angularSource = join(root, 'badge.ts');
	const reactSource = join(root, 'Card.tsx');
	writeFileSync(angularSource, 'export class Badge {}\n');
	writeFileSync(reactSource, 'export const Card = () => null;\n');
	try {
		const { entries } = await generateIslandEntryPoints({
			buildInfo: {
				definitions: [
					{
						buildReference: {
							export: 'Badge',
							source: angularSource
						},
						component: 'Badge',
						framework: 'angular'
					},
					{
						buildReference: { export: 'Card', source: reactSource },
						component: 'Card',
						framework: 'react'
					}
				],
				hasNamedExport: true,
				registry: {},
				resolvedRegistryPath: join(root, 'registry.ts')
			},
			buildPath: root,
			clientPathMaps: {
				angular: new Map([[angularSource, join(root, 'badge.js')]])
			}
		});

		return Object.fromEntries(
			entries.map(({ entryPath, framework }) => [
				framework,
				readFileSync(entryPath, 'utf8')
			])
		);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
};

afterEach(() => {
	setAngularChangeDetection(undefined);
});

describe('island entries in Angular zone mode', () => {
	test('an Angular island imports zone.js first', async () => {
		const sources = await generateEntries('zone');

		expect(sources.angular?.startsWith(`import 'zone.js';\n`)).toBe(true);
		expect(sources.react).not.toContain('zone.js');
	});

	test('zoneless, no island imports zone.js', async () => {
		const sources = await generateEntries('zoneless');

		expect(sources.angular).not.toContain('zone.js');
		expect(sources.react).not.toContain('zone.js');
	});
});
