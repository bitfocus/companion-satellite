import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Noise from 'noise-handshake'
import { MAX_CLIENT_INFO_LENGTH } from '@companion-app/satellite-protocol/constants'
// eslint-disable-next-line n/no-missing-import
import CipherState from 'noise-handshake/cipher.js'
// eslint-disable-next-line n/no-missing-import
import { generateKeyPair } from 'noise-handshake/dh.js'
import { CompanionSatelliteClient, type CompanionSatelliteSocketFactory } from '../client/client.js'
import type {
	ICompanionSatelliteClient,
	ICompanionSatelliteClientOptions,
	SomeConnectionDetails,
} from '../client/socketImplementations.js'
import {
	buildSatelliteNoisePrologue,
	encodeSatelliteTcpFrame,
	normaliseSatelliteKeyFingerprint,
	SatelliteTcpFrameReader,
} from '@companion-app/satellite-protocol/encryption'
import { formatSatelliteKeyFingerprintSync, satelliteKeyPairFromSecret } from '../client/noiseSession.js'

const PROTOCOL = 'Noise_XX_25519_ChaChaPoly_BLAKE2b'
const BEGIN = 'BEGIN CompanionVersion="5.3.0" ApiVersion="1.18.0"'

const TCP: SomeConnectionDetails = { mode: 'tcp', host: '127.0.0.1', port: 16622 }
const WS: SomeConnectionDetails = { mode: 'ws', url: 'ws://127.0.0.1:16623' }

/**
 * Plays the part of Companion: sends BEGIN and CAPS, and when asked, does the responder side of the handshake, the
 * same way as Companion does
 */
class FakeCompanion implements ICompanionSatelliteClient {
	readonly serverKeyPair = generateKeyPair()
	readonly mode: 'tcp' | 'ws'

	/** Lines received in plaintext, and decrypted */
	readonly plaintextLines: string[] = []
	readonly encryptedLines: string[] = []
	/** Noise messages received */
	readonly noiseMessages: Buffer[] = []
	destroyed = false
	ended = false

	beginLine = BEGIN
	capsLine = `CAPS SUBSCRIPTIONS=1 ENCRYPTION="${PROTOCOL},plaintext"`
	approved = true

	#plaintextBuffer = ''
	#frameReader = new SatelliteTcpFrameReader(65535)
	#noise: Noise | null = null
	#step = 0
	#tx: CipherState | null = null
	#rx: CipherState | null = null
	#encryptedBuffer = ''

	clientStaticKey: Buffer | null = null

	constructor(
		private readonly options: ICompanionSatelliteClientOptions,
		details: SomeConnectionDetails,
	) {
		this.mode = details.mode
	}

	connect(sendHello = true): void {
		this.options.onConnect()
		if (sendHello) {
			this.sendPlaintext(`${this.beginLine}\n`)
			this.sendPlaintext(`${this.capsLine}\n`)
		}
	}

	sendPlaintext(text: string): void {
		this.options.onData(Buffer.from(text), false)
	}

	/** Encrypt and send part of the line stream */
	sendEncrypted(text: string | Buffer): void {
		if (!this.#tx) throw new Error('not encrypted')
		this.#sendNoise(Buffer.from(this.#tx.encrypt(Buffer.from(text))))
	}

	#sendNoise(message: Buffer): void {
		if (this.mode === 'tcp') {
			this.options.onData(Buffer.from(encodeSatelliteTcpFrame(message)), true)
		} else {
			this.options.onData(message, true)
		}
	}

	write(data: string | Uint8Array): void {
		if (this.#noise || this.#tx) {
			if (typeof data === 'string') throw new Error('Plaintext written after ENCRYPT-START OK')
			const messages = (this.mode === 'tcp' ? this.#frameReader.push(data).messages : [data]).map((m) =>
				Buffer.from(m),
			)
			for (const message of messages) this.#receiveNoise(message)
			return
		}

		if (typeof data !== 'string') throw new Error('Bytes written in plaintext')
		this.#plaintextBuffer += data
		let i
		while ((i = this.#plaintextBuffer.indexOf('\n')) !== -1) {
			const line = this.#plaintextBuffer.slice(0, i)
			this.#plaintextBuffer = this.#plaintextBuffer.slice(i + 1)
			this.plaintextLines.push(line)
			if (line.startsWith('ENCRYPT-START')) this.#startEncryption(line)
		}
	}

	#startEncryption(line: string): void {
		this.#noise = new Noise('XX', false, this.serverKeyPair)
		this.#noise.initialise(buildSatelliteNoisePrologue(BEGIN, this.capsLine, line))
		this.sendPlaintext('ENCRYPT-START OK\n')
	}

