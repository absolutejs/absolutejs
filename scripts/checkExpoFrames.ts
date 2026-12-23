import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeAbsoluteMobileConfig } from '../src/mobile/config';
import { writeAbsoluteExpoProject } from '../src/mobile/expoProject';
const root = await mkdtemp(join(tmpdir(), 'absolute-frame-'));
await writeFile(
	join(root, 'package.json'),
	JSON.stringify({
		dependencies: {
			'@absolutejs/auth': '0.76.3',
			'@absolutejs/sync': '4.7.1'
		}
	})
);
const config = normalizeAbsoluteMobileConfig(
	{
		appId: 'com.example.frames',
		appName: 'Frames',
		deepLinks: { hosts: ['app.example.com'], scheme: 'frames' },
		engine: 'expo',
		server: { productionOrigin: 'https://api.example.com' }
	},
	root
);
await writeAbsoluteExpoProject(config, { projectRoot: root });
console.log(config.nativeProjectDirectory);
