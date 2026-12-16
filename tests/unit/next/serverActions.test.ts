import { describe, expect, test } from 'bun:test';
import { revalidatePath } from '../../../src/next/cache';
import { redirect } from '../../../src/next/navigation';
import { nextAction } from '../../../src/next/action';
import {
	nextCapture,
	nextServerActions
} from '../../../src/next/serverActions';

type Received = { args: unknown[] };

const received: Received = { args: [] };

const actions: Record<string, (...args: never[]) => Promise<unknown>> = {
	addTodo: async (...args: unknown[]) => {
		received.args = args;
		revalidatePath('/');

		return { added: true };
	},
	go: async () => redirect('/elsewhere'),
	quiet: async (id: string) => `quiet ${id}`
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
		form.append('__nextArgs', JSON.stringify([{ __nextForm: 0 }, 'extra']));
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

	test('captured values arrive first, signed for their action; altered or moved ones are refused', async () => {
		const quiet = nextAction<(id: string) => Promise<string>>(
			'/_next/action/todos/quiet'
		);
		const bound = nextCapture(quiet, 'captured-id');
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
		altered.searchParams.set('c', JSON.stringify(['other-id']));
		const refused = await post(
			`${altered.pathname}/call${altered.search}`,
			JSON.stringify({ args: [] }),
			{ 'content-type': 'application/json' }
		);
		expect(refused.status).toBe(403);

		const moved = new URL(bound.path, 'http://localhost');
		const elsewhere = await post(
			`/_next/action/todos/addTodo${moved.search}`,
			'title=x',
			{ 'content-type': 'application/x-www-form-urlencoded' }
		);
		expect(elsewhere.status).toBe(403);
	});
});
