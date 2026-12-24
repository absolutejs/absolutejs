import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getAvailablePort } from '../../helpers/ports';

/* The AWS Lambda recipe (templates/container/Dockerfile, `--target lambda`):
 * an `absolute compile` executable behind AWS Lambda Web Adapter, run here
 * under AWS's Lambda Runtime Interface Emulator, which serves the Lambda
 * Runtime and Extensions APIs the way the service does. Requests go in as
 * Lambda Function URL events and come back as Lambda responses.
 *
 * The image is built from a Linux executable cross-compiled on this machine
 * rather than by the template's own build stage, which installs the
 * published package; the Lambda stage on top is the template's, checked
 * line for line below. Needs Docker and the network on first run (the
 * adapter image and the emulator binary). Skipped without Docker. */

const repoRoot = resolve(import.meta.dir, '..', '..', '..');
const CLI_ENTRY = join(repoRoot, 'src', 'cli', 'index.ts');
const FRAMEWORK = join(repoRoot, 'src', 'index.ts').replace(/\\/g, '/');
const TEMPLATE = join(repoRoot, 'templates', 'container', 'Dockerfile');

const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const RIE_ASSET =
	ARCH === 'arm64' ? 'aws-lambda-rie-arm64' : 'aws-lambda-rie-x86_64';
const RIE_URL = `https://github.com/aws/aws-lambda-runtime-interface-emulator/releases/download/v1.38/${RIE_ASSET}`;
const BASE_IMAGE = 'oven/bun:1.4.4-slim';

/* The template's Lambda stage, as this test builds it. */
const ADAPTER_IMAGE = 'public.ecr.aws/awsguru/aws-lambda-adapter:0.9.1';
const ADAPTER_COPY =
	'COPY --from=lambda-adapter /lambda-adapter /opt/extensions/lambda-adapter';
const ADAPTER_ENV = [
	'AWS_LWA_PORT=3000',
	'AWS_LWA_READINESS_CHECK_PATH=/__absolute/ready'
];

const CONFIG = `import { defineConfig } from '${FRAMEWORK}';

export default defineConfig({
	buildDirectory: './build',
	htmlDirectory: './src/frontend/html'
});
`;

const SERVER_TS = `import { Elysia } from 'elysia';
import { asset, handleHTMLPageRequest, networking, prepare } from '${FRAMEWORK}';

const { absolutejs, manifest } = await prepare();

export const server = new Elysia()
	.use(absolutejs)
	.get('/', () => handleHTMLPageRequest(asset(manifest, 'LambdaPage')))
	.get('/api/ping', ({ request }) => ({
		platform: process.platform,
		query: new URL(request.url).search
	}))
	.post('/api/echo', async ({ request }) => ({
		body: await request.text(),
		cookie: request.headers.get('cookie')
	}))
	.get('/api/cookie', ({ set }) => {
		set.headers['set-cookie'] = 'session=abc; Path=/; HttpOnly';

		return 'set';
	})
	.use(networking);
`;

const PAGE = `<!doctype html>
<html lang="en">
	<head><title>Lambda page</title></head>
	<body><p id="ok">LAMBDA_PAGE_OK</p></body>
</html>
`;

const DOCKERFILE = `FROM ${ADAPTER_IMAGE} AS lambda-adapter
FROM ${BASE_IMAGE}
ADD --chmod=755 ${RIE_URL} /usr/local/bin/aws-lambda-rie
COPY app /app/server
WORKDIR /app
${ADAPTER_COPY}
ENV PORT=3000 TELEMETRY_OFF=1 ${ADAPTER_ENV.join(' ')}
ENTRYPOINT ["/usr/local/bin/aws-lambda-rie", "/app/server"]
`;

type LambdaResponse = {
	body: string;
	cookies?: string[];
	headers: Record<string, string>;
	statusCode: number;
};

let root = '';
let image = '';
let container = '';
let invokeUrl = '';
let skipReason = '';

const skipped = () => {
	if (skipReason) console.warn(`skipped: ${skipReason}`);

	return skipReason !== '';
};

const run = async (command: string[], cwd = root) => {
	const child = Bun.spawn(command, {
		cwd,
		env: { ...process.env, FORCE_COLOR: '0', TELEMETRY_OFF: '1' },
		stderr: 'pipe',
		stdout: 'pipe'
	});
	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited
	]);

	return { exit, output: `${stdout}\n${stderr}` };
};

const dockerRunning = async () => {
	try {
		return (await run(['docker', 'info'], repoRoot)).exit === 0;
	} catch {
		return false;
	}
};

const linkNodeModules = async (projectRoot: string) => {
	const source = join(repoRoot, 'node_modules');
	const target = join(projectRoot, 'node_modules');
	await mkdir(target, { recursive: true });
	const entries = await readdir(source);
	await Promise.all(
		entries
			.filter((name) => name !== '.bin')
			.map((name) => symlink(join(source, name), join(target, name)))
	);
};

