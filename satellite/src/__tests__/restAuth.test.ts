import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { FastifyInstance, InjectOptions } from 'fastify'
import Conf from 'conf'
import { RestServer } from '../rest.js'
import { AuthManager } from '../auth.js'
import { generateOpenApiSpec } from '../openapiSpec.js'
import { satelliteConfigSchema, type SatelliteConfig, type SatelliteConfigInstance } from '../config.js'

interface Route {
	method: string
	path: string
}

/** Valid requests for the routes which need more than an empty json body, so that they get past validation */
const REQUESTS: Record<string, Partial<InjectOptions>> = {
	'POST /api/host': { payload: { host: 'companion.local' } },
	'POST /api/port': { payload: { port: 16622 } },
	'DELETE /api/trusted-servers': { query: { address: 'tcp://companion.local:16622' } },
	'POST /api/auth/accounts': { payload: { username: 'new-user', password: 'password9', role: 'admin' } },
	'PUT /api/auth/accounts/{username}': { url: '/api/auth/accounts/admin', payload: { role: 'admin' } },
	'DELETE /api/auth/accounts/{username}': { url: '/api/auth/accounts/viewer' },
	'POST /api/surfaces/rescan': { payload: undefined },
	'POST /api/update-info/dismiss': { payload: undefined },
	'POST /api/auth/logout': { payload: undefined },
}

/** Routes anyone can use, even when the api needs a login */
const PUBLIC_ROUTES = new Set(['GET /api/auth/status', 'POST /api/auth/login'])
/** Routes which aren't for changing anything, so a readonly account can use them */
const READONLY_ROUTES = new Set(['POST /api/auth/logout'])
/** Reading routes which only an admin may use */
const ADMIN_READ_ROUTES = new Set(['GET /api/auth/accounts'])

