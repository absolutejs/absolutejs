import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateManifest } from '../../../src/build/generateManifest';
import { sharedEntryStyles } from '../../../src/build/sharedEntryStyles';

describe('a stylesheet two pages share', () => {
	test('both pages get it, not only the one Bun named it after', async () => {
		const root = mkdtempSync(join(tmpdir(), 'shared-styles-'));
		try {
			const indexes = join(root, 'react/indexes');
			mkdirSync(indexes, { recursive: true });
			writeFileSync(join(root, 'app.css'), 'label { display: flex; }\n');
			writeFileSync(
				join(root, 'app.js'),
				'import "./app.css";\nexport const app = 1;\n'
			);
			for (const name of ['One', 'Two'])
				writeFileSync(
					join(indexes, `${name}.js`),
					`import { app } from "../../app.js";\nconsole.log("${name}", app);\n`
				);
			const outdir = join(root, 'build');
			const result = await Bun.build({
				entrypoints: [join(indexes, 'One.js'), join(indexes, 'Two.js')],
				metafile: true,
				naming: '[dir]/[name].[hash].[ext]',
				outdir,
				root,
				splitting: true,
				target: 'browser'
			});
			const byFileName = generateManifest(result.outputs, outdir);
			const shared = sharedEntryStyles(result.metafile);

			// Bun writes the stylesheet once, named after the first page.
			expect(byFileName.TwoBundledCSS).toBeUndefined();
			expect(shared.OneBundledCSS).toBe(byFileName.OneBundledCSS);
			expect(shared.TwoBundledCSS).toBe(byFileName.OneBundledCSS);
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});
});
