const targets = ['@absolutejs/absolute', '@absolutejs/absolute/client'].map(
	(from) => ({ from, name: 'createApiClient' })
);
const inspect = (review, { absent, unknown }) => {
	review.endpoint('baseUrl', true);
	if (
		review.get('headers') === absent ||
		review.call.callback?.('headers') === true ||
		!review.object('headers')
	)
		return;
	for (const item of review.call.members?.('headers', 'registry') ?? []) {
		const value = item.literal('$self');
		if (value === unknown) review.pending.add('string header values');
		else if (typeof value !== 'string')
			review.errors.add('Provide string header values');
	}
};

// eslint-disable-next-line no-restricted-exports -- Doctor contract v1 loads the default export.
export default {
	contract: 1,
	check(context) {
		if (!context.reviewSource)
			return [
				{
					detail: 'Use Doctor 0.147.0 or later for package source checks.',
					id: 'source',
					label: 'absolute diagnostics',
					status: 'skip'
				}
			];
		return context.reviewSource(targets, inspect);
	}
};