	#receiveNoise(message: Buffer): void {
		this.noiseMessages.push(message)
		const noise = this.#noise
		if (noise) {
			this.#step++
			noise.recv(message)
			if (this.#step === 1) {
				this.#sendNoise(Buffer.from(noise.send()))
			} else {
				this.clientStaticKey = Buffer.from(noise.rs!)
				this.#tx = new CipherState(noise.tx!)
				this.#rx = new CipherState(noise.rx!)
				this.#noise = null
				this.sendEncrypted(`${BEGIN}\n`)
				this.sendEncrypted(`CAPS SUBSCRIPTIONS=1 APPROVED=${this.approved ? 1 : 0}\n`)
			}
			return
		}

		this.#encryptedBuffer += Buffer.from(this.#rx!.decrypt(message)).toString()
		let i
		while ((i = this.#encryptedBuffer.indexOf('\n')) !== -1) {
			this.encryptedLines.push(this.#encryptedBuffer.slice(0, i))
			this.#encryptedBuffer = this.#encryptedBuffer.slice(i + 1)
		}
	}

	get serverFingerprint(): string {
		return formatSatelliteKeyFingerprintSync(this.serverKeyPair.publicKey)
	}

	close(): void {
		this.options.onClose()
	}
	end(): void {
		this.ended = true
	}
	destroy(): void {
		this.destroyed = true
	}
}

function createClient(): { client: CompanionSatelliteClient; sockets: FakeCompanion[] } {
	const sockets: FakeCompanion[] = []
	const socketFactory: CompanionSatelliteSocketFactory = (options, details) => {
		const socket = new FakeCompanion(options, details)
		sockets.push(socket)
		return socket
	}

	const client = new CompanionSatelliteClient({ socketFactory })
	if (process.env.DEBUG_SAT) client.on('log', (l) => console.log(l))
	return { client, sockets }
}

const flush = async () => new Promise((resolve) => setImmediate(resolve))

describe('CompanionSatelliteClient encryption', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	it.each([
		['tcp', TCP],
		['websocket', WS],
	])('encrypts the session over %s when Companion offers it', async (_name, details) => {
		const { client, sockets } = createClient()
		const connected = vi.fn()
		client.on('connected', connected)

		await client.connect(details)
		const companion = sockets[0]
		companion.connect()
		await flush()

		expect(companion.plaintextLines).toEqual([`ENCRYPT-START PROTOCOL="${PROTOCOL}"`])
		expect(connected).toHaveBeenCalledOnce()
		expect(client.encryptionState).toBe('encrypted')
		expect(client.approved).toBe(true)
		expect(client.serverFingerprint).toBe(companion.serverFingerprint)
		expect(companion.clientStaticKey?.equals(client.publicKey)).toBe(true)
		expect(client.securityError).toBeNull()

		// Everything after the handshake is encrypted
		vi.advanceTimersByTime(100)
		expect(companion.encryptedLines).toContain('PING')
		expect(companion.plaintextLines).toHaveLength(1)
	})

	it('decrypts lines split across messages, including inside a character', async () => {
		const { client, sockets } = createClient()
		await client.connect(TCP)
		const companion = sockets[0]
		companion.connect()
		await flush()

		const draws = vi.fn()
		client.on('draw', draws)

		const text = Buffer.from('KEY-STATE DEVICEID=dév KEY=1 COLOR=#ff0000\n')
		const split = text.indexOf(Buffer.from('é')) + 1
		companion.sendEncrypted(text.subarray(0, 5))
		companion.sendEncrypted(text.subarray(5, split))
		expect(draws).not.toHaveBeenCalled()
		companion.sendEncrypted(text.subarray(split))

		expect(draws).toHaveBeenCalledOnce()
		expect(draws.mock.calls[0][0]).toMatchObject({ deviceId: 'dév', keyIndex: 1, color: '#ff0000' })
	})

	it('stays unencrypted with a Companion which does not support encryption', async () => {
		const { client, sockets } = createClient()
		const connected = vi.fn()
		client.on('connected', connected)

		await client.connect(TCP)
		const companion = sockets[0]
		companion.capsLine = 'CAPS SUBSCRIPTIONS=1'
		companion.connect()
		await flush()

		expect(connected).toHaveBeenCalledOnce()
		expect(client.encryptionState).toBe('plaintext')
		expect(client.serverEncryptionOptions).toBeNull()
		expect(companion.plaintextLines).toEqual([])
	})

	it('refuses a Companion without encryption when encryption is required', async () => {
		const { client, sockets } = createClient()
		client.setSecurityOptions({ requireEncryption: true })
		const connected = vi.fn()
		client.on('connected', connected)

		await client.connect(TCP)
		const companion = sockets[0]
		companion.capsLine = 'CAPS SUBSCRIPTIONS=1'
		companion.connect()
		await flush()

		expect(connected).not.toHaveBeenCalled()
		expect(companion.destroyed).toBe(true)
		expect(client.securityError?.code).toBe('encryption-unavailable')
	})

	it('reports when Companion requires a protocol this client does not support', async () => {
		const { client, sockets } = createClient()
		await client.connect(TCP)
		const companion = sockets[0]
		companion.capsLine = 'CAPS SUBSCRIPTIONS=1 ENCRYPTION="Noise_XX_448_AESGCM_SHA512"'
		companion.connect()
		await flush()

		expect(companion.destroyed).toBe(true)
		expect(client.securityError?.code).toBe('no-common-protocol')
		expect(client.securityError?.message).toContain('Noise_XX_448_AESGCM_SHA512')
	})

	it('connects when the pinned key matches', async () => {
		const { client, sockets } = createClient()
		await client.connect(TCP)
		const companion = sockets[0]
		client.setSecurityOptions({ pinnedFingerprint: companion.serverFingerprint })
		companion.connect()
		await flush()

		expect(client.encryptionState).toBe('encrypted')
		expect(client.securityError).toBeNull()
	})

	it('refuses a key which does not match the pinned one, before revealing its own', async () => {
		const { client, sockets } = createClient()
		client.setSecurityOptions({ pinnedFingerprint: normaliseSatelliteKeyFingerprint('ab'.repeat(32)) })
		const connected = vi.fn()
		client.on('connected', connected)

		await client.connect(TCP)
		const companion = sockets[0]
		companion.connect()
		await flush()

		expect(connected).not.toHaveBeenCalled()
		expect(companion.destroyed).toBe(true)
		expect(client.securityError).toMatchObject({
			code: 'server-key-mismatch',
			expectedFingerprint: normaliseSatelliteKeyFingerprint('ab'.repeat(32)),
			receivedFingerprint: companion.serverFingerprint,
		})
		expect(client.serverFingerprint).toBe(companion.serverFingerprint)
		// Only the first handshake message was sent, not the one carrying the client key
		expect(companion.noiseMessages).toHaveLength(1)
		expect(companion.clientStaticKey).toBeNull()
	})

	it('does not continue unencrypted when the key is pinned, even if Companion appears not to support encryption', async () => {
		const { client, sockets } = createClient()
		client.setSecurityOptions({ pinnedFingerprint: normaliseSatelliteKeyFingerprint('ab'.repeat(32)) })

		await client.connect(TCP)
		const companion = sockets[0]
		companion.capsLine = 'CAPS SUBSCRIPTIONS=1 ENCRYPTION="plaintext"'
		companion.connect()
		await flush()

		expect(companion.destroyed).toBe(true)
		expect(client.securityError?.code).toBe('encryption-unavailable')
	})

	it('reports the encrypted session, so that its key can be pinned', async () => {
		const { client, sockets } = createClient()
		const session = vi.fn()
		client.on('encryptedSession', session)

		await client.connect(TCP)
		const companion = sockets[0]
		companion.connect()
		await flush()

		expect(session).toHaveBeenCalledWith({
			fingerprint: companion.serverFingerprint,
			approved: true,
			connectionDetails: TCP,
		})

		// Storing it as the pin doesn't reconnect, as it matches
		client.setSecurityOptions({ pinnedFingerprint: companion.serverFingerprint })
		expect(sockets).toHaveLength(1)
	})

	it('reports a session which is waiting for approval as not approved', async () => {
		const { client, sockets } = createClient()
		const session = vi.fn()
		client.on('encryptedSession', session)

		await client.connect(TCP)
		const companion = sockets[0]
		companion.approved = false
		companion.connect()
		await flush()

		expect(client.encryptionState).toBe('encrypted')
		expect(client.approved).toBe(false)
		expect(session).toHaveBeenCalledWith(expect.objectContaining({ approved: false }))
	})

	it('reconnects when encryption becomes required during a plaintext session', async () => {
		const { client, sockets } = createClient()
		await client.connect(TCP)
		sockets[0].capsLine = 'CAPS SUBSCRIPTIONS=1'
		sockets[0].connect()
		await flush()
		expect(client.encryptionState).toBe('plaintext')

		client.setSecurityOptions({ requireEncryption: true })
		expect(sockets).toHaveLength(2)
		expect(sockets[0].destroyed).toBe(true)
	})

	it('reports a connection closed straight after the handshake as rejected', async () => {
		const { client, sockets } = createClient()
		await client.connect(TCP)
		const companion = sockets[0]

		// Answer the handshake, but close instead of sending BEGIN, as Companion does for a blocked key
		companion.connect()
		await flush()
		expect(client.encryptionState).toBe('encrypted')

		const second = createClient()
		await second.client.connect(TCP)
		const blocked = second.sockets[0]
		const sendEncrypted = vi.spyOn(blocked, 'sendEncrypted').mockImplementation(() => {})
		blocked.connect()
		await flush()
		expect(sendEncrypted).toHaveBeenCalled()
		blocked.close()

		expect(second.client.securityError?.code).toBe('rejected')
	})

	it('does not send anything while waiting for ENCRYPT-START OK', async () => {
		const { client, sockets } = createClient()
		await client.connect(TCP)
		const companion = sockets[0]
		const write = vi.spyOn(companion, 'write').mockImplementation(() => {})

		companion.connect()
		expect(write).toHaveBeenCalledTimes(1) // ENCRYPT-START

		vi.advanceTimersByTime(500)
		expect(write).toHaveBeenCalledTimes(1)
	})

	it('does not exchange surface traffic before CAPS decides whether to encrypt', async () => {
		const { client, sockets } = createClient()
		client.setSecurityOptions({ requireEncryption: true })
		await client.connect(TCP)
		const companion = sockets[0]
		const draws = vi.fn()
		client.on('draw', draws)

		// BEGIN, but CAPS is held back
		companion.connect(false)
		companion.sendPlaintext(`${BEGIN}\n`)

		client.pincodeKey('dev1', 4)
		companion.sendPlaintext('KEY-STATE DEVICEID=dev1 KEY=1 COLOR=#ff0000\n')

		expect(companion.plaintextLines).toEqual([])
		expect(draws).not.toHaveBeenCalled()
	})
})

