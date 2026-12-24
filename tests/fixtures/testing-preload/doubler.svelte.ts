export const createDoubler = (value: number) => {
	let base = $state(value);
	const doubled = $derived(base * 2);

	return {
		get doubled() {
			return doubled;
		},
		set(next: number) {
			base = next;
		}
	};
};
