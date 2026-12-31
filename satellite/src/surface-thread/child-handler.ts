import { createLogger } from '../logging.js'
import { IpcWrapper, type IpcEventHandlers, type RespawnMonitor } from 'thread-tools'
import type {
	CheckDeviceInfo,
	DisconnectMessage,
	FirmwareUpdateInfoMessage,
	ForgetDiscoveredSurfacesMessage,
	HostOpenDeviceResult,
	HostToSurfaceModuleEvents,
	InputPressMessage,
	InputRotateMessage,
	IpcDrawProps,
	LogMessageMessage,
	NotifyConnectionsForgottenMessage,
	NotifyConnectionsFoundMessage,
	NotifyOpenedDeviceMessage,
	PincodeEntryMessage,
	RegisterMessage,
	SetVariableValueMessage,
	ShouldOpenDeviceMessage,
	ShouldOpenDeviceResponseMessage,
	SurfaceModuleToHostEvents,
} from './ipc-types.js'
import type { HIDDevice, OpenDeviceResult, SurfaceControlEvent } from '@companion-surface/host'
import type { ApiSurfacePluginInfo } from '../apiTypes.js'
import { assertNever } from '../lib.js'

export interface ChildHandlerDependencies {
	/** Resolve + register a unique surface ID — returns the stable resolved ID */
	resolveUniqueSurfaceId(
		baseSurfaceId: string,
		surfaceIdIsNotUnique: boolean,
		pluginId: string,
		devicePath: string,
	): string

	/** Forget a discovered surface by device path */
	forgetSurfaceId(pluginId: string, devicePath: string): void

	/** Called when the child notifies that a detected surface has been opened */
	notifyOpenedDiscoveredSurface(pluginId: string, info: OpenDeviceResult): void

	/** Called when a surface disconnects */
	onSurfaceDisconnected(surfaceId: string): void

	/** Called on input from a surface to Companion */
	onInputPress(surfaceId: string, controlId: string, pressed: boolean): void
	onInputRotate(surfaceId: string, controlId: string, delta: number): void
	onChangePage(surfaceId: string, forward: boolean): void
	onPincodeEntry(surfaceId: string, keycode: number): void
	onSetVariableValue(surfaceId: string, name: string, value: unknown): void
	onFirmwareUpdateInfo(surfaceId: string, updateUrl: string | null): void
}

export interface ChildHandlerFeatures {
	readonly supportsDetection: boolean
	readonly supportsHid: boolean
	readonly supportsScan: boolean
	readonly supportsOutbound: boolean
}

export class ChildHandler {
	readonly #logger
	readonly #ipcWrapper: IpcWrapper<HostToSurfaceModuleEvents, SurfaceModuleToHostEvents>
	readonly #deps: ChildHandlerDependencies
	readonly #unsubListeners: () => void

	readonly info: ApiSurfacePluginInfo

