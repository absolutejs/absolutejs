import { describe, expect, test } from 'bun:test';
import { relative } from 'node:path';
import {
	detectFramework,
	getWatchPaths,
	shouldIgnorePath
} from '../../../src/dev/pathUtils';
import type { ResolvedBuildPaths } from '../../../src/dev/configResolver';

const makePaths = (
	overrides?: Partial<ResolvedBuildPaths>
): ResolvedBuildPaths => ({
	angularDir: '/project/example/angular',
	assetsDir: '/project/example/assets',
	buildDir: '/project/build',
	emberDir: '/project/example/ember',
	htmlDir: '/project/example/html',
	htmxDir: '/project/example/htmx',
	mobileBundleDir: undefined,
	mobileNativeDir: undefined,
	publicDir: undefined,
	reactDir: '/project/example/react',
	stylesDir: '/project/example/styles',
	svelteDir: '/project/example/svelte',
	vueDir: '/project/example/vue',
	...overrides
});

describe('detectFramework', () => {
	test('detects react from resolved paths', () => {
		expect(
			detectFramework('/project/example/react/pages/App.tsx', makePaths())
		).toBe('react');
	});

	test('detects svelte from resolved paths', () => {
		expect(
			detectFramework(
				'/project/example/svelte/pages/Page.svelte',
				makePaths()
			)
		).toBe('svelte');
	});

	test('detects vue from resolved paths', () => {
		expect(
			detectFramework('/project/example/vue/pages/Page.vue', makePaths())
		).toBe('vue');
	});

	test('detects angular from resolved paths', () => {
		expect(
			detectFramework(
				'/project/example/angular/pages/app.ts',
				makePaths()
			)
		).toBe('angular');
	});

	test('detects html from resolved paths', () => {
		expect(
			detectFramework(
				'/project/example/html/pages/index.html',
				makePaths()
			)
		).toBe('html');
	});

	test('detects htmx from resolved paths', () => {
		expect(
			detectFramework(
				'/project/example/htmx/pages/page.html',
				makePaths()
			)
		).toBe('htmx');
	});

	test('detects styles directory', () => {
		expect(
			detectFramework('/project/example/styles/main.css', makePaths())
		).toBe('styles');
	});

	test('detects assets directory', () => {
		expect(
			detectFramework('/project/example/assets/logo.png', makePaths())
		).toBe('assets');
	});

	test('falls back to extension-based detection without resolved paths', () => {
		expect(detectFramework('/some/path/file.tsx')).toBe('react');
		expect(detectFramework('/some/path/file.svelte')).toBe('svelte');
		expect(detectFramework('/some/path/file.vue')).toBe('vue');
		expect(detectFramework('/some/path/file.html')).toBe('html');
	});

	test('falls back to path heuristics without resolved paths', () => {
		expect(detectFramework('/app/react/pages/App.tsx')).toBe('react');
		expect(detectFramework('/app/svelte/pages/Page.svelte')).toBe('svelte');
		expect(detectFramework('/app/vue/pages/Page.vue')).toBe('vue');
	});

	test('returns ignored for build and generated paths', () => {
		expect(
			detectFramework('/project/example/react/build/out.js', makePaths())
		).toBe('ignored');
		expect(
			detectFramework(
				'/project/example/react/generated/indexes/out.js',
				makePaths()
			)
		).toBe('ignored');
	});

	test('returns unknown for unrecognized files', () => {
		expect(detectFramework('/random/path/file.rs')).toBe('unknown');
	});

	test('server code in a project whose path names a framework is not that framework', () => {
		const paths = makePaths({
			angularDir: '/work/vue-angular-app/src/frontend/angular',
			emberDir: undefined
		});
		expect(
			detectFramework('/work/vue-angular-app/src/backend/api.ts', paths)
		).toBe('unknown');
		expect(
			detectFramework(
				'/work/vue-angular-app/src/backend/api.ts',
				makePaths({ angularDir: undefined, emberDir: undefined })
			)
		).toBe('unknown');
		expect(
			detectFramework('/work/member-portal/src/backend/api.ts', paths)
		).toBe('unknown');
		expect(
			detectFramework(
				'/work/vue-angular-app/src/frontend/angular/pages/home.ts',
				paths
			)
		).toBe('angular');
	});

	test('a framework directory owns only paths under it', () => {
		expect(
			detectFramework(
				'/project/example/angular-utils/format.ts',
				makePaths()
			)
		).toBe('unknown');
	});
});