describe('CompanionSatelliteClient CLIENT-INFO', () => {
	const INFO = { name: 'Studio "A"', appName: 'Companion Satellite', appVersion: '1.2.3' }
	const INFO_LINE = 'CLIENT-INFO NAME="Studio \\"A\\"" APP_NAME="Companion Satellite" APP_VERSION="1.2.3"'

	it('is sent inside the encrypted session once connected', async () => {
		const { client, sockets } = createClient()
		client.setClientInfo(INFO)
		await client.connect(TCP)
		const companion = sockets[0]
		companion.connect()
		await flush()

		expect(companion.encryptedLines).toContain(INFO_LINE)
		expect(companion.plaintextLines.filter((l) => l.startsWith('CLIENT-INFO'))).toEqual([])
	})

	it('is sent again when it changes, with every field', async () => {
		const { client, sockets } = createClient()
		client.setClientInfo(INFO)
		await client.connect(TCP)
		const companion = sockets[0]
		companion.connect()
		await flush()

		client.setClientInfo({ ...INFO, name: 'Stage left' })

		expect(companion.encryptedLines.filter((l) => l.startsWith('CLIENT-INFO'))).toEqual([
			INFO_LINE,
			'CLIENT-INFO NAME="Stage left" APP_NAME="Companion Satellite" APP_VERSION="1.2.3"',
		])
	})

	it('is not sent to a Companion older than API 1.18.0', async () => {
		const { client, sockets } = createClient()
		client.setClientInfo(INFO)
		await client.connect(TCP)
		const companion = sockets[0]
		companion.beginLine = 'BEGIN CompanionVersion="5.2.0" ApiVersion="1.17.0"'
		companion.capsLine = 'CAPS SUBSCRIPTIONS=1'
		companion.connect()
		await flush()
		client.setClientInfo({ ...INFO, name: 'Stage left' })

		expect(client.connected).toBe(true)
		expect(companion.plaintextLines.filter((l) => l.startsWith('CLIENT-INFO'))).toEqual([])
	})

	it('fits each value on one line, within the length Companion accepts', async () => {
		const { client, sockets } = createClient()
		client.setClientInfo({ ...INFO, name: ` Studio\nA${'x'.repeat(200)}` })
		await client.connect(TCP)
		const companion = sockets[0]
		companion.connect()
		await flush()

		const line = companion.encryptedLines.find((l) => l.startsWith('CLIENT-INFO'))
		expect(line).toContain(`NAME="Studio A${'x'.repeat(MAX_CLIENT_INFO_LENGTH - 'Studio A'.length)}"`)
	})
})

describe('satellite key pair', () => {
	it('derives the same public key from a stored secret key', () => {
		const first = satelliteKeyPairFromSecret(undefined)
		const second = satelliteKeyPairFromSecret(Buffer.from(first.secretKey).toString('hex'))
		expect(Buffer.from(second.publicKey).equals(Buffer.from(first.publicKey))).toBe(true)
	})

	it('matches the static key of the protocol test vector', () => {
		// From satellite-protocol/assets/satellite-noise-vector.json in bitfocus/companion#4678
		const keyPair = satelliteKeyPairFromSecret('01'.repeat(32))
		expect(Buffer.from(keyPair.publicKey).toString('hex')).toBe(
			'a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209',
		)
	})
})
