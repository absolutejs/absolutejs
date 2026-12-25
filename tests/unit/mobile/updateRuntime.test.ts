import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { normalizeAbsoluteMobileConfig } from '../../../src/mobile/config';
import type { AbsoluteDeviceCapabilityPlan } from '../../../src/mobile/deviceCapabilities';
import {
	createAbsoluteMobileUpdateRuntimeDescriptor,
	fingerprintAbsoluteMobileUpdateRuntime
} from '../../../src/mobile/updateRuntime';

const config = normalizeAbsoluteMobileConfig(
	{
		appId: 'com.example.absolute',
		appName: 'Absolute',
		deepLinks: { hosts: ['app.example.com'] },
		server: { productionOrigin: 'https://api.example.com' }
	},
	'/workspace'
);

const devices: AbsoluteDeviceCapabilityPlan = {
	capabilities: ['camera'],
	providers: {
		camera: {
			factory: 'createCamera',
			module: '@absolutejs/devices-capacitor/camera',
			packages: ['@capacitor/camera@8.2.3']
		}
	},
	requiredPackages: ['@capacitor/camera@8.2.3']
};

describe('mobile update runtime fingerprint', () => {
	test('requires a new Expo native binary for the embedded asset host', () => {
		const descriptor = createAbsoluteMobileUpdateRuntimeDescriptor({
			config: { ...config, engine: 'expo' },
			deviceCapabilities: devices
		});
		expect(descriptor.expoEmbeddedAssetsAbi).toBe(1);
		const { expoEmbeddedAssetsAbi: _, ...old } = descriptor;
		expect(fingerprintAbsoluteMobileUpdateRuntime(old)).not.toBe(
			fingerprintAbsoluteMobileUpdateRuntime(descriptor)
		);
		expect(
			createAbsoluteMobileUpdateRuntimeDescriptor({
				config,
				deviceCapabilities: devices
			}).expoEmbeddedAssetsAbi
		).toBeUndefined();
	});
	test('is deterministic and changes across every native/data boundary', () => {
		const descriptor = createAbsoluteMobileUpdateRuntimeDescriptor({
			config,
			deviceCapabilities: devices,
			syncSchema: { components: [{ id: '@absolutejs/app', version: 1 }] }
		});
		const fingerprint = fingerprintAbsoluteMobileUpdateRuntime(descriptor);

		expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
		expect(fingerprintAbsoluteMobileUpdateRuntime(descriptor)).toBe(
			fingerprint
		);
		expect(
			fingerprintAbsoluteMobileUpdateRuntime({
				...descriptor,
				syncSchema: {
					components: [{ id: '@absolutejs/app', version: 2 }]
				}
			})
		).not.toBe(fingerprint);
		expect(
			fingerprintAbsoluteMobileUpdateRuntime({
				...descriptor,
				deviceCapabilities: {
					...devices,
					requiredPackages: ['@capacitor/camera@8.2.4']
				}
			})
		).not.toBe(fingerprint);
	});

	test('excludes trusted-server deployment wiring from the native ABI', () => {
		const { publicKey } = generateKeyPairSync('ec', {
			namedCurve: 'prime256v1'
		});
		const key = publicKey
			.export({ format: 'der', type: 'spki' })
			.toString('base64');
		const configured = (registry: string) =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.absolute',
					appName: 'Absolute',
					server: { productionOrigin: 'https://api.example.com' },
					updates: {
						publicKeys: { main: key },
						server: { registry }
					}
				},
				'/workspace'
			);
		const left = createAbsoluteMobileUpdateRuntimeDescriptor({
			config: configured('mobile.update.ts'),
			deviceCapabilities: devices
		});
		const right = createAbsoluteMobileUpdateRuntimeDescriptor({
			config: configured('deployment/mobile.update.ts'),
			deviceCapabilities: devices
		});

		expect(fingerprintAbsoluteMobileUpdateRuntime(left)).toBe(
			fingerprintAbsoluteMobileUpdateRuntime(right)
		);
	});

	test('excludes the compatibility history store from the native ABI', () => {
		const configured = (store?: string) =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.absolute',
					appName: 'Absolute',
					...(store ? { compatibility: { store } } : {}),
					server: { productionOrigin: 'https://api.example.com' }
				},
				'/workspace'
			);
		const withoutStore = createAbsoluteMobileUpdateRuntimeDescriptor({
			config: configured(),
			deviceCapabilities: devices
		});
		const withStore = createAbsoluteMobileUpdateRuntimeDescriptor({
			config: configured('mobile.compatibility.ts'),
			deviceCapabilities: devices
		});

		expect(
			configured('mobile.compatibility.ts').compatibilityStore
		).toEqual({
			modulePath: resolve('/workspace/mobile.compatibility.ts')
		});
		expect(fingerprintAbsoluteMobileUpdateRuntime(withStore)).toBe(
			fingerprintAbsoluteMobileUpdateRuntime(withoutStore)
		);
		expect(() => configured('../outside.ts')).toThrow(
			'mobile.compatibility.store must remain inside the project root.'
		);
	});
});
