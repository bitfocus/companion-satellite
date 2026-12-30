import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import type { AddressInfo } from 'net'
import Conf from 'conf'
import { RestServer } from '../rest.js'
import { updateConfig } from '../apiTypes.js'
import { satelliteConfigSchema, type SatelliteConfig } from '../config.js'

describe('REST config routes', () => {
	let dir: string
	let appConfig: Conf<SatelliteConfig>
	let server: http.Server
	let baseUrl: string

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satellite-rest-test-'))
		appConfig = new Conf<SatelliteConfig>({
			schema: satelliteConfigSchema,
			projectName: 'companion-satellite-test',
			cwd: dir,
		})

		// Only the config routes are exercised, so the other dependencies are never used
		const rest = new RestServer(dir, appConfig, {} as any, {} as any, {} as any, {} as any)
		server = http.createServer((rest as any).app.callback())
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})

	afterEach(async () => {
		await new Promise((resolve) => server.close(resolve))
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
		expect(appConfig.get('remotePort')).toBe(16622)
	})

	it('saves nothing when the config schema rejects part of an update', () => {
		expect(() => updateConfig(appConfig, { host: 'other-host', port: 16622.5 })).toThrow()

		expect(appConfig.get('remoteIp')).toBe('127.0.0.1')
		expect(appConfig.get('remotePort')).toBe(16622)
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
