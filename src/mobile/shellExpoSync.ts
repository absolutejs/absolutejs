import { createExpoSyncPageClient } from '@absolutejs/sync-expo/client';
import type { AbsoluteMobileShellAuthRuntime } from './shellBootstrap';
import type { AbsoluteMobileClientManifest } from './transport';
type Bridge = {
	request(
		method: 'sync.managed',
		params: Record<string, unknown>
	): Promise<unknown>;
	on(
		event: 'sync.update',
		listener: Parameters<
			Parameters<typeof createExpoSyncPageClient>[0]['onEvent']
		>[0]
	): () => void;
};
export const installAbsoluteExpoShellSync = (
	auth: AbsoluteMobileShellAuthRuntime,
	_config?: AbsoluteMobileClientManifest['sync'],
	options: { provider?: Bridge; reload?: () => void } = {}
) => {
	const bridge: Bridge =
		options.provider ?? Reflect.get(globalThis, '__absoluteExpoBridge');
	if (!bridge?.request || !bridge.on) throw Error('Expo bridge unavailable');
	const client = createExpoSyncPageClient({
		onEvent: (listener) => bridge.on('sync.update', listener),
		request: (message) => bridge.request('sync.managed', message)
	});
	const key = Symbol.for('absolute.mobile.sync.page');
	Reflect.set(globalThis, key, client);
	const stop = auth.onPrincipalChange((next) => {
		if (next?.namespace !== auth.principal?.namespace) {
			client.close();
			(options.reload ?? (() => globalThis.location.reload()))();
		}
	});

	return () => {
		stop();
		client.close();
		if (Reflect.get(globalThis, key) === client)
			Reflect.deleteProperty(globalThis, key);
	};
};
