import { EventEmitter } from 'events'
import { assertNever, Complete, DEFAULT_TCP_PORT } from '../lib.js'
import {
	CompanionSatelliteTcpClient,
	CompanionSatelliteWsClient,
	formatConnectionUrl,
	ICompanionSatelliteClient,
	ICompanionSatelliteClientOptions,
	SomeConnectionDetails,
} from './socketImplementations.js'
import type {
	SatelliteConfigFields,
	SatelliteControlDefinition,
	SatelliteSurfaceAppearance,
	SatelliteSurfaceLayout,
} from '@companion-app/satellite-protocol/schemas'
import {
	formatSatelliteMessage,
	parseLineParameters,
	SatelliteLineBuffer,
	splitSatelliteCommand,
	decodeSatelliteVariableValue,
	isTruthy,
	encodeSatelliteVariableValue,
	parseSatelliteVariableEncoding,
	parseSatelliteControlEvent,
	type ParsedParams,
	type SatelliteMessageArgs,
} from '@companion-app/satellite-protocol/codec'
import {
	MAX_CLIENT_INFO_LENGTH,
	MAX_LINE_LENGTH,
	SATELLITE_CONTROL_EVENTS,
	type SatelliteControlEvent,
} from '@companion-app/satellite-protocol/constants'
import { getSatelliteFeatures, isApiVersionAtLeast } from '@companion-app/satellite-protocol/versions'
import { stripUnsupportedManifestFeatures } from '../translateSchema.js'
import type { GridSize } from '@companion-surface/host'
import {
	buildSatelliteNoisePrologue,
	chooseSatelliteEncryption,
	encodeSatelliteTcpFrame,
	NOISE_MAX_MESSAGE_SIZE,
	parseSatelliteEncryptionOptions,
	SATELLITE_ENCRYPTION_PLAINTEXT,
	SATELLITE_NOISE_PROTOCOLS,
	SatelliteTcpFrameReader,
} from '@companion-app/satellite-protocol/encryption'
import {
	formatSatelliteKeyFingerprintSync,
	SatelliteNoiseClientSession,
	satelliteKeyPairFromSecret,
	type SatelliteKeyPair,
} from './noiseSession.js'

const PING_UNACKED_LIMIT = 15 // Arbitrary number
const PING_IDLE_TIMEOUT = 1000 // Pings are allowed to be late if another packet has been received recently
const PING_INTERVAL = 100
const RECONNECT_DELAY = 1000
const RECONNECT_DELAY_UNSUPPORTED = 30000
/** How long connecting and completing the handshake (BEGIN, and CAPS when expected) may take */
const HANDSHAKE_TIMEOUT = 10000
/** How long Companion has to reply to ADD-DEVICE, before the device is retried */
const DEVICE_REGISTRATION_TIMEOUT = 10000

const MINIMUM_PROTOCOL_VERSION = '1.7.0' // Companion 3.4

// Compressed bitmap encodings we can decode (via @julusian/image-rs), in order of preference.
// Companion advertises which it can stream via the CAPS `BITMAP_FORMATS` field (API v1.12+).
// We negotiate the first of these that is available, falling back to raw `rgb` otherwise.
const PREFERRED_BITMAP_FORMATS = ['webp', 'png'] as const

// Upper bound on the steps sent for a single rotation, matching what Companion will accept
const MAX_ROTATION_STEPS = 100
/** How long to keep the cache at its size after a device goes away, in case it comes back */
const BITMAP_CACHE_SHRINK_DELAY = 10000
/** How far over its budget the cache may grow before we stop storing bitmaps, should Companion not keep it within it */
const BITMAP_CACHE_LIMIT_FACTOR = 2

export interface CompanionSatelliteClientOptions {
	debug?: boolean
	/** This client's static key pair, which identifies it to Companion. A new one is generated when not given */
	keyPair?: SatelliteKeyPair
	/** @internal Allows the transport to be replaced in tests */
	socketFactory?: CompanionSatelliteSocketFactory
}

export type CompanionSatelliteSocketFactory = (
	options: ICompanionSatelliteClientOptions,
	details: SomeConnectionDetails,
) => ICompanionSatelliteClient

function createCompanionSatelliteSocket(
	options: ICompanionSatelliteClientOptions,
	details: SomeConnectionDetails,
): ICompanionSatelliteClient {
	switch (details.mode) {
		case 'tcp':
			return new CompanionSatelliteTcpClient(options, details)
		case 'ws':
			return new CompanionSatelliteWsClient(options, details)
		default:
			assertNever(details)
			throw new Error('Invalid connection mode')
	}
}

export interface CompanionSatelliteClientDrawProps {
	deviceId: string
	keyIndex: number | undefined
	controlId: string | undefined
	image?: string // base64 raw rgb pixels, or a `data:` url for compressed (png/webp) bitmaps
	color?: string // hex
	textColor?: string // hex
	text?: string
	fontSize?: number
	type?: string
	pressed?: boolean
	location?: string
	leds?: string // base64 packed raw rgb, 3 bytes per LED segment
}

export interface DeviceRegisterProps {
	serialNumber: string
	serialIsUnique: boolean

	brightness: boolean
	surfaceManifest: SatelliteSurfaceLayout
	transferVariables: Array<DeviceRegisterInputVariable | DeviceRegisterOutputVariable> | undefined
	configFields: SatelliteConfigFields | undefined
	canChangePage: { label: string } | undefined
	/** Whether the surface wants CONTROL-EVENT messages */
	controlEvents: boolean
	/** How to draw the face of the surface, keyed by the same control ids as `surfaceManifest` */
	surfaceAppearance: SatelliteSurfaceAppearance | null

	gridSize: GridSize
	fallbackBitmapSize: number
}

export interface DeviceRegisterInputVariable {
	id: string
	type: 'input'
	name: string
	description?: string
}
export interface DeviceRegisterOutputVariable {
	id: string
	type: 'output'
	name: string
	description?: string
}

export interface ClientCapabilities {
	supportsSurfaceManifest: boolean
}

/** How the client decides whether to trust a connection */
export interface SatelliteSecurityOptions {
	/** Never continue unencrypted, even when Companion allows it */
	requireEncryption: boolean
	/**
	 * The fingerprint Companion's key must have, for the server being connected to. When set, the connection must be
	 * encrypted, whatever `requireEncryption` says
	 */
	pinnedFingerprint: string | null
}

/**
 * The state of encryption for the current connection.
 * - `disconnected`: there is no connection
 * - `negotiating`: connected, and deciding whether to encrypt, or doing the handshake
 * - `plaintext`: the session is unencrypted
 * - `encrypted`: the session is encrypted
 */
export type SatelliteEncryptionState = 'disconnected' | 'negotiating' | 'plaintext' | 'encrypted'

export type SatelliteSecurityErrorCode =
	/** Companion's key does not match the pinned one */
	| 'server-key-mismatch'
	/** Companion requires encryption, using protocols this client doesn't support */
	| 'no-common-protocol'
	/** This client requires encryption (or has pinned the server), but Companion doesn't offer any it supports */
	| 'encryption-unavailable'
	/** The handshake or encrypted session failed */
	| 'handshake-failed'
	/** Companion closed the connection straight after the handshake, which it does to a blocked client */
	| 'rejected'

/** How this client describes itself to the user in Companion, with CLIENT-INFO (API v1.18+) */
export interface SatelliteClientInfo {
	/** The name of this installation */
	name: string
	appName: string
	/** A semver version, or `dev` when not an official build */
	appVersion: string
}

export interface SatelliteSecurityError {
	code: SatelliteSecurityErrorCode
	message: string
	/** For server-key-mismatch, the pinned fingerprint */
	expectedFingerprint?: string
	/** For server-key-mismatch, the fingerprint of the key Companion presented */
	receivedFingerprint?: string
}

/**
 * Where the connection is in deciding whether to encrypt.
 * - `pending`: waiting for the plaintext CAPS
 * - `plaintext`: continuing unencrypted
 * - `starting`: ENCRYPT-START has been sent, waiting for the reply. Nothing may be sent meanwhile
 * - `handshake`: exchanging Noise handshake messages
 * - `encrypted`: the handshake is complete
 */
/** The commands handled before Satellite has chosen plaintext or finished the encryption handshake */
const NEGOTIATION_COMMANDS: ReadonlySet<string> = new Set(['PING', 'PONG', 'BEGIN', 'CAPS', 'ENCRYPT-START'])

type ConnectionEncryptionStep = 'pending' | 'plaintext' | 'starting' | 'handshake' | 'encrypted'

