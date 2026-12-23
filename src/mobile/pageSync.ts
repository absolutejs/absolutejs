/** Named, projected operations supplied by the native Expo host. */
export function getMobilePageSync() {
	const client = Reflect.get(
		globalThis,
		Symbol.for('absolute.mobile.sync.page')
	);
	if (!client) throw Error('Managed Expo Sync unavailable');
	return client as {
		read(name: string, args?: unknown): Promise<unknown>;
		mutate(name: string, args?: unknown): Promise<unknown>;
		subscribe(
			name: string,
			listener: (value: unknown) => void,
			args?: unknown
		): Promise<() => Promise<void>>;
	};
}
