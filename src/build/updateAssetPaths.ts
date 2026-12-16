import { readFile, writeFile } from 'node:fs/promises';
import { sendTelemetryEvent } from '../cli/telemetryEvent';
import { toPascal } from '../utils/stringModifiers';
import { scanEntryPoints } from './scanEntryPoints';

const replaceAssetRef = (
	match: string,
	prefix: string,
	dir: string,
	name: string,
	ext: string,
	suffix: string,
	manifest: Record<string, string>,
	filePath: string
) => {
	if (/data-external(?:\s*=\s*["'][^"']*["'])?/i.test(match)) {
		return match;
	}

	// Absolute web paths (`/assets/...`, `/htmx/...`) and full URLs
	// (`https://cdn/...`) are opaque references — they're served
	// verbatim, not manifest-rewritten. Without this skip, a user who
	// links directly to `/assets/css/tailwind.generated.css` triggers a
	// spurious "no manifest entry for css 'tailwind'" build error
	// because the regex extracts `tailwind` as the asset name and the
	// rewriter looks for `manifest['TailwindCSS']` (which doesn't exist
	// — `tailwind.generated.css` is a tailwind output, not a manifest
	// entry). The intended manifest-rewrite pattern is for *relative*
	// paths like `../../styles/indexes/foo.css`.
	//
	// The exception is a TypeScript script. A browser cannot run
	// `/html/scripts/foo.ts` as written, so it is always a reference to
	// a source the build compiled, and leaving it alone shipped a page
	// whose script 404s in production (the example's HTML page did).
	const isFullUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(dir);
	if (isFullUrl || (dir.startsWith('/') && ext !== '.ts')) {
		return match;
	}

	const pascal = toPascal(name);

	let key;
	if (ext === '.css') {
		key = `${pascal}CSS`;
	} else if (dir.includes('/indexes/')) {
		key = `${pascal}Index`;
	} else {
		key = pascal;
	}

	const newPath = manifest[key];
	if (!newPath) {
		console.error(
			`error: no manifest entry for ${ext.slice(1)} "${name}" referenced in ${filePath}`
		);
		sendTelemetryEvent('build:missing-manifest-entry', {
			assetName: name,
			assetType: ext.slice(1),
			htmlFile: filePath
		});

		return match;
	}

	const isScript = ext === '.js' || ext === '.ts';
	const hasTypeModule = isScript && /type\s*=\s*["']module["']/i.test(match);

	if (isScript && !hasTypeModule) {
		const newSuffix = suffix.replace(/>$/, ' type="module">');

		return `${prefix}${newPath}${newSuffix}`;
	}

	return `${prefix}${newPath}${suffix}`;
};

export const updateAssetPaths = async (
	manifest: Record<string, string>,
	directory: string
) => {
	const htmlFiles = await scanEntryPoints(directory, '*.html');
	const assetRegex =
		/((?:<script[^>]+src=|<link[^>]*?rel=["']stylesheet["'][^>]*?href=)["'])(?!\/?(?:[^"'<>]*\/)?htmx\.min\.js)(\/?(?:[^"'<>]*\/)?)([^./"']+)(?:\.[^."'/]+)?(\.(?:js|ts|css))(["'][^>]*>)/g;

	const tasks = htmlFiles.map(async (filePath) => {
		const original = await readFile(filePath, 'utf8');
		const updated = original.replace(
			assetRegex,
			(match, prefix, dir, name, ext, suffix) =>
				replaceAssetRef(
					match,
					prefix,
					dir,
					name,
					ext,
					suffix,
					manifest,
					filePath
				)
		);
		await writeFile(filePath, updated, 'utf8');
	});

	await Promise.all(tasks);
};
