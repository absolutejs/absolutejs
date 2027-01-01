import { afterEach, describe, expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { MobileConfig } from '../../../types/build';
import { beginAbsoluteMobileBuild } from '../../../src/mobile/buildCapture';
import {
	AbsoluteMobileRequirementsError,
	checkAbsoluteMobileRequirements
} from '../../../src/mobile/requirements';

const roots: string[] = [];
const CAPACITOR_DEVICES = 'node_modules/@absolutejs/devices-capacitor';
const REPOSITORY = join(import.meta.dir, '../../..');

afterEach(async () => {
	await Promise.all(
		roots
			.splice(0)
			.map((root) => rm(root, { force: true, recursive: true }))
	);
});

const mobile = {
	appId: 'com.example.requirements',
	appName: 'Requirements',
	platforms: ['ios', 'android'],
	server: { productionOrigin: 'https://app.example.com' }
} satisfies MobileConfig;

const SERVER = `import { Elysia } from 'elysia';
import { handleHTMLPageRequest } from '@absolutejs/absolute';
export const server = new Elysia().get('/', () => handleHTMLPageRequest('/x.html'));
`;

const project = async (
	dependencies: Record<string, string> = {},
	server = SERVER
) => {
	const root = await mkdtemp(join(tmpdir(), 'absolute-requirements-'));
	roots.push(root);
	const devices = join(root, CAPACITOR_DEVICES, 'package.json');
	await mkdir(dirname(devices), { recursive: true });
	await cp(join(REPOSITORY, CAPACITOR_DEVICES, 'package.json'), devices);
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({ dependencies })
	);
	await writeFile(join(root, 'server.ts'), server);

	return root;
};

const check = (projectRoot: string, config: MobileConfig = mobile) => {
	const { report } = checkAbsoluteMobileRequirements({
		entry: 'server.ts',
		mobile: config,
		projectRoot
	});

	return {
		report,
		unmet: report.requirements
			.filter(({ status }) => status === 'unmet')
			.map(({ id }) => id)
	};
};

describe('mobile build requirements', () => {
	test('reports every unmet requirement at once, each with its fix', async () => {
		const root = await project({ '@absolutejs/auth': '1.0.0' });
		const { report, unmet } = check(root, {
			...mobile,
			deepLinks: { hosts: ['links.example.com'] },
			entry: '/missing'
		});

		expect(report.ready).toBe(false);
		expect(unmet).toEqual([
			'entry-route',
			'capability-packages',
			'native-auth.oidc',
			'deep-links.apple',
			'deep-links.android'
		]);
		for (const { fix, status } of report.requirements)
			expect(Boolean(fix)).toBe(status !== 'met');
		const packages = report.requirements.find(
			({ id }) => id === 'capability-packages'
		);
		expect(packages?.packages).toContainEqual(
			expect.stringMatching(/^@capacitor\/keyboard@\d+\.\d+\.\d+$/u)
		);
	});

	test('asks for no deep-link identity when deep links are not configured', async () => {
		const root = await project();

		expect(check(root).unmet).toEqual(['capability-packages']);
		expect(
			check(root, { ...mobile, deepLinks: { scheme: 'example' } }).unmet
		).toEqual(['capability-packages']);
	});

	test('reports an invalid config instead of throwing', async () => {
		const { report } = check(await project(), { ...mobile, appId: 'no' });

		expect(report.requirements).toHaveLength(1);
		expect(report.requirements[0]).toMatchObject({
			id: 'config',
			status: 'unmet'
		});
	});

	test('reports a server entry that exports nothing', async () => {
		const root = await project({}, 'export const unrelated = 1;');

		expect(check(root).unmet).toContain('server-entry');
	});

	test('stops a build with one error that names them all', async () => {
		const projectRoot = await project({ '@absolutejs/auth': '1.0.0' });
		const begin = () =>
			beginAbsoluteMobileBuild({
				entry: 'server.ts',
				mobile,
				projectRoot
			});

		expect(begin).toThrow(AbsoluteMobileRequirementsError);
		expect(begin).toThrow(/capability-packages[\s\S]+native-auth\.oidc/u);
	});
});
