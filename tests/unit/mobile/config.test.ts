import { afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { normalizeAbsoluteMobileConfig } from '../../../src/mobile/config';
import type { MobileConfig } from '../../../types/build';
import { createExpoTestCertificate } from '../../helpers/expoCodeSigning';

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => rm(directory, { force: true, recursive: true }))
	);
});

describe('mobile config normalization', () => {
	test('requires exact installed/store evidence for production promotion by default', () => {
		const base: MobileConfig = {
			appId: 'com.example.product',
			appName: 'Product',
			server: { productionOrigin: 'https://api.example.com' }
		};
		const defaults = normalizeAbsoluteMobileConfig(base, '/workspace');

		expect(defaults.releaseCertification).toEqual({
			channels: {
				production: { android: 'installed', ios: 'store' }
			},
			googlePlayTracks: { production: 'installed' }
		});
		expect(
			normalizeAbsoluteMobileConfig(
				{
					...base,
					release: {
						certification: {
							channels: {
								beta: { android: 'installed', ios: 'device' },
								production: { android: false, ios: false }
							},
							googlePlayTracks: {
								internal: 'installed',
								production: false
							}
						}
					}
				},
				'/workspace'
			).releaseCertification
		).toEqual({
			channels: {
				beta: { android: 'installed', ios: 'device' },
				production: {}
			},
			googlePlayTracks: { internal: 'installed' }
		});
		expect(
			normalizeAbsoluteMobileConfig(
				{ ...base, release: { certification: false } },
				'/workspace'
			).releaseCertification
		).toEqual({ channels: {}, googlePlayTracks: {} });
	});

	test('pins mobile observability to the trusted production origin', () => {
		const config = normalizeAbsoluteMobileConfig(
			{
				appId: 'com.example.product',
				appName: 'Product',
				observability: {
					environment: 'production',
					project: 'project-1',
					route: '/internal/mobile-errors',
					sampleRate: 0.25
				},
				server: { productionOrigin: 'https://api.example.com' }
			},
			'/workspace'
		);

		expect(config.observability).toEqual({
			endpoint: 'https://api.example.com/internal/mobile-errors',
			environment: 'production',
			project: 'project-1',
			sampleRate: 0.25
		});
		for (const route of [
			'https://collector.example/errors',
			'//collector.example/errors',
			'/errors?token=secret',
			'/errors#secret'
		]) {
			expect(() =>
				normalizeAbsoluteMobileConfig(
					{
						appId: 'com.example.product',
						appName: 'Product',
						observability: { project: 'project-1', route },
						server: {
							productionOrigin: 'https://api.example.com'
						}
					},
					'/workspace'
				)
			).toThrow('mobile.observability.route');
		}
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					observability: {
						project: 'project-1',
						sampleRate: 1.01
					},
					server: { productionOrigin: 'https://api.example.com' }
				},
				'/workspace'
			)
		).toThrow('mobile.observability.sampleRate');
	});

	test('validates Expo code-signing certificates as native runtime input', async () => {
		const { publicKey } = generateKeyPairSync('ec', {
			namedCurve: 'prime256v1'
		});
		const projectRoot = await mkdtemp(
			join(tmpdir(), 'absolute-config-signing-')
		);
		temporaryDirectories.push(projectRoot);
		await mkdir(join(projectRoot, 'certs'));
		await writeFile(
			join(projectRoot, 'certs', 'certificate.pem'),
			createExpoTestCertificate()
		);
		const config = normalizeAbsoluteMobileConfig(
			{
				appId: 'com.example.product',
				appName: 'Product',
				engine: 'expo',
				server: { productionOrigin: 'https://api.example.com' },
				updates: {
					expoCodeSigning: {
						certificatePath: 'certs/certificate.pem',
						keyId: 'production-2026'
					},
					publicKeys: {
						main: publicKey
							.export({ format: 'der', type: 'spki' })
							.toString('base64')
					}
				}
			},
			projectRoot
		);

		expect(config.updates?.expoCodeSigning).toMatchObject({
			algorithm: 'rsa-v1_5-sha256',
			certificateSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
			keyId: 'production-2026'
		});
		const publicKeys = config.updates?.publicKeys;
		if (!publicKeys) throw new Error('Normalized update keys are missing.');
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					server: { productionOrigin: 'https://api.example.com' },
					updates: {
						expoCodeSigning: {
							certificatePath: 'certs/certificate.pem'
						},
						publicKeys
					}
				},
				projectRoot
			)
		).toThrow('only with mobile.engine: expo');
	});

	test('normalizes a signed update channel without accepting private material', () => {
		const { publicKey } = generateKeyPairSync('ec', {
			namedCurve: 'prime256v1'
		});
		const encoded = publicKey
			.export({ format: 'der', type: 'spki' })
			.toString('base64');
		const config = normalizeAbsoluteMobileConfig(
			{
				appId: 'com.example.product',
				appName: 'Product',
				server: { productionOrigin: 'https://api.example.com' },
				updates: { publicKeys: { 'production-2026': encoded } }
			},
			'/workspace'
		);

		expect(config.updates).toEqual({
			bootTimeoutMs: 20_000,
			channel: 'production',
			manifestUrl:
				'https://api.example.com/__absolute/mobile/updates/production/update.json',
			publicKeys: { 'production-2026': encoded }
		});
		expect(config.updateServer).toEqual({
			autoMount: true,
			expoCodeSigningKeys: {},
			health: {
				failureRate: 0.2,
				minimumReports: 20,
				secretEnv: 'ABSOLUTE_MOBILE_UPDATE_HEALTH_SECRET'
			},
			registryModule: 'mobile.update.ts'
		});
		expect(
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					server: { productionOrigin: 'https://api.example.com' },
					updates: {
						publicKeys: { 'production-2026': encoded },
						server: {
							health: {
								failureRate: 0.1,
								minimumReports: 50,
								secretEnv: 'UPDATE_HEALTH_SECRET'
							}
						}
					}
				},
				'/workspace'
			).updateServer?.health
		).toEqual({
			failureRate: 0.1,
			minimumReports: 50,
			secretEnv: 'UPDATE_HEALTH_SECRET'
		});
		const rollout = normalizeAbsoluteMobileConfig(
			{
				appId: 'com.example.product',
				appName: 'Product',
				server: { productionOrigin: 'https://api.example.com' },
				updates: {
					publicKeys: { 'production-2026': encoded },
					server: { rollout: { automatic: true } }
				}
			},
			'/workspace'
		).updateServer?.rollout;
		expect(rollout).toEqual({
			automatic: true,
			stages: [
				{
					maximumFailureRate: 0.05,
					minimumReports: 20,
					observationMs: 3_600_000,
					rollout: 0.05
				},
				{
					maximumFailureRate: 0.05,
					minimumReports: 100,
					observationMs: 21_600_000,
					rollout: 0.25
				},
				{
					maximumFailureRate: 0.05,
					minimumReports: 100,
					observationMs: 0,
					rollout: 1
				}
			]
		});
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					server: { productionOrigin: 'https://api.example.com' },
					updates: {
						publicKeys: { 'production-2026': encoded },
						server: { health: false, rollout: {} }
					}
				},
				'/workspace'
			)
		).toThrow('requires fleet health');
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					server: { productionOrigin: 'https://api.example.com' },
					updates: { publicKeys: {} }
				},
				'/workspace'
			)
		).toThrow('at least one key');
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					server: { productionOrigin: 'https://api.example.com' },
					updates: {
						manifestUrl: 'https://updates.example.com/update.json',
						publicKeys: { 'production-2026': encoded }
					}
				},
				'/workspace'
			)
		).toThrow('autoMount');
		expect(
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					server: { productionOrigin: 'https://api.example.com' },
					updates: {
						manifestUrl: 'https://updates.example.com/update.json',
						publicKeys: { 'production-2026': encoded },
						server: { autoMount: false }
					}
				},
				'/workspace'
			).updateServer?.autoMount
		).toBe(false);
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					server: { productionOrigin: 'https://api.example.com' },
					updates: {
						bootTimeoutMs: 4999,
						publicKeys: { 'production-2026': encoded }
					}
				},
				'/workspace'
			)
		).toThrow('bootTimeoutMs');
	});
	test('normalizes the Capacitor app without a route list', () => {
		const config = normalizeAbsoluteMobileConfig(
			{
				appId: 'com.example.product',
				appName: 'Product',
				deepLinks: {
					android: {
						sha256CertificateFingerprints: ['aa'.repeat(32)]
					},
					apple: { appIdPrefix: 'abcde12345' },
					hosts: ['APP.EXAMPLE.COM'],
					scheme: 'Product'
				},
				ios: { version: '1.4.0' },
				server: { productionOrigin: 'https://api.example.com' }
			},
			'/workspace'
		);

		expect(config).toMatchObject({
			androidCertificateFingerprints: [
				'AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA'
			],
			appId: 'com.example.product',
			appleAppIdPrefix: 'ABCDE12345',
			appName: 'Product',
			bundleDirectory: resolve('/workspace/.absolutejs/mobile/web'),
			deepLinkHosts: ['api.example.com', 'app.example.com'],
			deepLinkScheme: 'product',
			entry: '/',
			iosVersion: '1.4.0',
			nativeProjectDirectory: resolve('/workspace/mobile'),
			platforms: ['ios', 'android'],
			productionOrigin: 'https://api.example.com'
		});
	});

	test('validates the explicit iOS marketing version', () => {
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					ios: { version: 'v1' },
					server: { productionOrigin: 'https://example.com' }
				},
				'/workspace'
			)
		).toThrow('mobile.ios.version');
	});

	test('derives a native callback scheme from appId', () => {
		expect(
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.Example.Product',
					appName: 'Product',
					server: { productionOrigin: 'https://example.com' }
				},
				'/workspace'
			).deepLinkScheme
		).toBe('com.example.product');
	});

	test('rejects a remote production WebView and ambiguous app identity', () => {
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'Product',
					appName: 'Product',
					server: { productionOrigin: 'http://example.com/app' }
				},
				'/workspace'
			)
		).toThrow('reverse-domain');
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					server: { productionOrigin: 'http://example.com' }
				},
				'/workspace'
			)
		).toThrow('HTTPS');
	});

	test('allows HTTP only for an emulator loopback backend', () => {
		for (const productionOrigin of [
			'http://localhost:39080',
			'http://127.0.0.1:39080',
			'http://[::1]:39080'
		]) {
			expect(
				normalizeAbsoluteMobileConfig(
					{
						appId: 'com.example.product',
						appName: 'Product',
						server: { productionOrigin }
					},
					'/workspace'
				).productionOrigin
			).toBe(productionOrigin);
		}
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					server: { productionOrigin: 'http://192.168.1.20:39080' }
				},
				'/workspace'
			)
		).toThrow('HTTPS');
	});

	test('rejects unsafe hosts and malformed signing identities', () => {
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					deepLinks: { hosts: ['../outside'] },
					server: { productionOrigin: 'https://example.com' }
				},
				'/workspace'
			)
		).toThrow('valid hostnames');
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					deepLinks: {
						android: {
							sha256CertificateFingerprints: ['not-a-certificate']
						}
					},
					server: { productionOrigin: 'https://example.com' }
				},
				'/workspace'
			)
		).toThrow('SHA-256');
	});

	test('normalizes the experimental Expo shell and explicit native routes', () => {
		const config = normalizeAbsoluteMobileConfig(
			{
				appId: 'com.example.product',
				appName: 'Product',
				engine: 'expo',
				routes: { native: { '/scanner': 'mobile/native/scanner.tsx' } },
				server: { productionOrigin: 'https://example.com' }
			},
			'/workspace'
		);

		expect(config).toMatchObject({
			engine: 'expo',
			expoNativeRoutes: {
				'/scanner': resolve('/workspace/mobile/native/scanner.tsx')
			},
			expoSdkVersion: 57,
			nativeProjectDirectory: resolve(
				'/workspace/.absolutejs/mobile/expo'
			)
		});
	});

	test('normalizes parameterized and terminal-wildcard Expo native routes', () => {
		const config = normalizeAbsoluteMobileConfig(
			{
				appId: 'com.example.product',
				appName: 'Product',
				engine: 'expo',
				routes: {
					native: {
						'/files/*': 'mobile/native/files.tsx',
						'/products/:productId': 'mobile/native/product.tsx'
					}
				},
				server: { productionOrigin: 'https://example.com' }
			},
			'/workspace'
		);

		expect(config.expoNativeRoutes).toEqual({
			'/files/*': resolve('/workspace/mobile/native/files.tsx'),
			'/products/:productId': resolve(
				'/workspace/mobile/native/product.tsx'
			)
		});
	});

	test('rejects unsafe Expo native route ownership', () => {
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					engine: 'expo',
					routes: {
						native: { '/__absolute/native': 'native.tsx' }
					},
					server: { productionOrigin: 'https://example.com' }
				},
				'/workspace'
			)
		).toThrow('reserves /__absolute/native');
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					engine: 'expo',
					routes: { native: { '/*': 'native.tsx' } },
					server: { productionOrigin: 'https://example.com' }
				},
				'/workspace'
			)
		).toThrow('final segment after');
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					engine: 'expo',
					routes: {
						native: {
							'/account/:id': 'account.tsx',
							'/account/:name': 'other-account.tsx'
						}
					},
					server: { productionOrigin: 'https://example.com' }
				},
				'/workspace'
			)
		).toThrow('claim the same Expo route pattern');
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					engine: 'expo',
					routes: {
						native: { '/account/:bad-name': 'account.tsx' }
					},
					server: { productionOrigin: 'https://example.com' }
				},
				'/workspace'
			)
		).toThrow('invalid parameter');
		expect(() =>
			normalizeAbsoluteMobileConfig(
				{
					appId: 'com.example.product',
					appName: 'Product',
					engine: 'expo',
					routes: { native: { '/assets/:id': 'asset.tsx' } },
					server: { productionOrigin: 'https://example.com' }
				},
				'/workspace'
			)
		).toThrow('reserved path');
	});
});