export type CompanionSatelliteClientEvents = {
	error: [Error]
	log: [string]
	connected: []
	connecting: []
	disconnected: []
	/** An encrypted session has been established, and Companion has said whether this client is approved */
	encryptedSession: [{ fingerprint: string; approved: boolean; connectionDetails: SomeConnectionDetails }]

	draw: [CompanionSatelliteClientDrawProps]
	brightness: [{ deviceId: string; percent: number }]
	newDevice: [{ deviceId: string }]
	clearDeck: [{ deviceId: string }]
	variableValue: [{ deviceId: string; name: string; value: unknown }]
	lockedState: [{ deviceId: string; locked: boolean; characterCount: number; rotation?: 0 | 90 | -90 | 180 }]
	deviceErrored: [{ deviceId: string; message: string }]
	deviceConfig: [{ deviceId: string; config: Record<string, unknown> }]
	/** The name the user gave the surface in Companion, empty when they haven't named it (API v1.18+) */
	deviceName: [{ deviceId: string; name: string }]
	controlEvent: [
		{
			deviceId: string
			keyIndex: number | undefined
			controlId: string | undefined
			event: SatelliteControlEvent
		},
	]
}

export class CompanionSatelliteClient extends EventEmitter<CompanionSatelliteClientEvents> {
	private readonly debug: boolean
	private readonly socketFactory: CompanionSatelliteSocketFactory
	private socket: ICompanionSatelliteClient | undefined

	private readonly lineBuffer = new SatelliteLineBuffer(MAX_LINE_LENGTH)

	private readonly _keyPair: SatelliteKeyPair
	private _security: SatelliteSecurityOptions = {
		requireEncryption: false,
		pinnedFingerprint: null,
	}

	private _encryptionStep: ConnectionEncryptionStep = 'pending'
	/** The plaintext BEGIN, CAPS and ENCRYPT-START lines, without terminators, for the handshake prologue */
	private _plaintextBeginLine: string | null = null
	private _plaintextCapsLine: string | null = null
	private _encryptStartLine: string | null = null
	private _noiseSession: SatelliteNoiseClientSession | null = null
	private _tcpFrameReader: SatelliteTcpFrameReader | null = null
	/** Whether BEGIN has been received inside the encrypted session */
	private _encryptedBeginReceived = false
	/** The ENCRYPTION list from the plaintext CAPS. Null when it wasn't sent, or isn't known yet */
	private _serverEncryptionOptions: string[] | null = null
	/** The fingerprint of Companion's key, from the most recent handshake */
	private _serverFingerprint: string | null = null
	/** Whether Companion has approved this client. Null when unknown, or for a plaintext session */
	private _approved: boolean | null = null
	/** Why the most recent connection was refused for security reasons, cleared once a connection succeeds */
	private _securityError: SatelliteSecurityError | null = null
	private _clientInfo: SatelliteClientInfo | null = null
	private _supportsClientInfo = false

	private _pingInterval: NodeJS.Timeout | undefined
	private _handshakeTimeout: NodeJS.Timeout | undefined
	private _pingUnackedCount = 0
	private _lastReceivedAt = 0
	private _connected = false
	private _connectionActive = false // True when connected/connecting/reconnecting
	private _retryConnectTimeout: NodeJS.Timeout | undefined = undefined
	private _connectionDetails: SomeConnectionDetails = { mode: 'tcp', host: '', port: DEFAULT_TCP_PORT }

	private _registeredDevices = new Set<string>()
	/** Devices waiting for a reply to ADD-DEVICE, with the timeout for giving up on it */
	private readonly _pendingDevices = new Map<string, NodeJS.Timeout>()
	/** Devices which have been removed, whose replies to ADD-DEVICE could still arrive */
	private readonly _removedDevices = new Set<string>()

	private _companionVersion: string | null = null
	private _companionApiVersion: string | null = null
	private _companionUnsupported = false

	private _supportsLocalLockState = false
	private _supportsSurfaceManifest = false
	private _supportsDeviceSerial = false
	private _supportsSubscriptions = false
	private _supportsNonSquareBitmaps = false
	private _supportsLedsCapability = false
	private _supportsRotaryAmount = false
	private _supportsJsonVariableValues = false
	private _supportsAppearance = false
	private _supportsControlEvents = false
	private _supportsDefaultName = false
	private _supportsBitmapCache = false

	/** The cache budget, as a number of full size bitmaps for each button of the connected surfaces. 0 disables it */
	private _bitmapCacheBitmapsPerButton = 0
	/** The bitmaps Companion has told us to cache for this connection, by id (API v1.16+) */
	private readonly _bitmapCache = new Map<string, string>()
	/** The budget last sent to Companion with BITMAP-CACHE */
	private _bitmapCacheBudgetSent = 0
	/** The budget Companion last confirmed, which it is keeping the cache within */
	private _bitmapCacheBudgetConfirmed = 0
	/** The total length of the bitmaps in the cache, matching how Companion counts them */
	private _bitmapCacheBytes = 0
	private _bitmapCacheOverLimitLogged = false
	private _bitmapCacheUpdatePending = false
	/** When set, the next budget update is sent even when it shrinks the cache, rather than being held back */
	private _bitmapCacheShrinkNow = false
	/** Sends a smaller budget once devices have been gone for long enough that they aren't just being replugged */
	private _bitmapCacheShrinkTimeout: NodeJS.Timeout | undefined
	/** The budget which the pending shrink will send, unless more devices go away or come back first */
	private _bitmapCacheShrinkTarget: number | undefined
	/** The size as RGBA of one bitmap for every button of each device, for scaling the cache budget */
	private readonly _deviceBitmapBytes = new Map<string, number>()
	private _companionBitmapFormats: string[] = []
	private _pendingConnected = false
	/** True once BEGIN (and CAPS, when expected) have been processed for the current socket */
	private _handshakeComplete = false

	public get connectionDetails(): SomeConnectionDetails {
		return this._connectionDetails
	}
	public get connected(): boolean {
		return this._connected
	}
	public get companionVersion(): string | null {
		return this._companionVersion
	}
	public get companionApiVersion(): string | null {
		return this._companionApiVersion
	}
	public get companionUnsupported(): boolean {
		return this._companionUnsupported
	}

	public get supportsLocalLockState(): boolean {
		return this._supportsLocalLockState
	}
	public get supportsSurfaceManifest(): boolean {
		return this._supportsSurfaceManifest
	}
	public get supportsDeviceSerial(): boolean {
		return this._supportsDeviceSerial
	}
	public get supportsSubscriptions(): boolean {
		return this._supportsSubscriptions
	}
	public get supportsNonSquareBitmaps(): boolean {
		return this._supportsNonSquareBitmaps
	}
	/** Whether Companion supports addressable-LED controls (`leds` capability, API v1.13.0+) */
	public get supportsLeds(): boolean {
		return this._supportsLedsCapability
	}
	/** Whether Companion supports the bitmap cache (API v1.16.0+) */
	public get supportsBitmapCache(): boolean {
		return this._supportsBitmapCache
	}

	/**
	 * The compressed bitmap encoding negotiated with Companion, or `rgb` if none is available.
	 * Compressed bitmaps arrive as self-describing data urls, raw `rgb` as base64 pixel data.
	 */
	private get negotiatedBitmapFormat(): 'rgb' | (typeof PREFERRED_BITMAP_FORMATS)[number] {
		for (const format of PREFERRED_BITMAP_FORMATS) {
			if (this._companionBitmapFormats.includes(format)) return format
		}
		return 'rgb'
	}

	public get displayHost(): string {
		switch (this._connectionDetails.mode) {
			case 'tcp':
				return this._connectionDetails.host
			case 'ws':
				try {
					const url = new URL(this._connectionDetails.url)
					return url.hostname
				} catch (_e) {
					return this._connectionDetails.url
				}
			default:
				assertNever(this._connectionDetails)
				return ''
		}
	}

	/** The public key which identifies this client to Companion */
	public get publicKey(): Buffer {
		return Buffer.from(this._keyPair.publicKey)
	}
	public get fingerprint(): string {
		return formatSatelliteKeyFingerprintSync(this._keyPair.publicKey)
	}
	public get securityOptions(): Readonly<SatelliteSecurityOptions> {
		return this._security
	}
	public get encryptionState(): SatelliteEncryptionState {
		if (!this.socket || !this._connected) return 'disconnected'
		switch (this._encryptionStep) {
			case 'plaintext':
				return 'plaintext'
			case 'encrypted':
				return this._encryptedBeginReceived ? 'encrypted' : 'negotiating'
			case 'pending':
			case 'starting':
			case 'handshake':
				return 'negotiating'
			default:
				assertNever(this._encryptionStep)
				return 'negotiating'
		}
	}
	/** The ENCRYPTION list Companion sent, or null when it sent none (older than API 1.18.0) or it isn't known yet */
	public get serverEncryptionOptions(): readonly string[] | null {
		return this._serverEncryptionOptions
	}
	/** The fingerprint of Companion's key, from the most recent handshake */
	public get serverFingerprint(): string | null {
		return this._serverFingerprint
	}
	/** Whether Companion has approved this client, or null when unknown, or for a plaintext session */
	public get approved(): boolean | null {
		return this._approved
	}
	public get securityError(): SatelliteSecurityError | null {
		return this._securityError
	}

	/** Whether this connection must not continue unencrypted */
	private get mustEncrypt(): boolean {
		return this._security.requireEncryption || !!this._security.pinnedFingerprint
	}

