import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'crypto'
import fs from 'fs/promises'
import { z } from 'zod'
import type { AuthAccountConfig, SatelliteConfigInstance } from './config.js'

/**
 * Accounts for the http api.
 *
 * Accounts are either saved in the config (managed through the api or the desktop app), or loaded from an auth file
 * given at startup, which can't be changed while running. While there are no accounts at all, the api needs no login.
 *
 * Logging in gives a random token, which is sent as a bearer token. Sessions are only kept in memory, so restarting
 * logs everyone out. Changing an account's password or role, or deleting it, ends its sessions.
 */

export type AuthRole = 'admin' | 'readonly'

export const AUTH_ROLES: readonly AuthRole[] = ['admin', 'readonly']

/** Who a request was made by */
export interface AuthIdentity {
	/** Null when the api needs no login, as there are no accounts */
	username: string | null
	role: AuthRole
}

export interface AuthAccountInfo {
	username: string
	role: AuthRole
	/** config: managed through the ui or api. file: from the auth file, which can't be changed while running */
	source: 'config' | 'file'
}

export interface AuthLoginResult {
	token: string
	/** In ms since the epoch */
	expiresAt: number
	account: { username: string; role: AuthRole }
}

/** A request to change accounts which can't be done. statusCode is the http status to respond with */
export class AuthAccountError extends Error {
	constructor(
		message: string,
		readonly statusCode: 400 | 404 | 409,
	) {
		super(message)
		this.name = 'AuthAccountError'
	}
}

export const USERNAME_PATTERN = /^[A-Za-z0-9._@-]{1,64}$/
export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 1024

/** How long a login lasts, unless a shorter time is asked for */
export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const MIN_SESSION_TTL_MS = 60 * 1000
/** The oldest sessions of an account are ended beyond this many */
const MAX_SESSIONS_PER_ACCOUNT = 50

export function validateUsername(username: string): void {
	if (typeof username !== 'string' || !USERNAME_PATTERN.test(username))
		throw new AuthAccountError('Usernames must be 1 to 64 characters, of letters, numbers and any of . _ @ -', 400)
}

export function validateRole(role: string): asserts role is AuthRole {
	if (!AUTH_ROLES.includes(role as AuthRole)) throw new AuthAccountError('The role must be admin or readonly', 400)
}

export function validatePassword(password: string): void {
	if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH)
		throw new AuthAccountError(`Passwords must be at least ${PASSWORD_MIN_LENGTH} characters`, 400)
}

// Password hashing. The parameters are stored in the hash, so they can be raised later without breaking old hashes
const SCRYPT_N = 2 ** 15
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEY_LENGTH = 32
const SCRYPT_PREFIX = 'scrypt'

async function scrypt(password: string, salt: Buffer, keyLength: number, options: ScryptOptions): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scryptCallback(password, salt, keyLength, options, (err, key) => (err ? reject(err) : resolve(key)))
	})
}

function scryptOptions(N: number, r: number, p: number): ScryptOptions {
	// The default memory limit is only just too small for these parameters
	return { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }
}

/**
 * Hash a password for storing, as `scrypt$N$r$p$<salt>$<hash>`, with the salt and hash in base64
 */
export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(16)
	const key = await scrypt(password, salt, SCRYPT_KEY_LENGTH, scryptOptions(SCRYPT_N, SCRYPT_R, SCRYPT_P))
	return [SCRYPT_PREFIX, SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64'), key.toString('base64')].join('$')
}

interface ParsedHash {
	N: number
	r: number
	p: number
	salt: Buffer
	key: Buffer
}

function parsePasswordHash(hash: string): ParsedHash | null {
	const parts = hash.split('$')
	if (parts.length !== 6 || parts[0] !== SCRYPT_PREFIX) return null

	const [N, r, p] = parts.slice(1, 4).map(Number)
	const salt = Buffer.from(parts[4], 'base64')
	const key = Buffer.from(parts[5], 'base64')
	const isPowerOfTwo = Number.isInteger(N) && N > 1 && (N & (N - 1)) === 0
	if (
		!isPowerOfTwo ||
		N > 2 ** 20 ||
		!Number.isInteger(r) ||
		r < 1 ||
		r > 32 ||
		!Number.isInteger(p) ||
		p < 1 ||
		p > 16
	)
		return null
	if (salt.length < 8 || key.length < 16) return null

	return { N, r, p, salt, key }
}

