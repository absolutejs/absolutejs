import postcss, { type Root } from 'postcss';

/** Separate sheets have independent import/namespace scopes. Preserve those
 * boundaries and malformed CSS instead of guessing at browser recovery. */
export const canCombineSpaCss = (sheets: readonly string[]) =>
	sheets.every((css) => {
		try {
			let safe = true;
			postcss.parse(css).walkAtRules((rule) => {
				if (
					/^(import|namespace|charset)$/i.test(rule.name) ||
					rule.toString().includes('\\')
				)
					safe = false;
			});

			return safe;
		} catch {
			return false;
		}
	});
/** Keep the last identical top-level qualified rule, without moving rules,
 * merging selectors or discarding at-rules. Preserve nested registrations. */
export const compactSpaCss = (css: string) => {
	try {
		const root = postcss.parse(css);

		return compactRoot(root);
	} catch {
		return css;
	}
};

const compactRoot = (root: Root) => {
	const seen = new Set<string>();
	for (const node of root.nodes.toReversed()) {
		if (
			node.type === 'atrule' &&
			(/^(import|namespace)$/i.test(node.name) ||
				node.toString().includes('\\'))
		)
			seen.clear();
		if (node.type !== 'rule') continue;
		let hasAtRule = false;
		node.walkAtRules(() => {
			hasAtRule = true;
		});
		if (hasAtRule) continue;
		const text = node.toString();
		if (seen.has(text)) node.remove();
		else seen.add(text);
	}

	return root.toString();
};