	/**
	 * Change how connections are trusted. When the current connection no longer meets them, or the last one failed for
	 * a security reason, it reconnects
	 */
	public setSecurityOptions(options: Partial<SatelliteSecurityOptions>, reconnectIfNeeded = true): void {
		this._security = { ...this._security, ...options }

		if (!this._connectionActive || !reconnectIfNeeded) return

		const pin = this._security.pinnedFingerprint
		const stale =
			this._securityError !== null ||
			(this._encryptionStep === 'plaintext' && this.mustEncrypt) ||
			(this._encryptionStep === 'encrypted' && !!pin && pin !== this._serverFingerprint)
		if (!stale) return

		this.emit('log', 'Security settings changed, reconnecting')
		this._securityError = null
		if (this._retryConnectTimeout) {
			clearTimeout(this._retryConnectTimeout)
			this._retryConnectTimeout = undefined
		}
		this.initSocket()
	}

	public get capabilities(): ClientCapabilities {
		return {
			supportsSurfaceManifest: this._supportsSurfaceManifest,
		}
	}

	constructor(options: CompanionSatelliteClientOptions = {}) {
		super()

		this.debug = !!options.debug
		this.socketFactory = options.socketFactory ?? createCompanionSatelliteSocket
		this._keyPair = options.keyPair ?? satelliteKeyPairFromSecret(undefined)

		// Don't auto initSocket, as that can trigger an uncaught error
	}

	private initSocket(): void {
		if (this.socket) {
			const oldSocket = this.socket
			this.socket = undefined
			this.resetConnectionState()
			oldSocket.destroy()
		}

		if (!this._connectionDetails) {
			this.emit('log', `Missing connection details`)
			return
		}

		// Events from a socket which has been replaced or disconnected are ignored, as they would otherwise
		// affect the state of the current connection
		const socketOptions: ICompanionSatelliteClientOptions = {
			onError: (e) => {
				if (this.socket !== socket) return
				this.emit('error', e)
			},
			onClose: () => {
				if (this.socket !== socket) return
				this.socket = undefined

				if (this.debug) {
					this.emit('log', 'Connection closed')
				}

				// Companion closes the connection of a blocked client as soon as the handshake completes
				if (this._encryptionStep === 'encrypted' && !this._encryptedBeginReceived && !this._securityError) {
					this.setSecurityError(
						'rejected',
						'Companion closed the connection after the encryption handshake. This satellite may be blocked in Companion',
					)
				}

				this.resetConnectionState()

				if (!this._retryConnectTimeout && this._connectionActive) {
					this._retryConnectTimeout = setTimeout(
						() => {
							this._retryConnectTimeout = undefined
							this.emit('log', 'Trying reconnect')
							this.initSocket()
						},
						this._companionUnsupported || this._securityError
							? RECONNECT_DELAY_UNSUPPORTED
							: RECONNECT_DELAY,
					)
				}
			},
			onData: (d, isBinary) => {
				if (this.socket !== socket) return
				this._handleReceivedData(socket, d, isBinary)
			},
			onConnect: () => {
				if (this.socket !== socket) {
					socket.destroy()
					return
				}

				if (this.debug) {
					this.emit('log', 'Connected')
				}

				this._registeredDevices.clear()
				this.clearPendingDevices()

				this._connected = true
				this._handshakeComplete = false
				this._pingUnackedCount = 0
				this.lineBuffer.clear()
				this.resetEncryptionState()
				this._serverFingerprint = null

				if (!this._pingInterval) {
					this._pingInterval = setInterval(() => this.sendPing(), PING_INTERVAL)
				}

				// 'connected' gets emitted once we receive 'Begin'
			},
		}

		const socket = this.socketFactory(socketOptions, this._connectionDetails)
		this.socket = socket

		// Pings can be answered without the handshake ever completing, and connecting over tcp can take minutes
		// to fail when the network is down, so give up on the connection if it isn't ready in time
		this.clearHandshakeTimeout()
		this._handshakeTimeout = setTimeout(() => {
			this._handshakeTimeout = undefined
			if (this.socket !== socket) return

			this.emit('log', 'Timed out connecting to Companion, reconnecting')
			socket.destroy()
		}, HANDSHAKE_TIMEOUT)

		this.emit('log', `Connecting to ${formatConnectionUrl(this._connectionDetails)}`)
	}

	private clearHandshakeTimeout(): void {
		if (this._handshakeTimeout) {
			clearTimeout(this._handshakeTimeout)
			this._handshakeTimeout = undefined
		}
	}

	/**
	 * Forget the state of the current connection, once its socket has been closed or replaced
	 */
	private resetConnectionState(): void {
		this._registeredDevices.clear()
		this.clearPendingDevices()
		this._removedDevices.clear()

		this._supportsSubscriptions = false
		this._supportsClientInfo = false
		this._companionBitmapFormats = []
		this.resetBitmapCache()
		this._pendingConnected = false
		this._handshakeComplete = false
		this.clearHandshakeTimeout()
		if (this._connected) {
			this.emit('disconnected')
		} else {
			this._companionUnsupported = false
		}
		this._connected = false
		this.lineBuffer.clear()
		this.resetEncryptionState()

		if (this._pingInterval) {
			clearInterval(this._pingInterval)
			this._pingInterval = undefined
		}
	}

	/**
	 * Forget the encryption of the current connection. The server fingerprint and any security error are kept, so that
	 * they can still be shown after the connection has closed
	 */
	private resetEncryptionState(): void {
		this._encryptionStep = 'pending'
		this._plaintextBeginLine = null
		this._plaintextCapsLine = null
		this._encryptStartLine = null
		this._noiseSession = null
		this._tcpFrameReader = null
		this._encryptedBeginReceived = false
		this._serverEncryptionOptions = null
		this._approved = null
	}

	private setSecurityError(
		code: SatelliteSecurityErrorCode,
		message: string,
		details?: Pick<SatelliteSecurityError, 'expectedFingerprint' | 'receivedFingerprint'>,
	): void {
		this._securityError = { code, message, ...details }
		this.emit('log', `Connection refused: ${message}`)
	}

	/** Whether lines can be sent now. Nothing may be sent between ENCRYPT-START and the end of the handshake */
	private get canSendLines(): boolean {
		return this._encryptionStep !== 'starting' && this._encryptionStep !== 'handshake'
	}

	/**
	 * Whether surface traffic can flow. Until Satellite has chosen plaintext or finished the encryption handshake (which
	 * verifies Companion's key), only negotiation and liveness messages are allowed, so that nothing such as a PIN is sent
	 * in the clear and nothing from an unverified peer reaches a surface
	 */
	private get negotiationComplete(): boolean {
		return this._encryptionStep === 'plaintext' || this._encryptionStep === 'encrypted'
	}

	private sendPing(): void {
		if (this._connected && this.socket && this.canSendLines) {
			if (this._pingUnackedCount > PING_UNACKED_LIMIT && this._lastReceivedAt <= Date.now() - PING_IDLE_TIMEOUT) {
				// Ping was never acked, so it looks like a timeout
				this.emit('log', 'ping timeout')
				try {
					this.socket.destroy()
				} catch (_e) {
					// ignore
				}
				return
			}

			this._pingUnackedCount++
			this.writeLine('PING\n')
		}
	}

	public async connect(details: SomeConnectionDetails): Promise<void> {
		if (this._connected || this._connectionActive) {
			this.disconnect()
		}
		this._connectionActive = true
		this._securityError = null
		this._serverFingerprint = null

		setImmediate(() => {
			this.emit('connecting')
		})

		this._connectionDetails = { ...details }

		this.initSocket()
	}

	public disconnect(): void {
		this._connectionActive = false
		if (this._retryConnectTimeout) {
			clearTimeout(this._retryConnectTimeout)
			delete this._retryConnectTimeout
		}

		const socket = this.socket
		if (!socket) return

		// A socket which hasn't connected yet can only be abandoned, as end() would wait for it to connect
		const connected = this._connected

		// Reset the state now rather than when the socket reports being closed, as that may take a while
		// (or never happen if the network has gone away). Any events from the socket are ignored from here
		this.socket = undefined
		this.resetConnectionState()

		if (connected) {
			socket.end()
		} else {
			socket.destroy()
		}
	}

	private _handleReceivedData(socket: ICompanionSatelliteClient, data: Buffer, isBinary: boolean): void {
		this._lastReceivedAt = Date.now()

		// After ENCRYPT-START OK, everything is Noise messages
		if (this._noiseSession) {
			if (this._connectionDetails.mode === 'ws') {
				// Each binary frame is one Noise message, and text frames are not allowed
				if (!isBinary) {
					this.failEncryptedConnection(socket, 'Received a text frame in an encrypted session')
					return
				}
				this.handleNoiseMessage(socket, data)
			} else {
				const reader = (this._tcpFrameReader ??= new SatelliteTcpFrameReader(NOISE_MAX_MESSAGE_SIZE))
				const { messages, invalid } = reader.push(data)
				for (const message of messages) {
					if (this.socket !== socket) return
					this.handleNoiseMessage(socket, message)
				}
				if (invalid && this.socket === socket) {
					this.failEncryptedConnection(socket, 'Received an invalid frame in an encrypted session')
				}
			}
			return
		}

		this.handleReceivedData(socket, data)
	}