export function isValidPasswordHash(hash: string): boolean {
	return parsePasswordHash(hash) !== null
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
	const parsed = parsePasswordHash(hash)
	if (!parsed) return false

	const key = await scrypt(password, parsed.salt, parsed.key.length, scryptOptions(parsed.N, parsed.r, parsed.p))
	return timingSafeEqual(key, parsed.key)
}

/** Checked against when logging in with an unknown username, so that a login takes as long either way */
let dummyHash: Promise<string> | undefined

const AuthFileSchema = z.object({
	accounts: z.array(
		z
			.object({
				username: z.string(),
				password: z.string().optional(),
				passwordHash: z.string().optional(),
				role: z.enum(['admin', 'readonly']),
			})
			.strict(),
	),
})

/**
 * Load the accounts of an auth file. Throws if the file is invalid, so that Satellite doesn't start with the api open
 * @returns The accounts, and warnings to log
 */
export async function loadAuthFile(filePath: string): Promise<{ accounts: AuthAccountConfig[]; warnings: string[] }> {
	let raw: unknown
	try {
		raw = JSON.parse(await fs.readFile(filePath, 'utf8'))
	} catch (e) {
		throw new Error(`Failed to read auth file "${filePath}": ${e instanceof Error ? e.message : e}`, { cause: e })
	}

	const parsed = AuthFileSchema.safeParse(raw)
	if (!parsed.success) {
		throw new Error(`Auth file "${filePath}" is invalid: ${z.prettifyError(parsed.error)}`)
	}

	const accounts: AuthAccountConfig[] = []
	const warnings: string[] = []
	const fail = (message: string): never => {
		throw new Error(`Auth file "${filePath}" is invalid: ${message}`)
	}

	for (const [index, entry] of parsed.data.accounts.entries()) {
		const label = `account ${index + 1} (${entry.username})`
		try {
			validateUsername(entry.username)
		} catch (e) {
			fail(`${label}: ${e instanceof Error ? e.message : e}`)
		}
		if (accounts.some((account) => account.username === entry.username)) fail(`${label}: duplicate username`)

		let passwordHash: string
		if (entry.passwordHash !== undefined && entry.password !== undefined) {
			fail(`${label}: give either password or passwordHash, not both`)
		}
		if (entry.passwordHash !== undefined) {
			if (!isValidPasswordHash(entry.passwordHash)) fail(`${label}: passwordHash is not a valid hash`)
			passwordHash = entry.passwordHash
		} else if (entry.password !== undefined) {
			try {
				validatePassword(entry.password)
			} catch (e) {
				fail(`${label}: ${e instanceof Error ? e.message : e}`)
			}
			warnings.push(`Auth file ${label} has a plaintext password. Use passwordHash instead`)
			passwordHash = await hashPassword(entry.password)
		} else {
			fail(`${label}: needs a password or passwordHash`)
		}

		accounts.push({ username: entry.username, passwordHash: passwordHash!, role: entry.role })
	}

	return { accounts, warnings }
}

/**
 * Make an account an admin with this password, creating it if needed. This is for recovering access, so it bypasses
 * the api, and works on the config directly
 */
export async function setAdminAccount(
	appConfig: SatelliteConfigInstance,
	username: string,
	password: string,
): Promise<void> {
	validateUsername(username)
	validatePassword(password)
	const passwordHash = await hashPassword(password)

	const accounts = appConfig.get('authAccounts') ?? []
	const account: AuthAccountConfig = { username, passwordHash, role: 'admin' }
	appConfig.set(
		'authAccounts',
		accounts.some((existing) => existing.username === username)
			? accounts.map((existing) => (existing.username === username ? account : existing))
			: [...accounts, account],
	)
}

interface Session {
	username: string
	/** The password hash and role of the account at login. If either has changed since, the session has ended */
	passwordHash: string
	role: AuthRole
	expiresAt: number
}

