/* `styled-jsx` for a converted app: the registry an App Router layout
 * builds to collect `<style jsx>` rules during a server render
 * (`createStyleRegistry`, `<StyleRegistry>`, `useServerInsertedHTML(() =>
 * registry.styles())`). A converted `<style jsx>` is a plain `<style>`
 * that renders where it stands (styledJsxCss.ts), so there is nothing to
 * collect: the registry is empty and `<StyleRegistry>` renders its
 * children. */

import type { ReactNode } from 'react';

type StyleRegistryInstance = {
	add: (props: unknown) => void;
	flush: () => void;
	remove: (props: unknown) => void;
	styles: () => null;
};

const emptyRegistry = (): StyleRegistryInstance => ({
	add: () => undefined,
	flush: () => undefined,
	remove: () => undefined,
	styles: () => null
});

export const createStyleRegistry = () => emptyRegistry();

type StyleRegistryProps = {
	children?: ReactNode;
	registry?: StyleRegistryInstance;
};

export const StyleRegistry = ({ children }: StyleRegistryProps) => children;

export const useStyleRegistry = () => emptyRegistry();
