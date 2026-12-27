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
	MAX_LINE_LENGTH,
	SATELLITE_CONTROL_EVENTS,
	type SatelliteControlEvent,
} from '@companion-app/satellite-protocol/constants'
import { getSatelliteFeatures, isApiVersionAtLeast } from '@companion-app/satellite-protocol/versions'
import { stripUnsupportedManifestFeatures } from '../translateSchema.js'
import type { GridSize } from '@companion-surface/host'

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

export type CompanionSatelliteClientEvents = {
	error: [Error]
	log: [string]
	connected: []
	connecting: []
	disconnected: []

	draw: [CompanionSatelliteClientDrawProps]
	brightness: [{ deviceId: string; percent: number }]
	newDevice: [{ deviceId: string }]
	clearDeck: [{ deviceId: string }]
	variableValue: [{ deviceId: string; name: string; value: unknown }]
	lockedState: [{ deviceId: string; locked: boolean; characterCount: number; rotation?: 0 | 90 | -90 | 180 }]
	deviceErrored: [{ deviceId: string; message: string }]
	deviceConfig: [{ deviceId: string; config: Record<string, unknown> }]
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

	public get capabilities(): ClientCapabilities {
		return {
			supportsSurfaceManifest: this._supportsSurfaceManifest,
		}
	}

	constructor(options: CompanionSatelliteClientOptions = {}) {
		super()

		this.debug = !!options.debug
		this.socketFactory = options.socketFactory ?? createCompanionSatelliteSocket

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

				this.resetConnectionState()

				if (!this._retryConnectTimeout && this._connectionActive) {
					this._retryConnectTimeout = setTimeout(
						() => {
							this._retryConnectTimeout = undefined
							this.emit('log', 'Trying reconnect')
							this.initSocket()
						},
						this._companionUnsupported ? RECONNECT_DELAY_UNSUPPORTED : RECONNECT_DELAY,
					)
				}
			},
			onData: (d) => {
				if (this.socket !== socket) return
				this._handleReceivedData(d)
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

		if (this._pingInterval) {
			clearInterval(this._pingInterval)
			this._pingInterval = undefined
		}
	}

	private sendPing(): void {
		if (this._connected && this.socket) {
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
			this.socket.write('PING\n')
		}
	}

	public async connect(details: SomeConnectionDetails): Promise<void> {
		if (this._connected || this._connectionActive) {
			this.disconnect()
		}
		this._connectionActive = true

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

	private _handleReceivedData(data: string): void {
		this._lastReceivedAt = Date.now()
		const { lines, overflow } = this.lineBuffer.push(data)
		for (const line of lines) this.handleCommand(line)
		if (overflow) {
			this.emit('log', 'Received line too long, reconnecting')
			this.socket?.destroy()
		}
	}

	private handleCommand(line: string): void {
		const { command: cmd, body } = splitSatelliteCommand(line)
		const params = parseLineParameters(body)

		switch (cmd.toUpperCase()) {
			case 'PING':
				this.socket?.write(`PONG ${body}\n`)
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
				this.emit('log', `Connected to Companion: ${body}`)
				this.handleBegin(params)
				break
			case 'CAPS':
				this.handleCaps(params)
				break
			case 'DEVICE-CONFIG':
				this.handleDeviceConfig(params)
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
		this._supportsNonSquareBitmaps = false
		this._supportsSubscriptions = false
		this._supportsRotaryAmount = false
		this._companionBitmapFormats = []
		this.resetBitmapCache()

		// Defer emitting connected until CAPS is received (added in API 1.10.0)
		this._pendingConnected = true
		const expectCaps = features.caps
		if (!expectCaps) {
			// Older Companion versions don't send CAPS, complete immediately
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
			this.socket?.write(message)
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

	private handleCaps(params: ParsedParams): void {
		const features = getSatelliteFeatures(this._companionApiVersion ?? '', params)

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
		this.clearHandshakeTimeout()
		const socket = this.socket
		setImmediate(() => {
			if (!this._connected || this.socket !== socket) return
			this._handshakeComplete = true
			this.emit('connected')
		})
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
		let message: string
		try {
			message = formatSatelliteMessage(messageName, status, deviceId, args)
		} catch (e) {
			// Reached from device events, so don't let a bad value escape into an emitter
			this.emit('log', `Failed to send ${messageName}: ${e instanceof Error ? e.message : e}`)
			return
		}
		this.socket?.write(message)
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
