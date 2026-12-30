import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import type { AddressInfo } from 'net'
import type { FastifyInstance } from 'fastify'
import Conf from 'conf'
import { RestServer } from '../rest.js'
import { AuthManager } from '../auth.js'
import { satelliteConfigSchema, type SatelliteConfig } from '../config.js'
import { checkRestAccess, isAllowedHostname, type RestAccessRequest } from '../restGuard.js'

describe('isAllowedHostname', () => {
	it.each([
		'127.0.0.1',
		'192.168.1.20',
		'[::1]',
		'[fe80::1]',
		'localhost',
		'LOCALHOST',
		'localhost.',
		'satellitepi',
		'SatellitePi.local',
		'satellitepi.local.',
	])('allows %s', (hostname) => {
		expect(isAllowedHostname(hostname, 'satellitepi')).toBe(true)
	})

	it.each([
		'evil.example.com',
		'satellitepi.evil.example.com',
		'localhost.evil.example.com',
		'other.local',
		'1.2.3.4.nip.io',
	])('refuses %s', (hostname) => {
		expect(isAllowedHostname(hostname, 'satellitepi')).toBe(false)
	})

	it('allows the full and short names of a machine with a fully qualified hostname', () => {
		expect(isAllowedHostname('satellite.example.com', 'satellite.example.com')).toBe(true)
		expect(isAllowedHostname('satellite', 'satellite.example.com')).toBe(true)
		expect(isAllowedHostname('satellite.local', 'satellite.example.com')).toBe(true)
	})
})

describe('checkRestAccess', () => {
	const options = { allowAnyHost: false, machineHostname: 'satellitepi' }

	function request(props: Partial<RestAccessRequest>): RestAccessRequest {
		return { method: 'GET', host: '192.168.1.20:9999', origin: undefined, secFetchSite: undefined, ...props }
	}

	it('allows requests from clients which are not browsers', () => {
		expect(checkRestAccess(request({ method: 'POST' }), options)).toBeNull()
		expect(checkRestAccess(request({ method: 'POST', host: undefined }), options)).toBeNull()
	})

	it('allows the web ui on the default http port, where the host has no port', () => {
		const req = request({
			method: 'POST',
			host: 'localhost',
			origin: 'http://localhost',
			secFetchSite: 'same-origin',
		})
		expect(checkRestAccess(req, options)).toBeNull()
	})

	it.each([
		['the default port', 'satellite.example.com', 'https://satellite.example.com'],
		['another port', 'satellite.example.com:8443', 'https://satellite.example.com:8443'],
	])('allows the web ui to make changes through an https reverse proxy on %s', (_name, host, origin) => {
		const req = request({ method: 'POST', host, origin, secFetchSite: 'same-origin' })
		expect(checkRestAccess(req, { ...options, allowAnyHost: true })).toBeNull()
	})

	it('allows the web ui to make changes', () => {
		const req = request({ method: 'POST', origin: 'http://192.168.1.20:9999', secFetchSite: 'same-origin' })
		expect(checkRestAccess(req, options)).toBeNull()
	})

	it.each([
		['another website', { origin: 'http://evil.example.com' }],
		['another port of this machine', { origin: 'http://192.168.1.20:8000' }],
		['an opaque origin', { origin: 'null' }],
		['a cross-site request without an origin', { secFetchSite: 'cross-site' }],
		['a same-site request without an origin', { secFetchSite: 'same-site' }],
		['an https page on another port', { host: 'localhost', origin: 'https://localhost:8443' }],
		['an https page on the default port', { origin: 'https://192.168.1.20' }],
		['a matching origin marked as cross-site', { origin: 'http://192.168.1.20:9999', secFetchSite: 'cross-site' }],
	])('refuses changes from %s', (_name, props) => {
		expect(checkRestAccess(request({ method: 'POST', ...props }), options)?.code).toBe('CROSS_ORIGIN')
	})

	it('allows reads from other websites, as the browser does not let them see the response', () => {
		expect(checkRestAccess(request({ origin: 'http://evil.example.com' }), options)).toBeNull()
	})

	it('refuses a hostname which is not of this machine', () => {
		// As happens after DNS rebinding, where the browser thinks this is the same site as the page
		const req = request({ host: 'evil.example.com:9999', origin: 'http://evil.example.com:9999' })
		expect(checkRestAccess(req, options)?.code).toBe('HOST_NOT_ALLOWED')
		expect(checkRestAccess({ ...req, method: 'POST' }, options)?.code).toBe('HOST_NOT_ALLOWED')
	})

	it('allows any hostname when enabled, but still refuses changes from other websites', () => {
		const anyHost = { ...options, allowAnyHost: true }
		expect(checkRestAccess(request({ host: 'satellite.example.com:9999' }), anyHost)).toBeNull()

		const crossSite = request({
			method: 'POST',
			host: 'satellite.example.com:9999',
			origin: 'http://evil.example.com',
		})
		expect(checkRestAccess(crossSite, anyHost)?.code).toBe('CROSS_ORIGIN')
	})
})

