import type { VueComponentInstance, VueVNode } from '../../../types/vue';
import { captureVueViewport } from './vueViewport';

type Value = string | boolean | number;
type Saved = {
	uid: number;
	fields: Map<string, { initial: Value; value: Value }>;
};
type Tree = Map<string, VueComponentInstance | null>;

const walk = (node: VueVNode | undefined, path: string, tree: Tree): void => {
	if (!node) return;
	if (node.suspense?.activeBranch) {
		walk(node.suspense.activeBranch, path, tree);

		return;
	}
	if (node.component) {
		visit(node.component, path, tree);

		return;
	}
	if (Array.isArray(node.children))
		node.children.forEach((child) => walk(child, path, tree));
};

const visit = (instance: VueComponentInstance, parent: string, tree: Tree) => {
	const { type, vnode } = instance;
	if (
		vnode.key !== undefined &&
		vnode.key !== null &&
		typeof vnode.key !== 'string' &&
		typeof vnode.key !== 'number'
	)
		return;
	const path = `${parent}/${JSON.stringify([
		type.__hmrId ?? type.name ?? '',
		vnode.key
	])}`;
	// Repeated unkeyed instances are ambiguous. Never transplant one sibling's form into another.
	if (type.__absoluteUi) tree.set(path, tree.has(path) ? null : instance);
	walk(instance.subTree, path, tree);
};

const instances = () => {
	const root = window.__VUE_APP__?._instance;
	const tree: Tree = new Map();
	if (root) visit(root, '', tree);

	return tree;
};

const save = (instance: VueComponentInstance) => {
	const fields: Saved['fields'] = new Map();
	for (const [name, initial] of Object.entries(
		instance.type.__absoluteUi ?? {}
	)) {
		const value = instance.setupState?.[name];
		if (
			(typeof value === 'string' ||
				typeof value === 'number' ||
				typeof value === 'boolean') &&
			typeof value === typeof initial &&
			value !== initial
		)
			fields.set(name, { initial, value });
	}

	return { fields, uid: instance.uid };
};

const restore = (instance: VueComponentInstance, saved: Saved) => {
	const state = instance.setupState;
	if (!state || saved.uid === instance.uid) return;
	for (const [name, { initial, value }] of saved.fields) {
		if (
			instance.type.__absoluteUi?.[name] === initial &&
			state[name] === initial
		)
			state[name] = value;
	}
};

const snapshot = () => {
	const values = new Map<string, Saved>();
	instances().forEach((instance, path) => {
		if (!instance) return;
		const saved = save(instance);
		if (saved.fields.size) values.set(path, saved);
	});

	return { url: location.href, values, viewport: captureVueViewport() };
};

const recovery = new Map<string, ReturnType<typeof snapshot>>();
const recoveryMs = 30000;
export const beginVueUpdate = (source: string) => {
	const previous = recovery.get(source);
	recovery.delete(source);
	const saved = previous?.url === location.href ? previous : snapshot();

	return async (failed: boolean) => {
		if (location.href !== saved.url) return;
		if (failed) {
			recovery.set(source, saved);
			setTimeout(() => {
				if (recovery.get(source) === saved) recovery.delete(source);
			}, recoveryMs);

			return;
		}
		const current = instances();
		saved.values.forEach((fields, path) => {
			const instance = current.get(path);
			if (instance) restore(instance, fields);
		});
		await Promise.resolve();
		saved.viewport();
	};
};