	/**
	 * Process part of the line stream, plaintext or decrypted. The line buffer decodes it, including a character split
	 * across messages
	 */
	private handleReceivedData(socket: ICompanionSatelliteClient, data: Uint8Array): void {
		const wasFramed = !!this._noiseSession
		const { lines, overflow } = this.lineBuffer.push(data)
		for (const line of lines) {
			if (this.socket !== socket) return

			// Nothing may follow ENCRYPT-START OK in plaintext
			if (!wasFramed && this._noiseSession) {
				this.failEncryptedConnection(socket, 'Received plaintext after ENCRYPT-START')
				return
			}

			this.handleCommand(line)
		}
		if (overflow && this.socket === socket) {
			this.emit('log', 'Received line too long, reconnecting')
			socket.destroy()
		}
	}

	private failEncryptedConnection(socket: ICompanionSatelliteClient, message: string): void {
		if (!this._securityError && this._encryptionStep !== 'encrypted') {
			this.setSecurityError('handshake-failed', `Encryption handshake failed: ${message}`)
		} else {
			this.emit('log', `${message}, reconnecting`)
		}
		socket.destroy()
	}

	private handleNoiseMessage(socket: ICompanionSatelliteClient, message: Uint8Array): void {
		const session = this._noiseSession
		if (!session) return

		let plaintext: Buffer | null
		try {
			plaintext = session.receive(message)
		} catch (e) {
			// A key mismatch has already set the error
			this.failEncryptedConnection(socket, e instanceof Error ? e.message : String(e))
			return
		}

		// A handshake message
		if (plaintext === null) return

		this.handleReceivedData(socket, plaintext)
	}

	/**
	 * Decide whether to encrypt, from the ENCRYPTION in the plaintext CAPS (or its absence)
	 * @returns true to continue in plaintext
	 */
	private chooseEncryption(capsParams: ParsedParams | null): boolean {
		const offered = capsParams ? parseSatelliteEncryptionOptions(capsParams) : [SATELLITE_ENCRYPTION_PLAINTEXT]
		this._serverEncryptionOptions = capsParams && typeof capsParams.ENCRYPTION === 'string' ? offered : null

		const supported: string[] = [...SATELLITE_NOISE_PROTOCOLS]
		if (!this.mustEncrypt) supported.push(SATELLITE_ENCRYPTION_PLAINTEXT)

		const choice = chooseSatelliteEncryption(offered, supported)
		if (choice === SATELLITE_ENCRYPTION_PLAINTEXT) {
			this._encryptionStep = 'plaintext'
			if (this._serverEncryptionOptions === null) {
				this.emit('log', 'Companion does not support encryption, continuing unencrypted')
			} else {
				this.emit(
					'log',
					`Companion offers no encryption this satellite supports (offered: ${offered.join(', ')}; supported: ${SATELLITE_NOISE_PROTOCOLS.join(', ')}), continuing unencrypted`,
				)
			}
			return true
		}

		if (choice === null) {
			const noiseOffered = offered.filter((option) => option !== SATELLITE_ENCRYPTION_PLAINTEXT)
			if (!offered.includes(SATELLITE_ENCRYPTION_PLAINTEXT)) {
				this.setSecurityError(
					'no-common-protocol',
					`Companion requires encryption, but offers none that this satellite supports (offered: ${noiseOffered.join(', ') || 'none'}; supported: ${SATELLITE_NOISE_PROTOCOLS.join(', ')}). Update Satellite or Companion`,
				)
			} else {
				const why = this._security.pinnedFingerprint
					? "Companion's key is pinned for this server"
					: 'this satellite requires encryption'
				this.setSecurityError(
					'encryption-unavailable',
					this._serverEncryptionOptions === null
						? `This Companion does not support encryption, but ${why}. Update Companion, or change the encryption settings`
						: `Companion offers no encryption this satellite supports (offered: ${noiseOffered.join(', ') || 'none'}; supported: ${SATELLITE_NOISE_PROTOCOLS.join(', ')}), but ${why}`,
				)
			}
			this.socket?.destroy()
			return false
		}

		this.startEncryption(choice)
		return false
	}

	private startEncryption(protocol: string): void {
		const line = `ENCRYPT-START PROTOCOL="${protocol}"`
		this._encryptStartLine = line
		this._encryptionStep = 'starting'
		this.emit('log', `Starting encryption with ${protocol}`)
		this.socket?.write(`${line}\n`)
	}

	private handleEncryptStartReply(params: ParsedParams): void {
		const socket = this.socket
		if (this._encryptionStep !== 'starting' || !socket) {
			this.emit('log', 'Ignoring unexpected ENCRYPT-START reply')
			return
		}

		if (!params.OK || params.ERROR) {
			this.failEncryptedConnection(
				socket,
				`Companion refused ENCRYPT-START: ${params.MESSAGE || 'Unknown Error'}`,
			)
			return
		}

		const prologue = buildSatelliteNoisePrologue(
			this._plaintextBeginLine ?? '',
			this._plaintextCapsLine ?? '',
			this._encryptStartLine ?? '',
		)

		this._encryptionStep = 'handshake'
		this.lineBuffer.clear()
		this._tcpFrameReader =
			this._connectionDetails.mode === 'tcp' ? new SatelliteTcpFrameReader(NOISE_MAX_MESSAGE_SIZE) : null
		this._noiseSession = new SatelliteNoiseClientSession(
			this._keyPair,
			prologue,
			(message) => this.writeNoiseMessage(socket, message),
			(remoteKey) => this.verifyServerKey(remoteKey),
			() => {
				this._encryptionStep = 'encrypted'
				this.emit('log', `Encrypted session established with Companion ${this._serverFingerprint}`)
			},
		)

		try {
			this._noiseSession.start()
		} catch (e) {
			this.failEncryptedConnection(socket, e instanceof Error ? e.message : String(e))
		}
	}

	/** Check Companion's key against the pinned one. Throws when it is not trusted */
	private verifyServerKey(remoteKey: Buffer): void {
		const fingerprint = formatSatelliteKeyFingerprintSync(remoteKey)
		this._serverFingerprint = fingerprint

		const pinned = this._security.pinnedFingerprint
		if (pinned && pinned !== fingerprint) {
			this.setSecurityError(
				'server-key-mismatch',
				`Companion's key has changed: expected ${pinned}, got ${fingerprint}. If Companion was reinstalled or its key was regenerated, clear the pinned key`,
				{ expectedFingerprint: pinned, receivedFingerprint: fingerprint },
			)
			throw new Error("Companion's key does not match the pinned key")
		}
	}

	private writeNoiseMessage(socket: ICompanionSatelliteClient, message: Uint8Array): void {
		if (this.socket !== socket) return
		socket.write(this._connectionDetails.mode === 'tcp' ? encodeSatelliteTcpFrame(message) : message)
	}

	/** Send part of the line stream, encrypting it when the session is encrypted */
	private writeLine(data: string): void {
		const socket = this.socket
		if (!socket || !this.canSendLines) return

		const session = this._noiseSession
		if (!session) {
			socket.write(data)
			return
		}

		try {
			session.send(data, NOISE_MAX_MESSAGE_SIZE)
		} catch (e) {
			this.emit('log', `Failed to encrypt: ${e instanceof Error ? e.message : e}, reconnecting`)
			socket.destroy()
		}
	}

