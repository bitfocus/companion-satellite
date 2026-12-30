import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Conf from 'conf'
import {
	AuthAccountError,
	AuthManager,
	DEFAULT_SESSION_TTL_MS,
	hashPassword,
	isValidPasswordHash,
	loadAuthFile,
	setAdminAccount,
	verifyPassword,
} from '../auth.js'
import { satelliteConfigSchema, type SatelliteConfig, type SatelliteConfigInstance } from '../config.js'

describe('password hashing', () => {
	it('verifies the password it was made from, and nothing else', async () => {
		const hash = await hashPassword('correct horse')

		expect(hash).toMatch(/^scrypt\$32768\$8\$1\$/)
		expect(isValidPasswordHash(hash)).toBe(true)
		expect(await verifyPassword('correct horse', hash)).toBe(true)
		expect(await verifyPassword('correct horsf', hash)).toBe(false)
	})

	it('salts each hash', async () => {
		expect(await hashPassword('password1')).not.toBe(await hashPassword('password1'))
	})

	it.each(['', 'plain', 'scrypt$1$8$1$c2FsdHNhbHQ=$a2V5a2V5a2V5a2V5a2V5', 'bcrypt$32768$8$1$a$b'])(
		'rejects the malformed hash %j',
		async (hash) => {
			expect(isValidPasswordHash(hash)).toBe(false)
			expect(await verifyPassword('password1', hash)).toBe(false)
		},
	)
})

