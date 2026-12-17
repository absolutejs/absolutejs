import type { Change } from '@absolutejs/changelog';

export const change: Change = {
	detail: "What MDX writes in JSX now works in Svelte, Vue and Angular as in React. An `export default` layout wraps the content: a Svelte snippet, a Vue slot, or Angular content projection. JSX inside an expression becomes Vue render calls, in any shape. In Svelte and Angular it becomes control flow: `cond && <X />` an if, a ternary an if/else, and `list.map((item) => <li key={item.id} />)` an each/for that tracks the key. A shape with no template counterpart is refused, with the file named. In Angular, a spread on an element goes through a small attribute directive, and a spread on a component goes through `ngComponentOutlet` inputs. A library component's selector is read from its compiled code (`button[mat-button]` included), so it takes children like your own components. An `mdx-components.ts` in a framework's directory maps markdown's elements (and a `wrapper`) to that framework's components, as `mdx-components.tsx` does for React. Under `absolute dev`, saving a React `.mdx` the server imported no longer restarts the server: the modules importing it re-run, and the page reloads.",
	kind: 'added',
	summary:
		'MDX layouts, JSX in expressions, spreads and mapped elements in every framework; React MDX edits hot-swap'
};