	private handleCommand(line: string): void {
		const { command: cmd, body } = splitSatelliteCommand(line)
		const params = parseLineParameters(body)

		const upperCmd = cmd.toUpperCase()
		if (!this.negotiationComplete && !NEGOTIATION_COMMANDS.has(upperCmd)) {
			this.emit('log', `Ignoring ${upperCmd} before the connection is set up`)
			return
		}

		switch (upperCmd) {
			case 'PING':
				this.writeLine(`PONG ${body}\n`)
				break
			case 'PONG':
				// this.emit('log','Got pong')
				this._pingUnackedCount = 0
				break
			case 'KEY-STATE':
				this.handleState(params)
				break
			case 'KEYS-CLEAR':
				this.handleClear(params)
				break
			case 'VARIABLE-VALUE':
				this.handleVariableValue(params)
				break
			case 'LOCKED-STATE':
				this.handleLockedState(params)
				break
			case 'BRIGHTNESS':
				this.handleBrightness(params)
				break
			case 'ADD-DEVICE':
				this.handleAddedDevice(params)
				break
			case 'REMOVE-DEVICE':
				this.emit('log', `Removed device: ${body}`)
				break
			case 'BEGIN':
				if (this._encryptionStep === 'pending') {
					this._plaintextBeginLine = line
				} else if (this._encryptionStep === 'encrypted') {
					this._encryptedBeginReceived = true
				} else if (this._encryptionStep !== 'plaintext') {
					this.emit('log', 'Ignoring BEGIN during the encryption handshake')
					break
				}
				this.emit('log', `Connected to Companion: ${body}`)
				this.handleBegin(params)
				break
			case 'CAPS':
				if (this._encryptionStep === 'pending') {
					this._plaintextCapsLine = line
					if (!this.chooseEncryption(params)) break
				} else if (this._encryptionStep === 'encrypted') {
					this.handleEncryptedCaps(params)
				} else if (this._encryptionStep !== 'plaintext') {
					this.emit('log', 'Ignoring CAPS during the encryption handshake')
					break
				}
				this.handleCaps(params)
				break
			case 'ENCRYPT-START':
				this.handleEncryptStartReply(params)
				break
			case 'DEVICE-CONFIG':
				this.handleDeviceConfig(params)
				break
			case 'DEVICE-NAME':
				this.handleDeviceName(params)
				break
			case 'CONTROL-EVENT':
				this.handleControlEvent(params)
				break
			case 'DEVICE-APPEARANCE':
				this.handleDeviceAppearanceResponse(params)
				break
			case 'BITMAP-CACHE':
				this.handleBitmapCache(params)
				break
			case 'BITMAP-EVICT':
				this.handleBitmapEvict(params)
				break
			case 'BITMAP-COST':
				// Only replied to on error
				if (params.ERROR) this.emit('log', `Bitmap cost failed: ${JSON.stringify(params)}`)
				break
			case 'CLIENT-INFO':
				if (params.ERROR) this.emit('log', `CLIENT-INFO rejected: ${params.MESSAGE || 'Unknown Error'}`)
				break
			case 'SUB-STATE':
				// Subscription state updates - not currently used
				break
			case 'KEY-PRESS':
			case 'KEY-ROTATE':
			case 'SET-VARIABLE-VALUE':
			case 'PINCODE-KEY':
			case 'FIRMWARE-UPDATE-INFO':
			case 'CHANGE-PAGE':
				// Replies to our own messages, only interesting when they report an error
				if (params.ERROR) {
					const device = typeof params.DEVICEID === 'string' ? ` for ${params.DEVICEID}` : ''
					this.emit('log', `${cmd.toUpperCase()}${device} rejected: ${params.MESSAGE || 'Unknown Error'}`)
				}
				break
			default:
				this.emit('log', `Received unhandled command: ${cmd} ${body}`)
				break
		}
	}

	private handleBegin(params: ParsedParams): void {
		this._companionVersion = typeof params.CompanionVersion === 'string' ? params.CompanionVersion : null
		this._companionApiVersion = typeof params.ApiVersion === 'string' ? params.ApiVersion : null

		const apiVersion = this._companionApiVersion ?? ''

		// Check if the companion is supported. A malformed version is treated as unsupported
		this._companionUnsupported = !isApiVersionAtLeast(apiVersion, MINIMUM_PROTOCOL_VERSION)
		if (this._companionUnsupported) {
			this.emit(
				'log',
				`Connected to unsupported Companion version. Companion ${this._companionVersion}, API ${this._companionApiVersion}`,
			)
			this.socket?.end()
			return
		}

		// Perform api version checks
		const features = getSatelliteFeatures(apiVersion, null)
		this._supportsLocalLockState = features.lockState
		if (this._supportsLocalLockState) {
			this.emit('log', 'Companion supports delegating locking drawing')
		}
		this._supportsSurfaceManifest = features.surfaceManifest
		if (this._supportsSurfaceManifest) {
			this.emit('log', 'Companion supports surface manifest')
		}
		this._supportsDeviceSerial = features.deviceSerial
		if (this._supportsDeviceSerial) {
			this.emit('log', 'Companion supports separate serial value')
		}
		this._supportsLedsCapability = features.leds
		if (this._supportsLedsCapability) {
			this.emit('log', 'Companion supports addressable LEDs')
		}
		this._supportsJsonVariableValues = features.jsonVariableValues
		if (this._supportsJsonVariableValues) {
			this.emit('log', 'Companion supports json variable values')
		}
		this._supportsAppearance = features.appearance
		if (this._supportsAppearance) {
			this.emit('log', 'Companion supports surface appearance')
		}
		this._supportsControlEvents = features.controlEvents
		if (this._supportsControlEvents) {
			this.emit('log', 'Companion supports control events')
		}
		// DEFAULT_NAME and DEVICE-NAME (API v1.18+). Some early betas of 1.18.0 predate them, and ignore DEFAULT_NAME
		this._supportsDefaultName = isApiVersionAtLeast(apiVersion, '1.18.0')
		this._supportsNonSquareBitmaps = false
		this._supportsSubscriptions = false
		this._supportsRotaryAmount = false
		this._companionBitmapFormats = []
		this.resetBitmapCache()

		// Defer emitting connected until CAPS is received (added in API 1.10.0)
		this._pendingConnected = true
		const expectCaps = features.caps
		if (!expectCaps) {
			// Older Companion versions don't send CAPS, so can't encrypt. Complete immediately
			if (this._encryptionStep === 'pending' && !this.chooseEncryption(null)) return
			this.completeConnection()
		}
		// For API >= 1.10.0, CAPS is required by spec — wait for it unconditionally.
		// If it never arrives the handshake timeout will disconnect and trigger a reconnect.
	}

	private handleState(params: ParsedParams): void {
		if (typeof params.DEVICEID !== 'string') {
			this.emit('log', 'Missing DEVICEID in KEY-STATE response')
			return
		}

		let keyIndex: number | undefined
		let controlId: string | undefined
		if (typeof params.CONTROLID === 'string') {
			controlId = params.CONTROLID
		} else if (typeof params.KEY === 'string') {
			keyIndex = parseInt(params.KEY)
			if (isNaN(keyIndex)) {
				this.emit('log', 'Bad KEY in KEY-STATE response')
				return
			}
		}

		if (keyIndex === undefined && controlId === undefined) {
			this.emit('log', 'Missing KEY and CONTROLID in KEY-STATE response')
			return
		}

		const image = this.resolveStateBitmap(params)
		const text = typeof params.TEXT === 'string' ? Buffer.from(params.TEXT, 'base64').toString() : undefined
		const color = typeof params.COLOR === 'string' ? params.COLOR : undefined
		const textColor = typeof params.TEXTCOLOR === 'string' ? params.TEXTCOLOR : undefined
		const fontSize = typeof params.FONT_SIZE === 'string' ? parseInt(params.FONT_SIZE) : undefined
		const type = typeof params.TYPE === 'string' ? params.TYPE : undefined
		const pressed = typeof params.PRESSED === 'string' ? params.PRESSED === '1' : undefined
		const location = typeof params.LOCATION === 'string' ? params.LOCATION : undefined
		// LEDS is always base64 of a packed raw-rgb buffer (3 bytes per segment), never a data url.
		const leds = typeof params.LEDS === 'string' ? params.LEDS : undefined

		this.emit('draw', {
			deviceId: params.DEVICEID,
			keyIndex,
			controlId,
			image,
			text,
			color,
			textColor,
			fontSize: fontSize !== undefined && !isNaN(fontSize) ? fontSize : undefined,
			type,
			pressed,
			location,
			leds,
		} satisfies Complete<CompanionSatelliteClientDrawProps>)
	}
	private handleClear(params: ParsedParams): void {
		if (typeof params.DEVICEID !== 'string') {
			this.emit('log', 'Mising DEVICEID in KEYS-CLEAR response')
			return
		}

		this.emit('clearDeck', { deviceId: params.DEVICEID })
	}
	private handleVariableValue(params: ParsedParams) {
		if (typeof params.DEVICEID !== 'string') {
			this.emit('log', 'Mising DEVICEID in VARIABLE-VALUE response')
			return
		}
		if (typeof params.VARIABLE !== 'string') {
			this.emit('log', 'Missing VARIABLE in VARIABLE-VALUE response')
			return
		}
		if (typeof params.VALUE !== 'string') {
			this.emit('log', 'Missing VALUE in VARIABLE-VALUE response')
			return
		}

		// ENCODING is only sent as json, when VARIABLE_ENCODING=json was requested in ADD-DEVICE (API v1.16+)
		const encoding = parseSatelliteVariableEncoding(params.ENCODING)
		if (!encoding) {
			this.emit('log', `Unknown ENCODING in VARIABLE-VALUE response: ${params.ENCODING}`)
			return
		}

		let value: unknown
		try {
			value = decodeSatelliteVariableValue(Buffer.from(params.VALUE, 'base64').toString(), encoding)
		} catch (_e) {
			this.emit('log', 'Bad VALUE in VARIABLE-VALUE response')
			return
		}

		this.emit('variableValue', {
			deviceId: params.DEVICEID,
			name: params.VARIABLE,
			value,
		})
	}

