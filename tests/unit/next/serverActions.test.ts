import { describe, expect, test } from 'bun:test';
import { revalidatePath } from '../../../src/next/cache';
import { cookies } from '../../../src/next/headers';
import { redirect } from '../../../src/next/navigation';
import { nextAction } from '../../../src/next/action';
import {
	formBindingTarget,
	isActionResult
} from '../../../src/utils/formActionProtocol';
import {
	nextCapture,
	nextServerActions
} from '../../../src/next/serverActions';
import { absoluteHealthEvents } from '../../../src/health/log';

type Received = { args: unknown[] };

const received: Received = { args: [] };

const stamp = async (form: FormData) => ({
	at: new Date(0),
	tags: new Set([String(form.get('tag'))])
});

const actions: Record<string, (...args: never[]) => Promise<unknown>> = {
	stamp,
	addTodo: async (...args: unknown[]) => {
		received.args = args;
		revalidatePath('/');

		return { added: true };
	},
	echo: async (...args: unknown[]) => {
		received.args = args;

		return args.filter((arg) => !(arg instanceof Blob));
	},
	go: async () => redirect('/elsewhere'),
	quiet: async (id: string) => `quiet ${id}`,
	signIn: async () => {
		const jar = await cookies();
		jar.set('session', 'abc', { httpOnly: true, sameSite: 'lax' });
		jar.delete('old');
		const seen = jar.get('session')?.value;
		redirect(`/home?seen=${seen}`);
	},
	whoami: async () => (await cookies()).get('session')?.value ?? 'nobody'
};

const app = nextServerActions({ todos: actions });

const post = (path: string, body: BodyInit, headers: Record<string, string>) =>
	app.handle(
		new Request(`http://localhost${path}`, {
			body,
			headers: { origin: 'http://localhost', ...headers },
			method: 'POST'
		})
	);

