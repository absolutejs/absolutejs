import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { startDevServer, type DevServer } from '../../../helpers/devServer';
import { mutateFile, restoreAllFiles } from '../../../helpers/file';
import { connectHMR, type HMRClient } from '../../../helpers/ws';

const PROJECT_ROOT = resolve(import.meta.dir, '..', '..', '..', '..');
const STYLESHEET = resolve(
	PROJECT_ROOT,
	'example/styles/indexes/react-example.css'
);
const LINK = /href="([^"]*react-example\.[a-z0-9]{8}\.css)"/;

let server: DevServer;
let client: HMRClient;

afterEach(() => {
	restoreAllFiles();
});

afterAll(async () => {
	client?.close();
	await server?.kill();
});

/* A page rendered just before a stylesheet rebuild (a reload during an
 * edit) asks for the stylesheet by its previous hash, and so does every page
 * of a server that captured `asset(manifest, 'XCSS')` once at startup. The
 * rebuild removed that file, and a 404 left the whole page unstyled. The dev
 * server answers an old stylesheet hash with the current build of it, under
 * the old name: a redirect is not enough, because a proxy in front of the dev
 * server may refuse to pass one on (Studio's preview answers it with a 502,
 * and the page rendered unstyled until the dev server restarted). */
describe('a stylesheet asked for by a hash a rebuild replaced', () => {
	test('is served as the current build, without a redirect', async () => {
		server = await startDevServer();
		const before = await (await fetch(`${server.baseUrl}/react`)).text();
		const oldHref = before.match(LINK)?.[1];
		expect(oldHref).toBeTruthy();
		client = await connectHMR(server.port);
		await client.waitFor('manifest');
		await client.waitFor('connected');
		client.drain();

		const edit = async (probe: string) => {
			client.drain();
			mutateFile(
				STYLESHEET,
				(css) => `${css}\n.${probe} { color: rebeccapurple; }\n`
			);
			await client.waitFor('style-update', 30_000);
		};
		const fetchOld = async () => {
			const response = await fetch(
				new URL(oldHref ?? '', server.baseUrl),
				{
					redirect: 'manual'
				}
			);

			return {
				body: await response.text(),
				status: response.status,
				type: response.headers.get('content-type')
			};
		};

		await edit('stale-hash-probe');
		const after = await (await fetch(`${server.baseUrl}/react`)).text();
		const newHref = after.match(LINK)?.[1];
		expect(newHref).toBeTruthy();
		expect(newHref).not.toBe(oldHref);

		const stale = await fetchOld();
		expect(stale.status).toBe(200);
		expect(stale.type).toContain('text/css');
		expect(stale.body).toContain('stale-hash-probe');

		// A second edit: the boot hash follows the newest build, not the
		// first one it was answered with.
		await edit('second-stale-hash-probe');
		const second = await fetchOld();
		expect(second.status).toBe(200);
		expect(second.body).toContain('second-stale-hash-probe');
	}, 90_000);
});