function hashToken(token: string): string {
	return createHash('sha256').update(token).digest('hex')
}

export class AuthManager {
	readonly #appConfig: SatelliteConfigInstance
	readonly #fileAccounts: readonly AuthAccountConfig[]
	/** By the sha256 of the token, so that the tokens themselves aren't kept */
	readonly #sessions = new Map<string, Session>()
	readonly #now: () => number

	/**
	 * @param fileAccounts The accounts from the auth file, if there is one
	 * @param now For tests
	 */
	constructor(
		appConfig: SatelliteConfigInstance,
		fileAccounts: readonly AuthAccountConfig[] = [],
		now: () => number = Date.now,
	) {
		this.#appConfig = appConfig
		this.#fileAccounts = fileAccounts
		this.#now = now
	}

	/**
	 * Check that some account can manage the others, as nobody could log in to fix it otherwise. This can happen when
	 * the auth file has no admin, or when the config's accounts relied on an admin from an auth file no longer used.
	 * The desktop app manages accounts without logging in, so it doesn't need this
	 */
	checkHasAdmin(): void {
		if (!this.#hasAdmin(this.#configAccounts())) {
			throw new AuthAccountError(
				this.#fileAccounts.length > 0
					? 'The auth file needs an admin account, as the config has none'
					: 'The config has accounts but no admin, so nobody could manage them. Add an admin with an auth file, or remove authAccounts from the config',
				400,
			)
		}
	}

	/** Whether these config accounts, together with the file accounts, leave an admin. Or no accounts at all */
	#hasAdmin(configAccounts: readonly AuthAccountConfig[]): boolean {
		const fileNames = new Set(this.#fileAccounts.map((account) => account.username))
		// A config account with the name of a file account is hidden by it
		const all = [...this.#fileAccounts, ...configAccounts.filter((account) => !fileNames.has(account.username))]
		return all.length === 0 || all.some((account) => account.role === 'admin')
	}

	#configAccounts(): AuthAccountConfig[] {
		return this.#appConfig.get('authAccounts') ?? []
	}

