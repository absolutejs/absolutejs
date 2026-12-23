import { expect, test } from 'bun:test';
import { getMobilePageSync } from '../../../src/mobile/pageSync';
import { installAbsoluteExpoShellSync } from '../../../src/mobile/shellExpoSync';
test('Expo pages receive only named requests and projected events', async () => {
	let emit: (value: {
		name: string;
		state: 'update';
		value: string;
	}) => void = () => {};
	let change: () => void = () => {};
	let reloads = 0;
	const requests: unknown[] = [];
	const dispose = installAbsoluteExpoShellSync(
		{
			clientId: 'c',
			fetch,
			issuer: 'https://example.com',
			principal: { namespace: 'a' },
			redirectUri: 'app://auth',
			onPrincipalChange: (listener) => {
				change = () => listener(null);

				return () => {};
			},
			socketTicket: async () => {
				throw Error();
			}
		},
		undefined,
		{
			provider: {
				on: (event, listener) => {
					expect(event).toBe('sync.update');
					emit = listener;

					return () => {};
				},
				request: async (method, message) => {
					expect(method).toBe('sync.managed');
					requests.push(message);

					return 'ok';
				}
			},
			reload: () => {
				reloads++;
			}
		}
	);
	const page = getMobilePageSync();
	expect(await page.read('tasks')).toBe('ok');
	await page.mutate('add', { x: 1 });
	const values: unknown[] = [];
	await page.subscribe('tasks', (value) => values.push(value));
	emit({ name: 'tasks', state: 'update', value: 'projected' });
	expect(values).toEqual(['projected']);
	expect(requests.length).toBe(3);
	change();
	expect(reloads).toBe(1);
	expect(() => page.read('tasks')).toThrow();
	dispose();
	expect(() => getMobilePageSync()).toThrow();
});