/* A Lambda Function URL event (payload format 2.0). */
const functionUrlEvent = (
	method: string,
	path: string,
	{ body, query = '' }: { body?: string; query?: string } = {}
) => ({
	body: body ?? null,
	cookies: ['theme=dark'],
	headers: {
		accept: 'text/html',
		cookie: 'theme=dark',
		host: 'abc.lambda-url.us-east-1.on.aws'
	},
	isBase64Encoded: false,
	rawPath: path,
	rawQueryString: query,
	requestContext: {
		domainName: 'abc.lambda-url.us-east-1.on.aws',
		http: {
			method,
			path,
			protocol: 'HTTP/1.1',
			sourceIp: '203.0.113.1',
			userAgent: 'lambda-web-adapter-test'
		},
		requestId: crypto.randomUUID(),
		stage: '$default',
		timeEpoch: Date.now()
	},
	routeKey: '$default',
	version: '2.0'
});

const invoke = async (event: ReturnType<typeof functionUrlEvent>) => {
	const response = await fetch(invokeUrl, {
		body: JSON.stringify(event),
		method: 'POST'
	});
	const result: LambdaResponse = await response.json();

	return result;
};

const waitForEmulator = async (attempt = 0): Promise<void> => {
	const ready = await invoke(functionUrlEvent('GET', '/__absolute/ready'))
		.then((result) => result.statusCode === 200)
		.catch(() => false);
	if (ready) return;
	if (attempt >= 60) throw new Error('the emulator never answered');
	await Bun.sleep(500);
	await waitForEmulator(attempt + 1);
};

beforeAll(async () => {
	if (!(await dockerRunning())) {
		skipReason = 'Docker is not running';

		return;
	}
	root = await mkdtemp(join(tmpdir(), 'absolute-lambda-'));
	await mkdir(join(root, 'src', 'frontend', 'html', 'pages'), {
		recursive: true
	});
	await writeFile(join(root, 'absolute.config.ts'), CONFIG);
	await writeFile(join(root, 'server.ts'), SERVER_TS);
	await writeFile(
		join(root, 'src', 'frontend', 'html', 'pages', 'LambdaPage.html'),
		PAGE
	);
	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({ name: 'lambda-fixture', type: 'module' })
	);
	await linkNodeModules(root);

	const compiled = await run([
		'bun',
		CLI_ENTRY,
		'compile',
		'server.ts',
		'--outdir',
		'out',
		'--outfile',
		'image/app',
		'--target',
		`linux-${ARCH}`
	]);
	if (compiled.exit !== 0) throw new Error(compiled.output);

	await writeFile(join(root, 'image', 'Dockerfile'), DOCKERFILE);
	const port = await getAvailablePort();
	image = `absolute-lambda-test:${port}`;
	container = `absolute-lambda-test-${port}`;
	const built = await run(
		['docker', 'build', '-q', '-t', image, '.'],
		join(root, 'image')
	);
	if (built.exit !== 0) throw new Error(built.output);
	const started = await run([
		'docker',
		'run',
		'-d',
		'--rm',
		'--read-only',
		'--tmpfs',
		'/tmp',
		'--name',
		container,
		'-p',
		`${port}:8080`,
		image
	]);
	if (started.exit !== 0) throw new Error(started.output);
	invokeUrl = `http://127.0.0.1:${port}/2015-03-31/functions/function/invocations`;
	await waitForEmulator();
}, 600_000);

afterAll(async () => {
	if (container) await run(['docker', 'rm', '-f', container], repoRoot);
	if (image) await run(['docker', 'rmi', '-f', image], repoRoot);
	if (root) await rm(root, { force: true, recursive: true });
});

describe('AWS Lambda through Lambda Web Adapter', () => {
	test("this test's Lambda stage is the template's", async () => {
		const template = await readFile(TEMPLATE, 'utf8');

		expect(template).toContain(`FROM ${ADAPTER_IMAGE} AS lambda-adapter`);
		expect(template).toContain('FROM binary AS lambda');
		expect(template).toContain(ADAPTER_COPY);
		for (const setting of ADAPTER_ENV) expect(template).toContain(setting);
	});

	test('serves a page for a Function URL event', async () => {
		if (skipped()) return;
		const result = await invoke(functionUrlEvent('GET', '/'));

		expect(result.statusCode).toBe(200);
		expect(result.headers['content-type']).toContain('text/html');
		expect(result.body).toContain('LAMBDA_PAGE_OK');
	});

	test('passes the query string, the body and cookies through', async () => {
		if (skipped()) return;
		const ping = await invoke(
			functionUrlEvent('GET', '/api/ping', { query: 'x=1' })
		);
		const echo = await invoke(
			functionUrlEvent('POST', '/api/echo', { body: 'hello' })
		);

		expect(JSON.parse(ping.body)).toEqual({
			platform: 'linux',
			query: '?x=1'
		});
		expect(JSON.parse(echo.body)).toEqual({
			body: 'hello',
			cookie: 'theme=dark'
		});
	});

	test('returns a cookie the route sets', async () => {
		if (skipped()) return;
		const result = await invoke(functionUrlEvent('GET', '/api/cookie'));
		const cookies = [
			...(result.cookies ?? []),
			result.headers['set-cookie'] ?? ''
		].join('\n');

		expect(cookies).toContain('session=abc');
	});

	test("answers an unknown path with the framework's 404", async () => {
		if (skipped()) return;
		const result = await invoke(functionUrlEvent('GET', '/nowhere'));

		expect(result.statusCode).toBe(404);
	});
});
