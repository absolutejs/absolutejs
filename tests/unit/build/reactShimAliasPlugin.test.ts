import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReactShimAliasPlugin } from '../../../src/build/reactShimAliasPlugin';

/* rehackt's shape: React's exports added with Object.assign, which Bun's
   bundler can't see, so `React.createContext` compiled to `undefined`. */
const project = () => {
	const root = mkdtempSync(join(tmpdir(), 'react-shim-'));
	mkdirSync(join(root, 'node_modules/rehackt'), { recursive: true });
	writeFileSync(
		join(root, 'node_modules/rehackt/package.json'),
		JSON.stringify({ main: 'index.js', name: 'rehackt' })
	);
	writeFileSync(
		join(root, 'node_modules/rehackt/index.js'),
		'if (0) { module.exports = require("react"); }\nObject.assign(module.exports, require("react"));\n'
	);
	writeFileSync(
		join(root, 'entry.ts'),
		'import * as React from "rehackt";\nexport const ok = typeof React.createContext;\n'
	);

	return root;
};

describe('react shim alias', () => {
	test('`rehackt` resolves to react, so its namespace has createContext', async () => {
		const root = project();
		try {
			const result = await Bun.build({
				entrypoints: [join(root, 'entry.ts')],
				plugins: [createReactShimAliasPlugin()],
				target: 'bun'
			});
			const text = await result.outputs[0]?.text();
			expect(text).not.toContain('rehackt/index.js');
			expect(text).toContain('createContext');
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});

	test('a build that keeps react external keeps it external through the alias', async () => {
		const root = project();
		// A React the bundler could inline, as the alias's absolute path did.
		mkdirSync(join(root, 'node_modules/react'), { recursive: true });
		writeFileSync(
			join(root, 'node_modules/react/package.json'),
			JSON.stringify({ main: 'index.js', name: 'react' })
		);
		writeFileSync(
			join(root, 'node_modules/react/index.js'),
			'exports.createContext = function inlinedReactCopy() {};\n'
		);
		try {
			const result = await Bun.build({
				entrypoints: [join(root, 'entry.ts')],
				external: ['react'],
				format: 'esm',
				plugins: [createReactShimAliasPlugin()],
				target: 'browser'
			});
			const text = (await result.outputs[0]?.text()) ?? '';
			expect(text).toContain('from "react"');
			expect(text).not.toContain('inlinedReactCopy');
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});
});