describe('shouldIgnorePath', () => {
	test('ignores build directories', () => {
		expect(shouldIgnorePath('/project/build/output.js')).toBe(true);
	});

	test('ignores generated directories', () => {
		expect(
			shouldIgnorePath('/project/svelte/generated/server/out.js')
		).toBe(true);
	});

	test('ignores node_modules', () => {
		expect(shouldIgnorePath('/project/node_modules/react/index.js')).toBe(
			true
		);
	});

	test('ignores .git directory', () => {
		expect(shouldIgnorePath('/project/.git/HEAD')).toBe(true);
	});

	test('ignores .log files', () => {
		expect(shouldIgnorePath('/project/debug.log')).toBe(true);
	});

	test('ignores .tmp files', () => {
		expect(shouldIgnorePath('/project/temp.tmp')).toBe(true);
	});

	test('ignores configured mobile native and bundle output trees', () => {
		const paths = makePaths({
			mobileBundleDir: '/project/mobile-web',
			mobileNativeDir: '/project/native-app'
		});
		expect(
			shouldIgnorePath(
				'/project/native-app/android/app/build.gradle',
				paths
			)
		).toBe(true);
		expect(shouldIgnorePath('/project/mobile-web/index.html', paths)).toBe(
			true
		);
		expect(
			shouldIgnorePath('/project/native-application/source.ts', paths)
		).toBe(false);
	});

	test('allows styles directory when configured', () => {
		const paths = makePaths({ stylesDir: '/project/example/styles' });
		expect(
			shouldIgnorePath('/project/example/styles/main.css', paths)
		).toBe(false);
	});

	test('allows source files', () => {
		expect(shouldIgnorePath('/project/src/index.ts')).toBe(false);
	});
});

describe('getWatchPaths', () => {
	test('returns paths for configured frameworks', () => {
		const paths = getWatchPaths({
			reactDirectory: 'example/react',
			svelteDirectory: 'example/svelte'
		});
		const joined = paths
			.map((path) => relative(process.cwd(), path))
			.join(' ');
		expect(joined).toContain('react');
		expect(joined).toContain('svelte');
	});

	test('watches entire react directory', () => {
		const paths = getWatchPaths({ reactDirectory: 'example/react' });
		expect(paths.some((p) => p.includes('react'))).toBe(true);
	});

	test('skips unconfigured frameworks', () => {
		const paths = getWatchPaths({ reactDirectory: 'example/react' });
		const joined = paths
			.map((path) => relative(process.cwd(), path))
			.join(' ');
		expect(joined).not.toContain('svelte');
		expect(joined).not.toContain('vue');
		expect(joined).not.toContain('angular');
	});

	test('includes assets directory when configured', () => {
		const paths = getWatchPaths({ assetsDirectory: 'example/assets' });
		expect(paths.some((p) => p.includes('assets'))).toBe(true);
	});
});

describe('browser test artifacts', () => {
	for (const directory of [
		'test-results',
		'playwright-report',
		'blob-report',
		'.playwright-mcp',
		'.playwright-artifacts-0'
	]) {
		test(`ignores ${directory} creation and contents on Unix and Windows`, () => {
			for (const suffix of [
				'',
				'/trace.zip',
				'/resources/frame.jpeg',
				'/index.html',
				'/snapshot.tmp'
			]) {
				const path = `/project/${directory}${suffix}`;
				expect(shouldIgnorePath(path, makePaths())).toBe(true);
				expect(
					shouldIgnorePath(path.replaceAll('/', '\\'), makePaths())
				).toBe(true);
				expect(detectFramework(path, makePaths())).toBe('ignored');
			}
		});
	}
	test('keeps actual test source, similarly named files, and application screenshots watchable', () => {
		for (const path of [
			'/project/e2e/chat.spec.ts',
			'/project/src/test-results.ts',
			'/project/test-results-source/view.vue',
			'/project/example/assets/screenshot.png'
		]) {
			expect(shouldIgnorePath(path, makePaths())).toBe(false);
		}
	});
});