describe('AuthManager', () => {
	let dir: string
	let appConfig: SatelliteConfigInstance
	let now: number

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satellite-auth-test-'))
		appConfig = new Conf<SatelliteConfig>({
			schema: satelliteConfigSchema,
			projectName: 'companion-satellite-test',
			cwd: dir,
		})
		now = 1_000_000
	})

	afterEach(() => {
		;(appConfig as any)._closeWatcher?.()
		fs.rmSync(dir, { recursive: true, force: true })
	})

	function createManager(fileAccounts: SatelliteConfig['authAccounts'] = []) {
		return new AuthManager(appConfig, fileAccounts, () => now)
	}

	it('refuses a first account which is not an admin', async () => {
		const auth = createManager()

		await expect(auth.createAccount('viewer', 'password1', 'readonly')).rejects.toMatchObject({ statusCode: 409 })
	})

	it('is disabled until an account exists', async () => {
		const auth = createManager()
		expect(auth.enabled).toBe(false)

		await auth.createAccount('admin', 'password1', 'admin')

		expect(auth.enabled).toBe(true)
		expect(auth.listAccounts()).toEqual([{ username: 'admin', role: 'admin', source: 'config' }])
		// Only the hash is saved
		expect(JSON.stringify(appConfig.get('authAccounts'))).not.toContain('password1')
	})

	it('is enabled by accounts from a file', async () => {
		const auth = createManager([{ username: 'ops', passwordHash: await hashPassword('password1'), role: 'admin' }])

		expect(auth.enabled).toBe(true)
		expect(auth.listAccounts()).toEqual([{ username: 'ops', role: 'admin', source: 'file' }])
	})

	it('logs in and validates the token', async () => {
		const auth = createManager()
		await auth.createAccount('admin', 'password2', 'admin')
		await auth.createAccount('viewer', 'password1', 'readonly')

		const login = await auth.login('viewer', 'password1')

		expect(login).toMatchObject({
			expiresAt: now + DEFAULT_SESSION_TTL_MS,
			account: { username: 'viewer', role: 'readonly' },
		})
		expect(auth.validateToken(login!.token)).toEqual({ username: 'viewer', role: 'readonly' })
		expect(auth.validateToken(`${login!.token}x`)).toBeNull()
	})

	it.each([
		['wrong password', 'admin', 'password2'],
		['unknown username', 'nobody', 'password1'],
	])('refuses a login with a %s', async (_name, username, password) => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')

		expect(await auth.login(username, password)).toBeNull()
	})

	it('expires sessions, with a shorter time when asked', async () => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')
		const short = await auth.login('admin', 'password1', 5 * 60 * 1000)
		const long = await auth.login('admin', 'password1')

		now += 5 * 60 * 1000
		expect(auth.validateToken(short!.token)).toBeNull()
		expect(auth.validateToken(long!.token)).not.toBeNull()

		now += DEFAULT_SESSION_TTL_MS
		expect(auth.validateToken(long!.token)).toBeNull()
	})

	it('ends a session on logout', async () => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')
		const login = await auth.login('admin', 'password1')

		auth.logout(login!.token)

		expect(auth.validateToken(login!.token)).toBeNull()
	})

	it.each([
		['password changes', async (auth: AuthManager) => auth.updateAccount('viewer', { password: 'password3' })],
		['role changes', async (auth: AuthManager) => auth.updateAccount('viewer', { role: 'admin' })],
		['account is deleted', async (auth: AuthManager) => auth.deleteAccount('viewer')],
	])('ends the sessions of an account when its %s', async (_name, change) => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')
		await auth.createAccount('viewer', 'password2', 'readonly')
		const viewer = await auth.login('viewer', 'password2')
		const admin = await auth.login('admin', 'password1')

		await change(auth)

		expect(auth.validateToken(viewer!.token)).toBeNull()
		expect(auth.validateToken(admin!.token)).not.toBeNull()
	})

	it('ends sessions when the config is changed elsewhere', async () => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')
		const login = await auth.login('admin', 'password1')

		appConfig.set('authAccounts', [
			{ username: 'admin', passwordHash: await hashPassword('other-pass'), role: 'admin' },
		])

		expect(auth.validateToken(login!.token)).toBeNull()
	})

	it('changes a password', async () => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')

		await auth.updateAccount('admin', { password: 'password9' })

		expect(await auth.login('admin', 'password1')).toBeNull()
		expect(await auth.login('admin', 'password9')).not.toBeNull()
	})

	it.each([
		['a duplicate username', async (auth: AuthManager) => auth.createAccount('admin', 'password1', 'admin'), 409],
		['an invalid username', async (auth: AuthManager) => auth.createAccount('a b', 'password1', 'admin'), 400],
		['a short password', async (auth: AuthManager) => auth.createAccount('other', 'short', 'admin'), 400],
		[
			'changing an unknown account',
			async (auth: AuthManager) => auth.updateAccount('nobody', { role: 'admin' }),
			404,
		],
		[
			'demoting the last admin',
			async (auth: AuthManager) => auth.updateAccount('admin', { role: 'readonly' }),
			409,
		],
		['deleting the last admin', async (auth: AuthManager) => auth.deleteAccount('admin'), 409],
	])('refuses %s', async (_name, change, statusCode) => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')
		await auth.createAccount('viewer', 'password2', 'readonly')

		const error = await Promise.resolve()
			.then(async () => change(auth))
			.catch((e) => e)

		expect(error).toBeInstanceOf(AuthAccountError)
		expect(error.statusCode).toBe(statusCode)
		expect(auth.listAccounts()).toHaveLength(2)
	})

	it('allows deleting the only account, which turns off the login', async () => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')

		auth.deleteAccount('admin')

		expect(auth.enabled).toBe(false)
	})

	it('creates an admin account to recover access', async () => {
		const auth = createManager()

		await setAdminAccount(appConfig, 'admin', 'password1')

		expect(auth.listAccounts()).toEqual([{ username: 'admin', role: 'admin', source: 'config' }])
		expect(await auth.login('admin', 'password1')).not.toBeNull()
	})

	it('resets the password and role of an existing account to recover access, ending its sessions', async () => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')
		await auth.createAccount('viewer', 'password2', 'readonly')
		const session = await auth.login('viewer', 'password2')

		await setAdminAccount(appConfig, 'viewer', 'password3')

		expect(auth.listAccounts()).toEqual([
			{ username: 'admin', role: 'admin', source: 'config' },
			{ username: 'viewer', role: 'admin', source: 'config' },
		])
		expect(auth.validateToken(session!.token)).toBeNull()
		expect(await auth.login('viewer', 'password3')).not.toBeNull()
	})

	it('refuses to recover access with a short password', async () => {
		await expect(setAdminAccount(appConfig, 'admin', 'short')).rejects.toBeInstanceOf(AuthAccountError)
		expect(appConfig.get('authAccounts')).toEqual([])
	})

	it('counts admins from the file, and refuses to change file accounts', async () => {
		const auth = createManager([{ username: 'ops', passwordHash: await hashPassword('password1'), role: 'admin' }])
		await auth.createAccount('admin', 'password2', 'admin')

		// The file admin is enough, so the config admin can go
		await auth.updateAccount('admin', { role: 'readonly' })

		await expect(auth.updateAccount('ops', { role: 'readonly' })).rejects.toMatchObject({ statusCode: 409 })
		expect(() => auth.deleteAccount('ops')).toThrow(AuthAccountError)
		await expect(auth.createAccount('ops', 'password3', 'admin')).rejects.toMatchObject({ statusCode: 409 })
	})

	it('checks there is an admin to manage the accounts', async () => {
		const viewer = { username: 'viewer', passwordHash: await hashPassword('password1'), role: 'readonly' as const }
		expect(() => createManager().checkHasAdmin()).not.toThrow()
		expect(() => createManager([viewer]).checkHasAdmin()).toThrow(AuthAccountError)

		appConfig.set('authAccounts', [
			{ username: 'admin', passwordHash: await hashPassword('password2'), role: 'admin' },
		])
		expect(() => createManager([viewer]).checkHasAdmin()).not.toThrow()

		// A config admin hidden by a readonly file account of the same name doesn't count
		appConfig.set('authAccounts', [
			{ username: 'viewer', passwordHash: await hashPassword('password2'), role: 'admin' },
		])
		expect(() => createManager([viewer]).checkHasAdmin()).toThrow(AuthAccountError)

		// Readonly config accounts left from when an auth file gave the admin
		appConfig.set('authAccounts', [viewer])
		expect(() => createManager().checkHasAdmin()).toThrow(AuthAccountError)
	})

	it('ignores config accounts hidden by a file account when counting admins', async () => {
		const passwordHash = await hashPassword('password1')
		appConfig.set('authAccounts', [
			{ username: 'ops', passwordHash, role: 'admin' },
			{ username: 'backup', passwordHash, role: 'admin' },
		])
		const auth = createManager([{ username: 'ops', passwordHash, role: 'readonly' }])

		expect(() => auth.deleteAccount('backup')).toThrow(AuthAccountError)
		await expect(auth.updateAccount('backup', { role: 'readonly' })).rejects.toMatchObject({ statusCode: 409 })
	})

	it('ends sessions on a role change, even once the role is changed back', async () => {
		const auth = createManager()
		await auth.createAccount('admin', 'password1', 'admin')
		await auth.createAccount('ops', 'password1', 'admin')
		const { token } = (await auth.login('ops', 'password1'))!

		await auth.updateAccount('ops', { role: 'readonly' })
		await auth.updateAccount('ops', { role: 'admin' })

		expect(auth.validateToken(token)).toBeNull()
	})
})