	private handleLockedState(params: ParsedParams) {
		if (typeof params.DEVICEID !== 'string') {
			this.emit('log', 'Mising DEVICEID in LOCKED-STATE response')
			return
		}
		if (typeof params.LOCKED !== 'string') {
			this.emit('log', 'Missing LOCKED in LOCKED-STATE response')
			return
		}
		if (typeof params.CHARACTER_COUNT !== 'string') {
			this.emit('log', 'Missing CHARACTER_COUNT in LOCKED-STATE response')
			return
		}

		const rotationRaw = typeof params.ROTATION === 'string' ? Number(params.ROTATION) : undefined
		const rotation =
			rotationRaw === 0 || rotationRaw === 90 || rotationRaw === -90 || rotationRaw === 180
				? rotationRaw
				: undefined
		this.emit('lockedState', {
			deviceId: params.DEVICEID,
			locked: params.LOCKED === '1',
			characterCount: Number(params.CHARACTER_COUNT),
			rotation,
		})
	}

	private handleControlEvent(params: ParsedParams): void {
		if (typeof params.DEVICEID !== 'string') {
			this.emit('log', 'Missing DEVICEID in CONTROL-EVENT')
			return
		}

		// Unrecognised events must be ignored, so that newer versions of Companion can add more
		const event = parseSatelliteControlEvent(params.EVENT)
		if (!event) return

		let keyIndex: number | undefined
		let controlId: string | undefined
		if (typeof params.CONTROLID === 'string') {
			controlId = params.CONTROLID
		} else if (typeof params.KEY === 'string') {
			keyIndex = parseInt(params.KEY)
			if (isNaN(keyIndex)) {
				this.emit('log', 'Bad KEY in CONTROL-EVENT')
				return
			}
		} else {
			this.emit('log', 'Missing KEY and CONTROLID in CONTROL-EVENT')
			return
		}

		this.emit('controlEvent', { deviceId: params.DEVICEID, keyIndex, controlId, event })
	}

	private handleDeviceAppearanceResponse(params: ParsedParams): void {
		if (params.ERROR) {
			this.emit('log', `Device appearance for ${params.DEVICEID} rejected: ${params.MESSAGE || 'Unknown Error'}`)
		}
	}

	private handleBrightness(params: ParsedParams): void {
		if (typeof params.DEVICEID !== 'string') {
			this.emit('log', 'Missing DEVICEID in BRIGHTNESS response')
			return
		}
		if (typeof params.VALUE !== 'string') {
			this.emit('log', 'Missing VALUE in BRIGHTNESS response')
			return
		}
		const percent = parseInt(params.VALUE)
		if (isNaN(percent)) {
			this.emit('log', 'Bad VALUE in BRIGHTNESS response')
			return
		}
		this.emit('brightness', { deviceId: params.DEVICEID, percent })
	}

	private handleAddedDevice(params: ParsedParams): void {
		const deviceId = typeof params.DEVICEID === 'string' ? params.DEVICEID : undefined
		if (deviceId && this._removedDevices.has(deviceId)) {
			this.emit('log', `Ignoring reply to ADD-DEVICE for removed device: ${deviceId}`)
			return
		}
		if (deviceId && this._registeredDevices.has(deviceId)) {
			// When a reply took so long that ADD-DEVICE was retried, the reply to the retry arrives once it has been added
			this.emit('log', `Ignoring reply to ADD-DEVICE for already added device: ${deviceId}`)
			return
		}
		if (deviceId) this.clearPendingDevice(deviceId)

		if (!params.OK || params.ERROR) {
			this.emit('log', `Add device failed: ${JSON.stringify(params)}`)
			if (deviceId) {
				if (this._deviceBitmapBytes.delete(deviceId)) this.scheduleBitmapCacheUpdate()

				this.emit('deviceErrored', { deviceId, message: `${params.MESSAGE || 'Unknown Error'}` })
			}
			return
		}
		if (!deviceId) {
			this.emit('log', 'Missing DEVICEID in ADD-DEVICE response')
			return
		}

		this._registeredDevices.add(deviceId)

		this.emit('newDevice', { deviceId })
	}

	/**
	 * Send ADD-DEVICE, giving up on it if Companion doesn't reply in time so that it can be retried
	 */
	private sendDeviceRegistration(deviceId: string, args: SatelliteMessageArgs): void {
		// A value which can't be sent won't be fixed by retrying, so let this throw to the caller
		const message = formatSatelliteMessage('ADD-DEVICE', null, deviceId, args)

		this._removedDevices.delete(deviceId)

		// Mark it as pending before sending, in case the reply is handled synchronously
		this.clearPendingDevice(deviceId)
		this._pendingDevices.set(
			deviceId,
			setTimeout(() => {
				this._pendingDevices.delete(deviceId)

				// The bitmap cache budget is kept for the device, as it gets retried shortly
				this.emit('log', `Add device timed out: ${deviceId}`)
				this.emit('deviceErrored', { deviceId, message: 'Timed out waiting for Companion to add device' })
			}, DEVICE_REGISTRATION_TIMEOUT),
		)

		try {
			this.writeLine(message)
		} catch (e) {
			this.clearPendingDevice(deviceId)
			throw e
		}
	}

	private clearPendingDevice(deviceId: string): void {
		clearTimeout(this._pendingDevices.get(deviceId))
		this._pendingDevices.delete(deviceId)
	}

	private clearPendingDevices(): void {
		for (const timeout of this._pendingDevices.values()) clearTimeout(timeout)
		this._pendingDevices.clear()
	}

	/** The CAPS sent inside the encrypted session, which says whether this client is approved */
	private handleEncryptedCaps(params: ParsedParams): void {
		this._approved = params.APPROVED === undefined ? true : isTruthy(params.APPROVED)
		if (!this._approved) this.emit('log', 'Waiting for approval in Companion')

		const fingerprint = this._serverFingerprint
		if (fingerprint) {
			this.emit('encryptedSession', {
				fingerprint,
				approved: this._approved,
				connectionDetails: { ...this._connectionDetails },
			})
		}
	}

	private handleCaps(params: ParsedParams): void {
		const features = getSatelliteFeatures(this._companionApiVersion ?? '', params)

		this._supportsClientInfo = features.clientInfo
		this._supportsSubscriptions = features.subscriptions
		if (this._supportsSubscriptions) {
			this.emit('log', 'Companion supports button subscriptions')
		}
		this._supportsNonSquareBitmaps = features.nonSquareBitmaps
		if (this._supportsNonSquareBitmaps) {
			this.emit('log', 'Companion supports non-square bitmaps')
		}
		this._supportsRotaryAmount = features.rotaryAmount
		if (this._supportsRotaryAmount) {
			this.emit('log', 'Companion supports rotation amounts')
		}
		this._supportsBitmapCache = features.bitmapCache
		if (this._supportsBitmapCache) {
			this.emit('log', 'Companion supports bitmap caching')
		}

		// BITMAP_FORMATS is a comma-separated list of bitmap encodings Companion can stream (API v1.12+)
		this._companionBitmapFormats =
			typeof params.BITMAP_FORMATS === 'string'
				? params.BITMAP_FORMATS.split(',')
						.map((f) => f.trim().toLowerCase())
						.filter(Boolean)
				: []
		const negotiatedBitmapFormat = this.negotiatedBitmapFormat
		if (negotiatedBitmapFormat !== 'rgb') {
			this.emit('log', `Companion supports compressed bitmaps, using '${negotiatedBitmapFormat}'`)
		}

		this.completeConnection()
	}

	private completeConnection(): void {
		if (!this._pendingConnected) return
		this._pendingConnected = false
		this._securityError = null
		this.clearHandshakeTimeout()
		const socket = this.socket
		setImmediate(() => {
			if (!this._connected || this.socket !== socket) return
			this._handshakeComplete = true
			this.sendClientInfo()
			this.emit('connected')
		})
	}

	/**
	 * Set how this client describes itself to the user in Companion. Sent once connected, after encrypting when
	 * encrypting, and again whenever this changes
	 */
	public setClientInfo(info: SatelliteClientInfo): void {
		this._clientInfo = { ...info }
		if (this._handshakeComplete) this.sendClientInfo()
	}

	private sendClientInfo(): void {
		const info = this._clientInfo
		if (!info || !this._supportsClientInfo) return

		// Each CLIENT-INFO replaces the last, so all the fields are always sent
		this.sendMessage('CLIENT-INFO', null, null, {
			NAME: clientInfoValue(info.name),
			APP_NAME: clientInfoValue(info.appName),
			APP_VERSION: clientInfoValue(info.appVersion),
		})
	}

	private handleDeviceName(params: ParsedParams): void {
		if (typeof params.DEVICEID !== 'string') {
			this.emit('log', 'Missing DEVICEID in DEVICE-NAME message')
			return
		}
		const name = typeof params.NAME === 'string' ? params.NAME.trim() : ''
		this.emit('deviceName', { deviceId: params.DEVICEID, name })
	}

