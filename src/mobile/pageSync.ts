type PageSync = {
	read(name: string, args?: unknown): Promise<unknown>;
	mutate(name: string, args?: unknown): Promise<unknown>;
	subscribe(
		name: string,
		listener: (value: unknown) => void,
		args?: unknown
	): Promise<() => Promise<void>>;
};
/** Named, projected operations supplied by the native Expo host. */
export const getMobilePageSync = () => {
	const client: PageSync | undefined = Reflect.get(
		globalThis,
		Symbol.for('absolute.mobile.sync.page')
	);
	if (!client) throw Error('Managed Expo Sync unavailable');

	return client;
};