describe('loadAuthFile', () => {
	let dir: string

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satellite-auth-file-test-'))
	})

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true })
	})

	function writeFile(content: unknown): string {
		const filePath = path.join(dir, 'auth.json')
		fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content))
		return filePath
	}

	it('loads hashed and plaintext passwords, warning about plaintext ones', async () => {
		const passwordHash = await hashPassword('password1')
		const filePath = writeFile({
			accounts: [
				{ username: 'ops', passwordHash, role: 'admin' },
				{ username: 'viewer', password: 'password2', role: 'readonly' },
			],
		})

		const { accounts, warnings } = await loadAuthFile(filePath)

		expect(accounts[0]).toEqual({ username: 'ops', passwordHash, role: 'admin' })
		expect(accounts[1].role).toBe('readonly')
		expect(await verifyPassword('password2', accounts[1].passwordHash)).toBe(true)
		expect(warnings).toEqual(['Auth file account 2 (viewer) has a plaintext password. Use passwordHash instead'])
	})

	it.each([
		['not json', '{'],
		['no accounts list', {}],
		['an unknown role', { accounts: [{ username: 'a', password: 'password1', role: 'owner' }] }],
		['no password', { accounts: [{ username: 'a', role: 'admin' }] }],
		['both passwords', { accounts: [{ username: 'a', password: 'password1', passwordHash: 'x', role: 'admin' }] }],
		['an invalid hash', { accounts: [{ username: 'a', passwordHash: 'x', role: 'admin' }] }],
		['a short password', { accounts: [{ username: 'a', password: 'short', role: 'admin' }] }],
		['an invalid username', { accounts: [{ username: 'a b', password: 'password1', role: 'admin' }] }],
		['an unknown field', { accounts: [{ username: 'a', password: 'password1', role: 'admin', extra: 1 }] }],
		[
			'a duplicate username',
			{
				accounts: [
					{ username: 'a', password: 'password1', role: 'admin' },
					{ username: 'a', password: 'password2', role: 'admin' },
				],
			},
		],
	])('refuses a file with %s', async (_name, content) => {
		await expect(loadAuthFile(writeFile(content))).rejects.toThrow(/auth file/i)
	})

	it('refuses a missing file', async () => {
		await expect(loadAuthFile(path.join(dir, 'missing.json'))).rejects.toThrow(/Failed to read auth file/)
	})
})