describe('REST api authentication', () => {
	let routes: Route[]
	let dir: string
	let appConfig: SatelliteConfigInstance
	let auth: AuthManager
	let server: FastifyInstance

	beforeAll(async () => {
		const spec = await generateOpenApiSpec()
		routes = Object.entries<Record<string, unknown>>(spec.paths).flatMap(([routePath, operations]) =>
			Object.keys(operations).map((method) => ({ method: method.toUpperCase(), path: `/api${routePath}` })),
		)
	})

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satellite-rest-auth-test-'))
		appConfig = new Conf<SatelliteConfig>({
			schema: satelliteConfigSchema,
			projectName: 'companion-satellite-test',
			cwd: dir,
		})
		auth = new AuthManager(appConfig)

		const client = {
			connected: false,
			companionVersion: null,
			companionApiVersion: null,
			companionUnsupported: false,
			publicKey: Buffer.alloc(32),
			fingerprint: '00',
			encryptionState: 'disconnected',
			serverEncryptionOptions: null,
			serverFingerprint: null,
			securityOptions: { pinnedFingerprint: null },
			approved: null,
			securityError: null,
		}
		const surfaceManager = {
			getOpenSurfacesInfo: () => [],
			getAvailablePluginsInfo: () => [],
			scanForSurfaces: () => undefined,
		}
		const updateChecker = { getInfo: () => null, dismiss: () => undefined }
		const usageStatistics = { buildPayload: () => ({}) }
		const rest = new RestServer(
			dir,
			appConfig,
			client as any,
			surfaceManager as any,
			updateChecker as any,
			usageStatistics as any,
			auth,
		)
		server = rest.createApp()
		await server.ready()
	})

	afterEach(async () => {
		await server.close()
		;(appConfig as any)._closeWatcher?.()
		fs.rmSync(dir, { recursive: true, force: true })
	})

	async function request(route: Route, token?: string) {
		const key = `${route.method} ${route.path}`
		return server.inject({
			method: route.method as InjectOptions['method'],
			url: route.path,
			payload: route.method === 'GET' ? undefined : {},
			...REQUESTS[key],
			headers: token ? { authorization: `Bearer ${token}` } : {},
		})
	}

	async function login(username: string, password: string) {
		const res = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
		return { status: res.statusCode, body: res.json() }
	}

	async function createAccounts() {
		await auth.createAccount('admin', 'password1', 'admin')
		await auth.createAccount('viewer', 'password2', 'readonly')
	}

	it('needs no login while there are no accounts', async () => {
		expect((await server.inject({ url: '/api/auth/status' })).json()).toEqual({ authEnabled: false, account: null })
		expect((await server.inject({ url: '/api/config' })).statusCode).toBe(200)
		// Even with an old token
		expect(
			(await server.inject({ url: '/api/config', headers: { authorization: 'Bearer old-token' } })).statusCode,
		).toBe(200)
	})

	it('creates the first account without a login, after which one is needed', async () => {
		const res = await server.inject({
			method: 'POST',
			url: '/api/auth/accounts',
			payload: { username: 'admin', password: 'password1', role: 'admin' },
		})
		expect(res.statusCode).toBe(200)
		expect(res.json()).toEqual({ username: 'admin', role: 'admin', source: 'config' })

		expect((await server.inject({ url: '/api/config' })).statusCode).toBe(401)
	})

	it('logs in, and uses the token', async () => {
		await createAccounts()

		const { status, body } = await login('viewer', 'password2')

		expect(status).toBe(200)
		expect(body.account).toEqual({ username: 'viewer', role: 'readonly' })
		expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now())

		const headers = { authorization: `Bearer ${body.token}` }
		expect((await server.inject({ url: '/api/config', headers })).statusCode).toBe(200)
		expect((await server.inject({ url: '/api/auth/status', headers })).json()).toEqual({
			authEnabled: true,
			account: { username: 'viewer', role: 'readonly' },
		})
	})

	it.each([
		['wrong password', 'admin', 'password2'],
		['unknown username', 'nobody', 'password1'],
	])('refuses a login with a %s', async (_name, username, password) => {
		await createAccounts()

		const { status, body } = await login(username, password)

		expect(status).toBe(401)
		expect(body).toEqual({ statusCode: 401, error: 'Unauthorized', message: 'Wrong username or password' })
	})

	it('rate limits logins', async () => {
		await createAccounts()

		const statuses: number[] = []
		for (let i = 0; i < 11; i++) statuses.push((await login('admin', 'wrong-pass')).status)

		expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401))
		expect(statuses[10]).toBe(429)
	})

	it('ends the session on logout', async () => {
		await createAccounts()
		const { body } = await login('admin', 'password1')
		const headers = { authorization: `Bearer ${body.token}` }

		expect((await server.inject({ method: 'POST', url: '/api/auth/logout', headers })).statusCode).toBe(200)

		expect((await server.inject({ url: '/api/config', headers })).statusCode).toBe(401)
		expect((await server.inject({ url: '/api/auth/status', headers })).json()).toEqual({
			authEnabled: true,
			account: null,
		})
	})

	it('refuses every route without a valid token once there are accounts, other than the public ones', async () => {
		await createAccounts()

		for (const route of routes.filter((route) => !PUBLIC_ROUTES.has(`${route.method} ${route.path}`))) {
			for (const token of [undefined, 'invalid-token']) {
				const res = await request(route, token)
				expect({ route, token, status: res.statusCode }).toEqual({ route, token, status: 401 })
			}
		}
	})

	it('lets a readonly account read, and refuses it anything else', async () => {
		await createAccounts()

		for (const route of routes.filter((route) => !PUBLIC_ROUTES.has(`${route.method} ${route.path}`))) {
			const key = `${route.method} ${route.path}`
			const allowed = (route.method === 'GET' && !ADMIN_READ_ROUTES.has(key)) || READONLY_ROUTES.has(key)
			// Logged in for each, as logging out ends the session. Not through the api, which rate limits logins
			const session = await auth.login('viewer', 'password2')

			const res = await request(route, session!.token)

			if (allowed) {
				expect({ key, status: res.statusCode }).toEqual({ key, status: 200 })
			} else {
				expect({ key, status: res.statusCode, code: res.json().code }).toEqual({
					key,
					status: 403,
					code: 'ADMIN_REQUIRED',
				})
			}
		}
	})

	it('lets an admin use every route', async () => {
		await createAccounts()

		for (const route of routes) {
			const key = `${route.method} ${route.path}`
			if (key === 'POST /api/auth/login') continue
			// Some routes delete accounts, so they are put back
			for (const username of ['viewer', 'new-user']) {
				if (auth.listAccounts().some((account) => account.username === username)) auth.deleteAccount(username)
			}
			await auth.createAccount('viewer', 'password2', 'readonly')
			// Logged in for each, as logging out ends the session. Not through the api, which rate limits logins
			const session = await auth.login('admin', 'password1')

			const res = await request(route, session!.token)

			// Removing a trusted server which isn't there is the only expected failure
			const expected = key === 'DELETE /api/trusted-servers' ? 404 : 200
			expect({ key, status: res.statusCode }).toEqual({ key, status: expected })
		}
	})

	it('reports account errors with their status', async () => {
		await createAccounts()
		const { body } = await login('admin', 'password1')
		const headers = { authorization: `Bearer ${body.token}` }

		const duplicate = await server.inject({
			method: 'POST',
			url: '/api/auth/accounts',
			headers,
			payload: { username: 'viewer', password: 'password3', role: 'admin' },
		})
		expect(duplicate.statusCode).toBe(409)

		const unknown = await server.inject({ method: 'DELETE', url: '/api/auth/accounts/nobody', headers })
		expect(unknown.statusCode).toBe(404)

		const lastAdmin = await server.inject({
			method: 'PUT',
			url: '/api/auth/accounts/admin',
			headers,
			payload: { role: 'readonly' },
		})
		expect(lastAdmin.statusCode).toBe(409)
		expect(lastAdmin.json().message).toBe('There must be at least one admin account')
	})
})