	#findAccount(username: string): (AuthAccountConfig & { source: 'config' | 'file' }) | undefined {
		// File accounts win, in case the config gained an account of the same name while the file wasn't in use
		const fileAccount = this.#fileAccounts.find((account) => account.username === username)
		if (fileAccount) return { ...fileAccount, source: 'file' }
		const configAccount = this.#configAccounts().find((account) => account.username === username)
		if (configAccount) return { ...configAccount, source: 'config' }
		return undefined
	}

	/** Whether the api needs a login, which is whenever there are any accounts */
	get enabled(): boolean {
		return this.#fileAccounts.length > 0 || this.#configAccounts().length > 0
	}

	listAccounts(): AuthAccountInfo[] {
		const fileNames = new Set(this.#fileAccounts.map((account) => account.username))
		return [
			...this.#fileAccounts.map((account) => ({
				username: account.username,
				role: account.role,
				source: 'file' as const,
			})),
			...this.#configAccounts()
				.filter((account) => !fileNames.has(account.username))
				.map((account) => ({ username: account.username, role: account.role, source: 'config' as const })),
		]
	}

	async login(username: string, password: string, ttlMs?: number): Promise<AuthLoginResult | null> {
		const account = this.#findAccount(username)
		if (!account) {
			dummyHash ??= hashPassword(randomBytes(16).toString('hex'))
			await verifyPassword(password, await dummyHash)
			return null
		}
		if (!(await verifyPassword(password, account.passwordHash))) return null

		const now = this.#now()
		const ttl = Math.min(Math.max(ttlMs ?? DEFAULT_SESSION_TTL_MS, MIN_SESSION_TTL_MS), DEFAULT_SESSION_TTL_MS)
		const token = randomBytes(32).toString('base64url')
		const expiresAt = now + ttl

		this.#pruneSessions(account.username)
		this.#sessions.set(hashToken(token), {
			username: account.username,
			passwordHash: account.passwordHash,
			role: account.role,
			expiresAt,
		})

		return { token, expiresAt, account: { username: account.username, role: account.role } }
	}

	/** Remove expired sessions, and the oldest of an account's sessions beyond the limit */
	#pruneSessions(username: string): void {
		const now = this.#now()
		const accountSessions: [string, Session][] = []
		for (const [key, session] of this.#sessions) {
			if (session.expiresAt <= now) this.#sessions.delete(key)
			else if (session.username === username) accountSessions.push([key, session])
		}

		accountSessions.sort((a, b) => a[1].expiresAt - b[1].expiresAt)
		for (const [key] of accountSessions.slice(
			0,
			Math.max(0, accountSessions.length - MAX_SESSIONS_PER_ACCOUNT + 1),
		)) {
			this.#sessions.delete(key)
		}
	}

	/**
	 * Check a token from a login
	 * @returns Who it belongs to, or null if it is invalid, expired or its account has changed
	 */
	validateToken(token: string): AuthIdentity | null {
		const key = hashToken(token)
		const session = this.#sessions.get(key)
		if (!session) return null

		const account = this.#findAccount(session.username)
		if (
			session.expiresAt <= this.#now() ||
			!account ||
			account.passwordHash !== session.passwordHash ||
			account.role !== session.role
		) {
			this.#sessions.delete(key)
			return null
		}

		return { username: account.username, role: account.role }
	}

	logout(token: string): void {
		this.#sessions.delete(hashToken(token))
	}

	async createAccount(username: string, password: string, role: AuthRole): Promise<AuthAccountInfo> {
		validateUsername(username)
		validatePassword(password)
		validateRole(role)
		if (this.#findAccount(username)) throw new AuthAccountError('An account with this username already exists', 409)

		const passwordHash = await hashPassword(password)
		// Checked again, as another account may have been added while hashing
		if (this.#findAccount(username)) throw new AuthAccountError('An account with this username already exists', 409)

		this.#saveAccounts([...this.#configAccounts(), { username, passwordHash, role }])
		return { username, role, source: 'config' }
	}

	/**
	 * Change the role or password of an account. This ends its sessions
	 */
	async updateAccount(username: string, changes: { role?: AuthRole; password?: string }): Promise<AuthAccountInfo> {
		this.#getChangeableAccount(username)
		if (changes.password !== undefined) validatePassword(changes.password)
		if (changes.role !== undefined) validateRole(changes.role)
		const passwordHash = changes.password !== undefined ? await hashPassword(changes.password) : undefined

		// Looked up again, as it may have changed while hashing
		this.#getChangeableAccount(username)
		const accounts = this.#configAccounts().map((account) =>
			account.username === username
				? {
						...account,
						...(passwordHash !== undefined ? { passwordHash } : {}),
						...(changes.role !== undefined ? { role: changes.role } : {}),
					}
				: account,
		)
		this.#saveAccounts(accounts)
		// End its sessions now, rather than when they are next used, so that changing the role back doesn't revive them
		this.#endSessions(username)

		const account = accounts.find((account) => account.username === username)!
		return { username, role: account.role, source: 'config' }
	}

	deleteAccount(username: string): void {
		this.#getChangeableAccount(username)
		this.#saveAccounts(this.#configAccounts().filter((account) => account.username !== username))
		this.#endSessions(username)
	}

	#endSessions(username: string): void {
		for (const [key, session] of this.#sessions) {
			if (session.username === username) this.#sessions.delete(key)
		}
	}

	#getChangeableAccount(username: string): AuthAccountConfig {
		const account = this.#findAccount(username)
		if (!account) throw new AuthAccountError('No account has this username', 404)
		if (account.source === 'file')
			throw new AuthAccountError('This account is from the auth file, so it can only be changed there', 409)
		return account
	}

	/**
	 * Save the accounts of the config, as long as that leaves an admin. Removing every account is allowed, which makes
	 * the api need no login again
	 */
	#saveAccounts(accounts: AuthAccountConfig[]): void {
		if (!this.#hasAdmin(accounts)) {
			throw new AuthAccountError('There must be at least one admin account', 409)
		}
		this.#appConfig.set('authAccounts', accounts)
	}
}
