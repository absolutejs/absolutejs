import { describe, expect, test } from 'bun:test';
import {
	collectEntryStyles,
	importGraphOf
} from '../../../src/build/reactServerStyles';

const graph = (edges: Record<string, string[]>) =>
	new Map(Object.entries(edges));

describe('React Server Components stylesheets', () => {
	test('a metafile graph is made absolute and drops external imports', () => {
		const result = importGraphOf(
			{
				'app/layout.tsx': {
					imports: [
						{ path: 'app/globals.css' },
						{ external: true, path: 'react' }
					]
				}
			},
			'/project'
		);
		expect([...result]).toEqual([
			['/project/app/layout.tsx', ['/project/app/globals.css']]
		]);
	});

	test('stylesheets come in import order, a shared one once', () => {
		const server = graph({
			'/entry.ts': ['/layout.tsx', '/page.tsx'],
			'/layout.tsx': ['/globals.css', '/nav.tsx'],
			'/nav.tsx': ['/nav.module.css', '/globals.css'],
			'/page.tsx': ['/page.module.css', '/nav.tsx']
		});
		expect(
			collectEntryStyles('/entry.ts', server, new Map(), new Set())
		).toEqual(['/globals.css', '/nav.module.css', '/page.module.css']);
	});

	test('a client module is followed through the client graph', () => {
		const server = graph({
			// The react-server pass only sees the client reference.
			'/Counter.tsx': ['/flight-server.js'],
			'/entry.ts': ['/page.tsx'],
			'/page.tsx': ['/Counter.tsx', '/page.css']
		});
		const client = graph({
			'/Button.tsx': ['/button.scss'],
			'/Counter.tsx': ['/Counter.module.css', '/Button.tsx']
		});
		expect(
			collectEntryStyles(
				'/entry.ts',
				server,
				client,
				new Set(['/Counter.tsx'])
			)
		).toEqual(['/Counter.module.css', '/button.scss', '/page.css']);
	});

	test("a stylesheet's own imports are left to its asset", () => {
		const server = graph({
			'/entry.ts': ['/globals.css'],
			'/globals.css': ['/reset.css']
		});
		expect(
			collectEntryStyles('/entry.ts', server, new Map(), new Set())
		).toEqual(['/globals.css']);
	});

	test('an import cycle ends', () => {
		const server = graph({
			'/a.tsx': ['/b.tsx', '/a.css'],
			'/b.tsx': ['/a.tsx', '/b.css']
		});
		expect(
			collectEntryStyles('/a.tsx', server, new Map(), new Set())
		).toEqual(['/b.css', '/a.css']);
	});
});
