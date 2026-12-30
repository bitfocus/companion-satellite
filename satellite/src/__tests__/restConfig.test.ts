import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { AddressInfo } from 'net'
import type { FastifyInstance } from 'fastify'
import Conf from 'conf'
import { RestServer } from '../rest.js'
import { AuthManager } from '../auth.js'
import { updateConfig } from '../apiTypes.js'
import { satelliteConfigSchema, type SatelliteConfig } from '../config.js'

describe('REST config routes', () => {
	let dir: string
	let appConfig: Conf<SatelliteConfig>
	let server: FastifyInstance
	let baseUrl: string

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satellite-rest-test-'))
		appConfig = new Conf<SatelliteConfig>({
			schema: satelliteConfigSchema,
			projectName: 'companion-satellite-test',
			cwd: dir,
		})

		// The other dependencies are only used by routes these tests don't call
		const client = { connected: true }
		const surfaceManager = { scanForSurfaces: () => undefined }
		const updateChecker = { dismiss: () => undefined }
		const rest = new RestServer(
			dir,
			appConfig,
			client as any,
			surfaceManager as any,
			updateChecker as any,
			{} as any,
			new AuthManager(appConfig),
		)
		server = rest.createApp()
		await server.listen({ port: 0, host: '127.0.0.1' })
		baseUrl = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`
	})

	afterEach(async () => {
		await server.close()
		;(appConfig as any)._closeWatcher?.()
		fs.rmSync(dir, { recursive: true, force: true })
	})

	async function post(body: unknown): Promise<{ status: number; text: string }> {
		const res = await fetch(`${baseUrl}/api/config`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		})
		return { status: res.status, text: await res.text() }
	}

	it('saves an update of a single field', async () => {
		const res = await post({ bitmapCacheSize: 'off' })

		expect(res.status).toBe(200)
		expect(appConfig.get('bitmapCacheSize')).toBe('off')
	})

	it.each([
		['an invalid field', { host: 'other-host', port: 16622, bitmapCacheSize: 'invalid' }],
		['a fractional port', { host: 'other-host', port: 16622.5 }],
		['an unknown protocol', { host: 'other-host', protocol: 'udp' }],
	])('rejects %s without saving any of the request', async (_name, body) => {
		const res = await post(body)

		expect(res.status).toBe(400)
		expect(appConfig.get('remoteIp')).toBe('127.0.0.1')
		expect(appConfig.get('remotePort')).toBe(16622)
	})

	it.each([
		['json', 'application/json', JSON.stringify({ port: 12345 })],
		['text', 'text/plain', '12345'],
	])('saves the port posted as %s to /api/port', async (_name, contentType, body) => {
		const res = await fetch(`${baseUrl}/api/port`, {
			method: 'POST',
			headers: { 'content-type': contentType },
			body,
		})

		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
		expect(await res.text()).toBe('OK')
		expect(appConfig.get('remotePort')).toBe(12345)
	})

	it.each([
		['json', 'application/json', JSON.stringify({ port: 12345.5 })],
		['text', 'text/plain', '12345.5'],
	])('refuses a fractional port posted as %s to /api/port', async (_name, contentType, body) => {
		const res = await fetch(`${baseUrl}/api/port`, {
			method: 'POST',
			headers: { 'content-type': contentType },
			body,
		})

		expect(res.status).toBe(400)
		// Errors are json, as the spec says, even from the plain text routes
		expect(res.headers.get('content-type')).toMatch(/^application\/json/)
		expect(await res.json()).toMatchObject({ statusCode: 400, message: 'Invalid port' })
		expect(appConfig.get('remotePort')).toBe(16622)
	})

	it.each(['/api/surfaces/rescan', '/api/update-info/dismiss'])(
		'accepts an empty json body for %s, which takes no body',
		async (url) => {
			const res = await fetch(`${baseUrl}${url}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
			})
			expect(res.status).toBe(200)
		},
	)

	it.each(['/api/surfaces/rescan', '/api/update-info/dismiss'])(
		'accepts an empty form body for %s, which takes no body',
		async (url) => {
			const res = await fetch(`${baseUrl}${url}`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: '',
			})
			expect(res.status).toBe(200)
		},
	)

	it('still refuses a body of another type', async () => {
		const res = await fetch(`${baseUrl}/api/surfaces/rescan`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'a=1',
		})
		expect(res.status).toBe(415)
	})

	it('still refuses an empty json body where one is needed', async () => {
		const res = await fetch(`${baseUrl}/api/config`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
		})
		expect(res.status).toBe(400)
	})

	it('still answers the legacy /api/connected', async () => {
		const res = await fetch(`${baseUrl}/api/connected`)

		expect(res.status).toBe(200)
		expect(await res.json()).toBe(true)
	})

	it('saves nothing when the config schema rejects part of an update', () => {
		expect(() => updateConfig(appConfig, { host: 'other-host', port: 16622.5 })).toThrow()

		expect(appConfig.get('remoteIp')).toBe('127.0.0.1')
		expect(appConfig.get('remotePort')).toBe(16622)
	})

	const FINGERPRINT = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':')

	it('pins a fingerprint for the address saved with it, as Companion does when adopting a satellite', async () => {
		const res = await post({
			host: 'Companion.local',
			port: 16622,
			encryptionRequired: true,
			pinnedServerFingerprint: FINGERPRINT.replaceAll(':', '').toLowerCase(),
		})

		expect(res.status).toBe(200)
		const body = JSON.parse(res.text)
		expect(body).toMatchObject({ encryptionRequired: true, pinnedServerFingerprint: FINGERPRINT })
		expect(appConfig.get('trustedServers')).toEqual({
			'tcp://companion.local:16622': {
				fingerprint: FINGERPRINT,
				source: 'manual',
				addedAt: expect.any(Number),
				lastConnectedAt: null,
			},
		})
	})

	it('keeps pins per full address, and shows the one for the current address', async () => {
		await post({ host: 'first', port: 16622, pinnedServerFingerprint: FINGERPRINT })
		expect(JSON.parse((await post({ host: 'second' })).text).pinnedServerFingerprint).toBeNull()

		// Another Companion on the same host, on another port
		expect(JSON.parse((await post({ host: 'first', port: 16700 })).text).pinnedServerFingerprint).toBeNull()
		expect(JSON.parse((await post({ host: 'FIRST', port: 16622 })).text).pinnedServerFingerprint).toBe(FINGERPRINT)

		// Companions behind one reverse proxy, under different paths
		await post({ protocol: 'ws', wsAddress: 'ws://proxy/a/', pinnedServerFingerprint: FINGERPRINT })
		expect(JSON.parse((await post({ wsAddress: 'ws://proxy/b' })).text).pinnedServerFingerprint).toBeNull()
		expect(JSON.parse((await post({ wsAddress: 'WS://Proxy:80/a' })).text).pinnedServerFingerprint).toBe(
			FINGERPRINT,
		)
	})

	it('lists and removes trusted servers', async () => {
		await post({ host: 'first', pinnedServerFingerprint: FINGERPRINT })

		const list = await (await fetch(`${baseUrl}/api/trusted-servers`)).json()
		expect(list).toEqual([
			expect.objectContaining({ address: 'tcp://first:16622', fingerprint: FINGERPRINT, source: 'manual' }),
		])

		const remove = await fetch(
			`${baseUrl}/api/trusted-servers?address=${encodeURIComponent('tcp://first:16622')}`,
			{
				method: 'DELETE',
			},
		)
		expect(remove.status).toBe(200)
		expect(appConfig.get('trustedServers')).toEqual({})

		const missing = await fetch(`${baseUrl}/api/trusted-servers?address=nope`, { method: 'DELETE' })
		expect(missing.status).toBe(404)
	})

	it('clears a pin with null', async () => {
		await post({ host: 'first', pinnedServerFingerprint: FINGERPRINT })
		const res = await post({ pinnedServerFingerprint: null })

		expect(res.status).toBe(200)
		expect(appConfig.get('trustedServers')).toEqual({})
	})

	it.each([['not hex'], ['AB:CD'], [123]])('rejects an invalid fingerprint %s', async (value) => {
		const res = await post({ host: 'other-host', pinnedServerFingerprint: value })

		expect(res.status).toBe(400)
		expect(appConfig.get('remoteIp')).toBe('127.0.0.1')
	})

	it('does not reveal the secret key', async () => {
		const res = await fetch(`${baseUrl}/api/config`)
		expect(await res.text()).not.toContain('clientSecretKey')
	})

	describe('POST /api/surfaces/plugins/enabled', () => {
		async function postPlugins(body: string): Promise<number> {
			const res = await fetch(`${baseUrl}/api/surfaces/plugins/enabled`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body,
			})
			return res.status
		}

		it('saves the enabled state of plugins', async () => {
			expect(await postPlugins(JSON.stringify({ loupedeck: false }))).toBe(200)

			expect(appConfig.get('surfacePluginsEnabled')).toMatchObject({
				loupedeck: false,
				'elgato-stream-deck': true,
			})
		})

		it.each([
			['null', 'null'],
			['an array', '[true]'],
			['a non-boolean value', JSON.stringify({ loupedeck: 'no' })],
		])('rejects %s', async (_name, body) => {
			const before = appConfig.get('surfacePluginsEnabled')

			expect(await postPlugins(body)).toBe(400)
			expect(appConfig.get('surfacePluginsEnabled')).toEqual(before)
		})
	})
})