	private handleDeviceConfig(params: ParsedParams): void {
		if (typeof params.DEVICEID !== 'string') {
			this.emit('log', 'Missing DEVICEID in DEVICE-CONFIG response')
			return
		}
		if (typeof params.CONFIG !== 'string') {
			this.emit('log', 'Missing CONFIG in DEVICE-CONFIG response')
			return
		}

		try {
			const config = JSON.parse(Buffer.from(params.CONFIG, 'base64').toString()) as Record<string, unknown>
			this.emit('deviceConfig', { deviceId: params.DEVICEID, config })
		} catch (_e) {
			this.emit('log', 'Bad CONFIG in DEVICE-CONFIG response')
		}
	}

	public keyDown(deviceId: string, controlId: string, controlDefinition: SatelliteControlDefinition): void {
		if (this._connected && this.socket) {
			this.sendMessage('KEY-PRESS', null, deviceId, {
				CONTROLID: controlId,
				KEY: `${controlDefinition.row}/${controlDefinition.column}`,
				PRESSED: true,
			})
		}
	}
	public keyUp(deviceId: string, controlId: string, controlDefinition: SatelliteControlDefinition): void {
		if (this._connected && this.socket) {
			this.sendMessage('KEY-PRESS', null, deviceId, {
				CONTROLID: controlId,
				KEY: `${controlDefinition.row}/${controlDefinition.column}`,
				PRESSED: false,
			})
		}
	}
	public rotate(
		deviceId: string,
		controlId: string,
		controlDefinition: SatelliteControlDefinition,
		delta: number,
	): void {
		if (this._connected && this.socket) {
			// DIRECTION carries the signed step count when Companion supports it (API v1.14+), otherwise a single step
			const steps = this._supportsRotaryAmount
				? Math.min(MAX_ROTATION_STEPS, Math.max(1, Math.trunc(Math.abs(delta))))
				: 1
			this.sendMessage('KEY-ROTATE', null, deviceId, {
				CONTROLID: controlId,
				KEY: `${controlDefinition.row}/${controlDefinition.column}`,
				DIRECTION: delta < 0 ? -steps : steps,
			})
		}
	}
	public pincodeKey(deviceId: string, keyCode: number): void {
		if (this._connected && this.socket) {
			this.sendMessage('PINCODE-KEY', null, deviceId, {
				KEY: keyCode,
			})
		}
	}
	public sendVariableValue(deviceId: string, variable: string, value: unknown): void {
		if (this._connected && this.socket) {
			// Send as JSON to preserve the type of the value (API v1.16+)
			const encoding = this._supportsJsonVariableValues ? 'json' : 'string'
			this.sendMessage('SET-VARIABLE-VALUE', null, deviceId, {
				VARIABLE: variable,
				VALUE: Buffer.from(encodeSatelliteVariableValue(value, encoding)).toString('base64'),
				...(encoding === 'json' ? { ENCODING: encoding } : {}),
			})
		}
	}

	/**
	 * Describe how to draw the face of the surface (API v1.15+). Must be sent after ADD-DEVICE has succeeded.
	 * Only possible with a surface manifest, as the appearance is keyed by its control ids
	 */
	public sendDeviceAppearance(deviceId: string, appearance: SatelliteSurfaceAppearance): void {
		if (!this._connected || !this.socket) return
		if (!this._supportsAppearance || !this._supportsSurfaceManifest) return

		const encoded = Buffer.from(JSON.stringify(appearance)).toString('base64')
		// Leave space for the rest of the line. Companion would drop the connection for a line which is too long
		if (encoded.length > MAX_LINE_LENGTH - 1024) {
			this.emit('log', `Device appearance for ${deviceId} is too large to send`)
			return
		}

		this.sendMessage('DEVICE-APPEARANCE', null, deviceId, { APPEARANCE: encoded })
	}

	public changePage(deviceId: string, forward: boolean): void {
		if (this._connected && this.socket) {
			this.sendMessage('CHANGE-PAGE', null, deviceId, {
				DIRECTION: forward ? 1 : 0,
			})
		}
	}

	public sendFirmwareUpdateInfo(deviceId: string, updateUrl: string): void {
		if (this._connected && this.socket) {
			this.sendMessage('FIRMWARE-UPDATE-INFO', null, deviceId, {
				UPDATE_URL: updateUrl,
			})
		}
	}

	public hasDevice(deviceId: string): boolean {
		return this._registeredDevices.has(deviceId) || this._pendingDevices.has(deviceId)
	}

	public addDevice(deviceId: string, productName: string, props: DeviceRegisterProps): void {
		if (this._registeredDevices.has(deviceId)) {
			throw new Error('Device is already registered')
		}

		// This is given up on if Companion doesn't reply in time, so it can't get stuck here
		if (this._pendingDevices.has(deviceId)) {
			throw new Error('Device is already being added')
		}

		// Wait for the handshake, as the capability flags are not valid until then. Any surfaces opened
		// before then get registered by the 'connected' handler.
		if (this._handshakeComplete && this.socket) {
			const transferVariables = Buffer.from(JSON.stringify(props.transferVariables ?? [])).toString('base64')

			const neededColours = new Set<string>()
			for (const style of Object.values(props.surfaceManifest.stylePresets)) {
				if (style.colors) {
					neededColours.add(style.colors)
				}
			}
			if (neededColours.size > 1) {
				throw new Error(
					`Surface ${deviceId} has multiple color styles. This is not compatible with all API versions`,
				)
			}

			const commonProps = {
				PRODUCT_NAME: productName,
				VARIABLES: transferVariables,
				BRIGHTNESS: props.brightness,
				PINCODE_LOCK: 'FULL',
				// CONTROL_EVENTS asks for CONTROL-EVENT messages (API v1.17+). The surface ignores any it did not ask for
				...(props.controlEvents && this._supportsControlEvents
					? { CONTROL_EVENTS: SATELLITE_CONTROL_EVENTS.join(',') }
					: {}),
				// An empty DEFAULT_NAME leaves the naming to the user, and asks for DEVICE-NAME with their name (API v1.18+)
				...(this._supportsDefaultName ? { DEFAULT_NAME: '' } : {}),
			}

			if (this.supportsSurfaceManifest) {
				const serialArgs: SatelliteMessageArgs = this._supportsDeviceSerial
					? { SERIAL: props.serialNumber, SERIAL_IS_UNIQUE: props.serialIsUnique }
					: {}

				const configFieldsArgs: SatelliteMessageArgs =
					props.configFields && this._supportsDeviceSerial // CONFIG_FIELDS added in v1.10.0, same as serial
						? { CONFIG_FIELDS: Buffer.from(JSON.stringify(props.configFields)).toString('base64') }
						: {}

				const canChangePageArgs: SatelliteMessageArgs =
					props.canChangePage && this._supportsDeviceSerial // CAN_CHANGE_PAGE added in v1.10.0
						? { CAN_CHANGE_PAGE: props.canChangePage.label }
						: {}

				// BITMAP_FORMAT requests a compressed bitmap encoding from Companion (API v1.12+).
				// Omit it to keep the default `rgb` encoding when no compressed format was negotiated.
				const bitmapFormat = this.negotiatedBitmapFormat
				const bitmapFormatArgs: SatelliteMessageArgs =
					bitmapFormat !== 'rgb' ? { BITMAP_FORMAT: bitmapFormat } : {}

				// Strip manifest features the connected Companion is too old to understand, so it
				// doesn't reject the whole manifest (it validates with `additionalProperties: false`).
				const manifest = stripUnsupportedManifestFeatures(props.surfaceManifest, {
					supportsLeds: this._supportsLedsCapability,
				})

				// VARIABLE_ENCODING=json asks for output variable values as JSON, preserving their type (API v1.16+)
				const variableEncodingArgs: SatelliteMessageArgs = this._supportsJsonVariableValues
					? { VARIABLE_ENCODING: 'json' }
					: {}

				this._deviceBitmapBytes.set(deviceId, calculateBitmapBytesPerFrame(manifest))
				this.scheduleBitmapCacheUpdate()

				this.sendDeviceRegistration(deviceId, {
					LAYOUT_MANIFEST: Buffer.from(JSON.stringify(manifest)).toString('base64'),
					...commonProps,
					...serialArgs,
					...configFieldsArgs,
					...canChangePageArgs,
					...bitmapFormatArgs,
					...variableEncodingArgs,
				})
			} else {
				const needsText = Object.values(props.surfaceManifest.stylePresets).some((s) => !!s.text)
				const needsTextStyle = Object.values(props.surfaceManifest.stylePresets).some((s) => !!s.textStyle)

				this.sendDeviceRegistration(deviceId, {
					KEYS_TOTAL: props.gridSize.columns * props.gridSize.rows,
					KEYS_PER_ROW: props.gridSize.columns,
					BITMAPS: props.fallbackBitmapSize,
					COLORS: neededColours.values().next().value || false,
					TEXT: needsText,
					TEXT_STYLE: needsTextStyle,
					...commonProps,
				})
			}
		}
	}

	public removeDevice(deviceId: string): void {
		if (this._connected && this.socket) {
			this._registeredDevices.delete(deviceId)
			this.clearPendingDevice(deviceId)
			this._removedDevices.add(deviceId)

			if (this._deviceBitmapBytes.delete(deviceId)) this.scheduleBitmapCacheUpdate()

			this.sendMessage('REMOVE-DEVICE', null, deviceId, {})
		}
	}