	#features: ChildHandlerFeatures = {
		supportsDetection: false,
		supportsHid: false,
		supportsScan: false,
		supportsOutbound: false,
	}

	get features(): ChildHandlerFeatures {
		return this.#features
	}

	/** Relevant HID device vendor/product IDs — used for pre-filtering in scanForSurfaces */
	readonly usbIds: Array<{ vendorId: number; productIds: number[] }>

	constructor(
		info: ApiSurfacePluginInfo,
		usbIds: Array<{ vendorId: number; productIds: number[] }>,
		monitor: RespawnMonitor,
		deps: ChildHandlerDependencies,
		onRegister: (token: string) => Promise<void>,
	) {
		this.#logger = createLogger(`SurfaceThread/${info.pluginId}`)
		this.info = info
		this.usbIds = usbIds
		this.#deps = deps

		const handlers: IpcEventHandlers<SurfaceModuleToHostEvents> = {
			register: async (msg: RegisterMessage) => {
				await onRegister(msg.verificationToken)
				this.#onRegister(msg)
				return {}
			},
			disconnect: async (msg: DisconnectMessage) => {
				this.#deps.onSurfaceDisconnected(msg.surfaceId)
			},
			shouldOpenDiscoveredSurface: this.#handleShouldOpenDiscoveredSurface.bind(this),
			notifyOpenedDiscoveredDevice: async (msg: NotifyOpenedDeviceMessage) => {
				this.#deps.notifyOpenedDiscoveredSurface(this.info.pluginId, this.#convertResult(msg.info))
			},
			forgetDiscoveredSurfaces: async (msg: ForgetDiscoveredSurfacesMessage) => {
				for (const devicePath of msg.devicePaths) {
					this.#deps.forgetSurfaceId(this.info.pluginId, devicePath)
				}
			},
			notifyConnectionsFound: async (_msg: NotifyConnectionsFoundMessage) => {
				// Not used by satellite
			},
			notifyConnectionsForgotten: async (_msg: NotifyConnectionsForgottenMessage) => {
				// Not used by satellite
			},
			'log-message': async (msg: LogMessageMessage) => {
				switch (msg.level) {
					case 'debug':
						this.#logger.debug({ name: `${info.pluginId}/${msg.source}` }, msg.message)
						break
					case 'info':
						this.#logger.info({ name: `${info.pluginId}/${msg.source}` }, msg.message)
						break
					case 'warn':
						this.#logger.warn({ name: `${info.pluginId}/${msg.source}` }, msg.message)
						break
					case 'error':
						this.#logger.error({ name: `${info.pluginId}/${msg.source}` }, msg.message)
						break
					default:
						assertNever(msg.level)
						this.#logger.info({ name: `${info.pluginId}/${msg.source}` }, msg.message)
						break
				}
			},
			'input-press': async (msg: InputPressMessage) => {
				this.#deps.onInputPress(msg.surfaceId, msg.controlId, msg.pressed)
			},
			'input-rotate': async (msg: InputRotateMessage) => {
				this.#deps.onInputRotate(msg.surfaceId, msg.controlId, msg.delta)
			},
			'change-page': async (msg) => {
				this.#deps.onChangePage(msg.surfaceId, msg.forward)
			},
			'pincode-entry': async (msg: PincodeEntryMessage) => {
				this.#deps.onPincodeEntry(msg.surfaceId, msg.keycode)
			},
			'set-variable-value': async (msg: SetVariableValueMessage) => {
				this.#deps.onSetVariableValue(msg.surfaceId, msg.name, msg.value)
			},
			'firmware-update-info': async (msg: FirmwareUpdateInfoMessage) => {
				this.#deps.onFirmwareUpdateInfo(msg.surfaceId, msg.updateInfo?.updateUrl ?? null)
			},
		}

		this.#ipcWrapper = new IpcWrapper(
			handlers,
			(msg) => {
				const child = monitor.child
				if (child?.connected) {
					// Without a callback a failed send emits 'error' on the child, which the monitor treats as fatal and
					// stops respawning it. That happens whenever something is sent while the child is exiting.
					child.send(msg, (err) => {
						if (err) this.#logger.debug(`Failed to send to child: ${err}`)
					})
				} else {
					this.#logger.debug(`Child not running, unable to send: ${JSON.stringify(msg)}`)
				}
			},
			5000,
		)

		const messageHandler = (msg: any) => {
			this.#ipcWrapper.receivedMessage(msg)
		}
		// Fail any in-flight calls as soon as the child goes away, rather than waiting for them to time out
		const exitHandler = () => {
			this.#ipcWrapper.rejectAllPending(new Error('Surface process exited'))
		}
		monitor.on('message', messageHandler)
		monitor.on('exit', exitHandler)
		this.#unsubListeners = () => {
			monitor.off('message', messageHandler)
			monitor.off('exit', exitHandler)
		}
	}

	#onRegister(msg: RegisterMessage): void {
		this.#features = {
			supportsDetection: !!msg.supportsDetection,
			supportsHid: !!msg.supportsHid,
			supportsScan: !!msg.supportsScan,
			supportsOutbound: !!msg.supportsOutbound,
		}
		this.#logger.debug(`Registered with features: ${JSON.stringify(this.#features)}`)
	}

	async #handleShouldOpenDiscoveredSurface(msg: ShouldOpenDeviceMessage): Promise<ShouldOpenDeviceResponseMessage> {
		const resolvedSurfaceId = this.#deps.resolveUniqueSurfaceId(
			msg.info.surfaceId,
			msg.info.surfaceIdIsNotUnique,
			this.info.pluginId,
			msg.info.devicePath,
		)
		return { shouldOpen: true, resolvedSurfaceId }
	}

	#convertResult(result: HostOpenDeviceResult): OpenDeviceResult {
		return {
			...result,
			configFields: result.configFields ?? null,
		}
	}

	async init(supportsNonSquareButtons: boolean | undefined, supportsLeds: boolean | undefined): Promise<void> {
		await this.#ipcWrapper.sendWithCb('init', { supportsNonSquareButtons, supportsLeds })
	}

	/**
	 * Tell the child to stop (plugin disabled). Keeps the IPC listener active so
	 * the monitor can respawn and re-register normally.
	 */
	destroy(): void {
		this.#ipcWrapper.sendWithCb('destroy', {}).catch((e) => {
			this.#logger.warn(`Destroy errored: ${e}`)
		})
	}

	/**
	 * Full cleanup for app shutdown: tells the child to stop, then unsubscribes
	 * the IPC listener so the response can be received before we stop listening.
	 */
	async dispose(): Promise<void> {
		// Use a shorter-than-default timeout so a stuck plugin fails fast and stays inside
		// the app's shutdown window (the exit-hook `wait` in main.ts).
		await this.#ipcWrapper.sendWithCb('destroy', {}, undefined, 2500).catch((e) => {
			this.#logger.warn(`Destroy errored: ${e}`)
		})
		this.#unsubListeners()
	}

	/**
	 * Unsubscribe IPC listeners without sending a destroy message.
	 * Use when the child process is not currently running (e.g. sleeping between restarts).
	 */
	cancelListeners(): void {
		this.#unsubListeners()
	}

	// ── Surface-level commands (fire and forget) ──────────────────────────────

	async showStatus(surfaceId: string, displayHost: string, message: string): Promise<void> {
		await this.#ipcWrapper.sendWithCb('showStatus', { surfaceId, displayHost, message })
	}

	async setBrightness(surfaceId: string, brightness: number): Promise<void> {
		await this.#ipcWrapper.sendWithCb('setBrightness', { surfaceId, brightness })
	}

	async blankSurface(surfaceId: string): Promise<void> {
		await this.#ipcWrapper.sendWithCb('blankSurface', { surfaceId })
	}

	async draw(surfaceId: string, drawProps: Array<IpcDrawProps>): Promise<void> {
		await this.#ipcWrapper.sendWithCb('drawControls', {
			surfaceId,
			drawProps,
		})
	}

	async showLockedStatus(
		surfaceId: string,
		locked: boolean,
		characterCount: number,
		rotation?: 0 | 90 | -90 | 180,
	): Promise<void> {
		await this.#ipcWrapper.sendWithCb('setLocked', { surfaceId, locked, characterCount, rotation })
	}

	async controlEvent(
		surfaceId: string,
		connectionId: string,
		controlId: string,
		event: SurfaceControlEvent,
	): Promise<void> {
		await this.#ipcWrapper.sendWithCb('controlEvent', { surfaceId, connectionId, controlId, event })
	}

	async onVariableValue(surfaceId: string, name: string, value: unknown): Promise<void> {
		await this.#ipcWrapper.sendWithCb('setOutputVariable', { surfaceId, name, value: value as any })
	}

	async readySurface(surfaceId: string, config: Record<string, unknown>): Promise<void> {
		await this.#ipcWrapper.sendWithCb('readySurface', { surfaceId, initialConfig: config })
	}

	async updateConfig(surfaceId: string, config: Record<string, unknown>): Promise<void> {
		await this.#ipcWrapper.sendWithCb('updateConfig', { surfaceId, newConfig: config })
	}

	// ── Scan / open ──────────────────────────────────────────────────────────

	async checkHidDevices(devices: HIDDevice[]): Promise<CheckDeviceInfo[]> {
		const result = await this.#ipcWrapper.sendWithCb('checkHidDevices', { devices })
		return result.devices
	}

	async scanForDevices(): Promise<CheckDeviceInfo[]> {
		const result = await this.#ipcWrapper.sendWithCb('scanDevices', {})
		return result.devices
	}

	async openHidDevice(device: HIDDevice, resolvedSurfaceId: string): Promise<OpenDeviceResult | null> {
		const result = await this.#ipcWrapper.sendWithCb('openHidDevice', { device, resolvedSurfaceId })
		if (!result.info) return null
		return this.#convertResult(result.info)
	}

	async openScannedDevice(device: CheckDeviceInfo, resolvedSurfaceId: string): Promise<OpenDeviceResult | null> {
		const result = await this.#ipcWrapper.sendWithCb('openScannedDevice', { device, resolvedSurfaceId })
		if (!result.info) return null
		return this.#convertResult(result.info)
	}

	isRelevantHidDevice(vendorId: number, productId: number): boolean {
		for (const entry of this.usbIds) {
			if (entry.vendorId === vendorId && entry.productIds.includes(productId)) return true
		}
		return false
	}
}