describe('nextServerActions', () => {
	test('a form post runs the action with its FormData, bound arguments first, and goes back', async () => {
		const response = await post(
			`/_next/action/todos/addTodo?args=${encodeURIComponent('["list-1"]')}`,
			'title=Milk&tag=a&tag=b',
			{
				'content-type': 'application/x-www-form-urlencoded',
				referer: 'http://localhost/todos'
			}
		);
		expect(response.status).toBe(303);
		const [bound, form] = received.args;
		expect(bound).toBe('list-1');
		expect(form instanceof FormData ? form.get('title') : null).toBe(
			'Milk'
		);
		expect(form instanceof FormData ? form.getAll('tag') : null).toEqual([
			'a',
			'b'
		]);
	});

	test('a form binding given an action reads its result from the form route, Dates and Sets kept', async () => {
		const body = new FormData();
		body.append('tag', 'fresh');
		const response = await post('/_next/action/todos/stamp', body, {
			accept: 'application/json',
			'x-absolute-action': '1'
		});
		const answer: unknown = await response.json();
		expect(isActionResult(answer)).toBe(true);
		if (!isActionResult(answer)) return;
		const target = formBindingTarget(
			nextAction<typeof stamp>('/_next/action/todos/stamp')
		);
		expect(target.path).toBe('/_next/action/todos/stamp');
		const read = target.read(answer);
		expect(read.status === 'success' ? read.data : undefined).toEqual({
			at: new Date(0),
			tags: new Set(['fresh'])
		});
		// A route's path reads as it is.
		expect(formBindingTarget('/users').read(answer)).toBe(answer);
	});

	test('a form post whose action redirects goes there', async () => {
		const response = await post('/_next/action/todos/go', 'x=1', {
			'content-type': 'application/x-www-form-urlencoded'
		});
		expect(response.status).toBe(303);
		expect(response.headers.get('location')).toBe('/elsewhere');
	});

	test('a call answers with the result, and asks for a refresh when the action revalidated', async () => {
		const quiet = await post(
			'/_next/action/todos/quiet/call',
			JSON.stringify({ args: ['a'] }),
			{ 'content-type': 'application/json' }
		);
		expect(await quiet.json()).toEqual({
			refresh: false,
			result: 'quiet a',
			status: 'ok'
		});

		const form = new FormData();
		form.append('0:title', 'Eggs');
		form.append(
			'__nextArgs',
			JSON.stringify([{ $t: 'FormData', v: 0 }, 'extra'])
		);
		const added = await post('/_next/action/todos/addTodo/call', form, {});
		expect(await added.json()).toEqual({
			refresh: true,
			result: { added: true },
			status: 'ok'
		});
		const [sent, extra] = received.args;
		expect(sent instanceof FormData ? sent.get('title') : null).toBe(
			'Eggs'
		);
		expect(extra).toBe('extra');
	});

	test('a call whose action redirects says where; a cross-origin call is refused', async () => {
		const went = await post(
			'/_next/action/todos/go/call',
			JSON.stringify({ args: [] }),
			{ 'content-type': 'application/json' }
		);
		expect(await went.json()).toEqual({
			location: '/elsewhere',
			status: 'redirect'
		});
		const refused = await post(
			'/_next/action/todos/quiet/call',
			JSON.stringify({ args: ['a'] }),
			{ 'content-type': 'application/json', origin: 'https://evil.test' }
		);
		expect(refused.status).toBe(403);
	});

	test('captured values arrive first, encrypted for their action; read, altered or moved, they are refused', async () => {
		const quiet = nextAction<(id: string) => Promise<string>>(
			'/_next/action/todos/quiet'
		);
		const bound = nextCapture(quiet, 'captured-id');
		// Encrypted: the page does not show what was captured.
		expect(bound.path).not.toContain('captured-id');
		const ran = await post(
			`${bound.path.replace('?', '/call?')}`,
			JSON.stringify({ args: [] }),
			{ 'content-type': 'application/json' }
		);
		expect(await ran.json()).toEqual({
			refresh: false,
			result: 'quiet captured-id',
			status: 'ok'
		});

		const altered = new URL(bound.path, 'http://localhost');
		const sealed = altered.searchParams.get('e') ?? '';
		altered.searchParams.set(
			'e',
			`${sealed.slice(0, -2)}${sealed.endsWith('AA') ? 'BB' : 'AA'}`
		);
		const refused = await post(
			`${altered.pathname}/call${altered.search}`,
			JSON.stringify({ args: [] }),
			{ 'content-type': 'application/json' }
		);
		expect(refused.status).toBe(403);
		// Both outcomes reach health: one capture opened, one did not.
		expect(
			absoluteHealthEvents('captures').map((event) => event.kind)
		).toEqual(expect.arrayContaining(['success', 'key']));

		const moved = new URL(bound.path, 'http://localhost');
		const elsewhere = await post(
			`/_next/action/todos/addTodo${moved.search}`,
			'title=x',
			{ 'content-type': 'application/x-www-form-urlencoded' }
		);
		expect(elsewhere.status).toBe(403);
	});

	test('cookies() sets and deletes in an action, through a redirect; reads there see the change', async () => {
		const form = await post('/_next/action/todos/signIn', 'x=1', {
			'content-type': 'application/x-www-form-urlencoded'
		});
		expect(form.status).toBe(303);
		expect(form.headers.get('location')).toBe('/home?seen=abc');
		const setCookies = form.headers.getSetCookie();
		expect(setCookies).toContain(
			'session=abc; Path=/; HttpOnly; SameSite=Lax'
		);
		expect(
			setCookies.some(
				(cookie) =>
					cookie.startsWith('old=;') && cookie.includes('Max-Age=0')
			)
		).toBe(true);

		const call = await post(
			'/_next/action/todos/signIn/call',
			JSON.stringify({ args: [] }),
			{ 'content-type': 'application/json' }
		);
		expect(call.headers.getSetCookie()).toContain(
			'session=abc; Path=/; HttpOnly; SameSite=Lax'
		);
		const read = await post(
			'/_next/action/todos/whoami/call',
			JSON.stringify({ args: [] }),
			{ 'content-type': 'application/json', cookie: 'session=xyz' }
		);
		expect(await read.json()).toEqual({
			refresh: false,
			result: 'xyz',
			status: 'ok'
		});
	});

	test('arguments and results keep what JSON cannot hold, files included', async () => {
		const rich: unknown[] = [
			new Date('2026-01-02T03:04:05.000Z'),
			new Map([['a', 1]]),
			new Set([1, 2]),
			undefined,
			BigInt(12),
			Number.NaN,
			new Uint8Array([1, 2, 3]),
			{ $t: 'not a tag', nested: [new Date(0)] }
		];
		const echo = nextAction<(...args: unknown[]) => Promise<unknown[]>>(
			'/_next/action/todos/echo'
		);
		const { fromWire, toWire } = await import(
			'../../../src/next/actionValues'
		);
		const binaries: (Blob | FormData)[] = [];
		const wire = toWire(
			[...rich, new File(['hi'], 'a.txt')],
			(value) => binaries.push(value) - 1
		);
		const body = new FormData();
		body.append('__nextArgs', JSON.stringify(wire));
		const [file] = binaries;
		if (file instanceof Blob) body.append('0', file);
		const response = await post(`${echo.path}/call`, body, {});
		const answer: unknown = await response.json();
		const result =
			typeof answer === 'object' && answer !== null && 'result' in answer
				? fromWire(answer.result)
				: undefined;
		expect(result).toEqual(rich);
		const sent = received.args.at(-1);
		expect(sent instanceof File ? await sent.text() : null).toBe('hi');
	});
});