	/**
	 * Set the size of the bitmap cache, as a number of full size bitmaps for each button of the connected surfaces.
	 * 0 disables the cache
	 */
	public setBitmapCacheBitmapsPerButton(bitmapsPerButton: number): void {
		this._bitmapCacheBitmapsPerButton = Math.max(0, bitmapsPerButton)
		// The user asked for this, so apply it straight away even when it shrinks the cache
		this._bitmapCacheShrinkNow = true
		this.scheduleBitmapCacheUpdate()
	}

	/**
	 * Forget the cache of a connection, as it only lasts as long as the connection does
	 */
	private resetBitmapCache(): void {
		this._supportsBitmapCache = false
		this.clearBitmapCache()
		this._bitmapCacheBudgetSent = 0
		this._bitmapCacheBudgetConfirmed = 0
		this._deviceBitmapBytes.clear()
		this._bitmapCacheShrinkNow = false
		this.clearBitmapCacheShrinkTimeout()
	}

	private clearBitmapCacheShrinkTimeout(): void {
		this._bitmapCacheShrinkTarget = undefined
		if (this._bitmapCacheShrinkTimeout) {
			clearTimeout(this._bitmapCacheShrinkTimeout)
			this._bitmapCacheShrinkTimeout = undefined
		}
	}

	/**
	 * Send the budget to Companion once the current batch of changes is done, so that adding several devices
	 * at once sends it only once
	 */
	private scheduleBitmapCacheUpdate(): void {
		if (this._bitmapCacheUpdatePending) return
		this._bitmapCacheUpdatePending = true

		setImmediate(() => {
			this._bitmapCacheUpdatePending = false
			this.sendBitmapCacheBudget()
		})
	}

	private sendBitmapCacheBudget(): void {
		const shrinkNow = this._bitmapCacheShrinkNow
		this._bitmapCacheShrinkNow = false

		if (!this._handshakeComplete || !this.socket) return

		let budget = 0
		if (this._supportsBitmapCache) {
			let bytesPerFrame = 0
			for (const bytes of this._deviceBitmapBytes.values()) bytesPerFrame += bytes
			budget = Math.floor(bytesPerFrame * this._bitmapCacheBitmapsPerButton)
		}

		// Caching is off until the first non-zero budget, so there is nothing to tell Companion until then.
		// This also cancels a pending shrink, when the device which went away has come back
		if (budget === this._bitmapCacheBudgetSent) {
			this.clearBitmapCacheShrinkTimeout()
			return
		}

		// A device going away is often only briefly, such as when it is replugged or its plugin restarts.
		// Hold on to the cache for a while, as shrinking it makes Companion evict bitmaps it would only have to send again
		if (budget < this._bitmapCacheBudgetSent && !shrinkNow) {
			// Each further device going away gets the full delay too, rather than what is left of an earlier one's
			if (this._bitmapCacheShrinkTarget === undefined || budget < this._bitmapCacheShrinkTarget) {
				this.clearBitmapCacheShrinkTimeout()
				this._bitmapCacheShrinkTimeout = setTimeout(() => {
					this._bitmapCacheShrinkTimeout = undefined
					this._bitmapCacheShrinkTarget = undefined
					this._bitmapCacheShrinkNow = true
					this.scheduleBitmapCacheUpdate()
				}, BITMAP_CACHE_SHRINK_DELAY)
			}
			this._bitmapCacheShrinkTarget = budget
			return
		}

		this.clearBitmapCacheShrinkTimeout()
		this._bitmapCacheBudgetSent = budget

		this.emit('log', `Setting bitmap cache budget to ${budget} bytes`)
		this.sendMessage('BITMAP-CACHE', null, null, { BYTES: budget })
	}

	private handleBitmapCache(params: ParsedParams): void {
		if (!params.OK || params.ERROR) {
			this.emit('log', `Bitmap cache failed: ${JSON.stringify(params)}`)

			// Companion is still using the last budget it confirmed, so send the new one again on the next change
			this._bitmapCacheBudgetSent = this._bitmapCacheBudgetConfirmed
			return
		}

		const budget = Number(params.BYTES)
		this._bitmapCacheBudgetConfirmed = Number.isFinite(budget) && budget > 0 ? budget : 0

		// Companion evicts everything before confirming a budget of 0, but the cache may only be emptied once this arrives
		if (this._bitmapCacheBudgetConfirmed === 0) this.clearBitmapCache()
	}

	private handleBitmapEvict(params: ParsedParams): void {
		if (params.ALL !== undefined && isTruthy(params.ALL)) {
			this.clearBitmapCache()
			return
		}

		if (typeof params.BITMAP_IDS === 'string') {
			for (const id of params.BITMAP_IDS.split(',')) {
				this.deleteCachedBitmap(id)
			}
		}
	}

	private clearBitmapCache(): void {
		this._bitmapCache.clear()
		this._bitmapCacheBytes = 0
		this._bitmapCacheOverLimitLogged = false
	}

	private deleteCachedBitmap(id: string): void {
		const existing = this._bitmapCache.get(id)
		if (existing === undefined) return
		this._bitmapCache.delete(id)
		this._bitmapCacheBytes -= existing.length
	}

	/**
	 * Store a bitmap Companion asked us to cache, unless that would take more memory than we agreed to.
	 * Companion keeps the cache within the budget, so this is only a safeguard against it misbehaving
	 */
	private storeCachedBitmap(id: string, bitmap: string): boolean {
		// Companion only sends ids once it has confirmed a budget, so anything else is not ours to keep
		if (this._bitmapCacheBudgetConfirmed <= 0) return false

		this.deleteCachedBitmap(id)

		// Companion counts each bitmap at the same size as its length here, so this leaves plenty of slack
		if (this._bitmapCacheBytes + bitmap.length > this._bitmapCacheBudgetConfirmed * BITMAP_CACHE_LIMIT_FACTOR) {
			if (!this._bitmapCacheOverLimitLogged) {
				this._bitmapCacheOverLimitLogged = true
				this.emit(
					'log',
					`Bitmap cache is over its budget of ${this._bitmapCacheBudgetConfirmed} bytes, not storing more`,
				)
			}
			return false
		}

		this._bitmapCache.set(id, bitmap)
		this._bitmapCacheBytes += bitmap.length
		return true
	}

	/**
	 * Find the bitmap to draw for a KEY-STATE, storing it in the cache when Companion asks for that (API v1.16+)
	 */
	private resolveStateBitmap(params: ParsedParams): string | undefined {
		const bitmap = typeof params.BITMAP === 'string' ? params.BITMAP : undefined
		const bitmapId = typeof params.BITMAP_ID === 'string' && params.BITMAP_ID ? params.BITMAP_ID : undefined
		if (!bitmapId) return bitmap

		if (bitmap !== undefined) {
			const stored = this.storeCachedBitmap(bitmapId, bitmap)

			// Companion counts each bitmap at its size as RGBA, which a raw rgb bitmap as base64 already matches.
			// Compressed bitmaps are much smaller, so report what they really cost to let more of them fit
			if (stored && bitmap.startsWith('data:')) {
				this.sendMessage('BITMAP-COST', null, null, { BITMAP_ID: bitmapId, BYTES: bitmap.length })
			}
			return bitmap
		}

		const cached = this._bitmapCache.get(bitmapId)
		if (cached === undefined) this.emit('log', `KEY-STATE referenced unknown bitmap: ${bitmapId}`)
		return cached
	}

	private sendMessage(
		messageName: string,
		status: 'OK' | 'ERROR' | null,
		deviceId: string | null,
		args: SatelliteMessageArgs,
	): void {
		if (!this.negotiationComplete) return

		let message: string
		try {
			message = formatSatelliteMessage(messageName, status, deviceId, args)
		} catch (e) {
			// Reached from device events, so don't let a bad value escape into an emitter
			this.emit('log', `Failed to send ${messageName}: ${e instanceof Error ? e.message : e}`)
			return
		}
		this.writeLine(message)
	}
}

/**
 * Calculate the size as RGBA of one bitmap for every control of a surface
 */
function calculateBitmapBytesPerFrame(manifest: SatelliteSurfaceLayout): number {
	let bytes = 0
	for (const control of Object.values(manifest.controls)) {
		const bitmap = manifest.stylePresets[control.stylePreset ?? 'default']?.bitmap
		if (bitmap) bytes += bitmap.w * bitmap.h * 4
	}
	return bytes
}

/** Fit a CLIENT-INFO value to what Companion accepts: one line, trimmed, of at most MAX_CLIENT_INFO_LENGTH */
function clientInfoValue(value: string): string {
	let text = value.replace(/[\r\n]+/g, ' ').trim()
	if (text.length > MAX_CLIENT_INFO_LENGTH) {
		text = text.slice(0, MAX_CLIENT_INFO_LENGTH)
		// Don't leave half of a character made of a surrogate pair
		if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1)
		text = text.trim()
	}
	return text
}