describe('RestServer access guard', () => {
	let dir: string
	let appConfig: Conf<SatelliteConfig>
	let server: FastifyInstance
	let port: number

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satellite-rest-guard-test-'))
		fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>')
		appConfig = new Conf<SatelliteConfig>({
			schema: satelliteConfigSchema,
			projectName: 'companion-satellite-test',
			cwd: dir,
		})

		const surfaceManager = { scanForSurfaces: () => undefined }
		const rest = new RestServer(
			dir,
			appConfig,
			{} as any,
			surfaceManager as any,
			{} as any,
			{} as any,
			new AuthManager(appConfig),
		)
		server = rest.createApp()
		await server.listen({ port: 0, host: '127.0.0.1' })
		port = (server.server.address() as AddressInfo).port
	})

	afterEach(async () => {
		await server.close()
		;(appConfig as any)._closeWatcher?.()
		fs.rmSync(dir, { recursive: true, force: true })
	})

	/** Make a request with any headers, as fetch doesn't allow setting Host */
	async function send(
		method: string,
		urlPath: string,
		headers: Record<string, string>,
		body?: string,
	): Promise<{ status: number; text: string }> {
		return new Promise((resolve, reject) => {
			const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
				let text = ''
				res.on('data', (chunk) => (text += chunk))
				res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
			})
			req.on('error', reject)
			req.end(body)
		})
	}

	it('refuses a text/plain post from another website, as a form could send', async () => {
		const res = await send(
			'POST',
			'/api/host',
			{ 'content-type': 'text/plain', origin: 'http://evil.example.com' },
			'evil.example.com',
		)

		expect(res.status).toBe(403)
		expect(JSON.parse(res.text)).toMatchObject({ code: 'CROSS_ORIGIN' })
		expect(appConfig.get('remoteIp')).toBe('127.0.0.1')
	})

	it('refuses a post without a body from another website', async () => {
		const res = await send('POST', '/api/surfaces/rescan', { origin: 'http://evil.example.com' })
		expect(res.status).toBe(403)
	})

	it('refuses the api through a rebound hostname, but still serves the ui', async () => {
		const host = `evil.example.com:${port}`
		const api = await send('GET', '/api/config', { host })
		expect(api.status).toBe(403)
		expect(JSON.parse(api.text)).toMatchObject({ code: 'HOST_NOT_ALLOWED' })

		// Other spellings of the path must not get around the guard
		for (const spelling of ['/API/CONFIG', '/api/config/']) {
			const res = await send('GET', spelling, { host })
			expect(res.status).toBe(403)
			expect(JSON.parse(res.text)).toMatchObject({ code: 'HOST_NOT_ALLOWED' })
		}

		const ui = await send('GET', '/', { host })
		expect(ui.status).toBe(200)
	})

	it('matches paths ignoring case and a trailing slash, as the previous server did', async () => {
		const host = `127.0.0.1:${port}`
		for (const spelling of ['/API/CONFIG', '/api/config/']) {
			expect((await send('GET', spelling, { host })).status).toBe(200)
		}
		const res = await send('POST', '/api/host/', { host, 'content-type': 'text/plain' }, 'companion2.local')
		expect(res.status).toBe(200)
		expect(appConfig.get('remoteIp')).toBe('companion2.local')
	})

	it('allows a rebound hostname once any hostname is allowed', async () => {
		appConfig.set('restAllowAnyHost', true)

		const res = await send('GET', '/api/config', { host: `satellite.example.com:${port}` })
		expect(res.status).toBe(200)
		expect(JSON.parse(res.text)).toMatchObject({ httpAllowAnyHost: true })
	})

	it('allows the web ui and other clients to make changes', async () => {
		const fromUi = await send(
			'POST',
			'/api/config',
			{ 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' },
			JSON.stringify({ host: 'companion.local' }),
		)
		expect(fromUi.status).toBe(200)
		expect(appConfig.get('remoteIp')).toBe('companion.local')

		const fromScript = await send('POST', '/api/host', { 'content-type': 'text/plain' }, 'companion2.local')
		expect(fromScript.status).toBe(200)
		expect(appConfig.get('remoteIp')).toBe('companion2.local')
	})
})
