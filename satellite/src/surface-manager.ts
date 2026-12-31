import { CompanionSatelliteClient, DeviceRegisterProps, type SatelliteSecurityErrorCode } from './client/client.js'
import { usb } from 'usb'
import * as HID from 'node-hid'
import { Complete, wrapAsync } from './lib.js'
import { ApiSurfaceInfo, ApiSurfacePluginInfo, ApiSurfacePluginsEnabled } from './apiTypes.js'
import { createLogger } from './logging.js'
import { HIDDevice, OpenDeviceResult, type SurfaceSchemaLayoutDefinition } from '@companion-surface/host'
import {
	translateModuleToSatelliteSurfaceLayout,
	translateModuleToSatelliteTransferVariables,
	translateModuleToSatelliteConfigFields,
	calculateGridSize,
} from './translateSchema.js'
import { loadSurfacePlugins } from './surface-plugin-loader.js'
import { nanoid } from 'nanoid'
import { createHash } from 'node:crypto'
import { ImageTransformer, PixelFormat } from '@julusian/image-rs'
import { ChildHandler, type ChildHandlerDependencies } from './surface-thread/child-handler.js'
import { RespawnMonitor } from 'thread-tools'
import { getNodeJsPath, getSurfaceEntrypointPath, getChildNodePath } from './node-path.js'
import { IpcDrawProps, type CheckDeviceInfo } from './surface-thread/ipc-types.js'

/** Short enough to fit on the status card of a surface */
const SECURITY_ERROR_STATUS: Record<SatelliteSecurityErrorCode, string> = {
	'server-key-mismatch': 'Companion key changed',
	'no-common-protocol': 'Encryption unsupported',
	'encryption-unavailable': 'Encryption unavailable',
	'handshake-failed': 'Encryption failed',
	rejected: 'Rejected by Companion',
}

// Force into hidraw mode
HID.setDriverType('hidraw')
HID.devices()

export type SurfaceId = string

interface PluginEntry {
	readonly handler: ChildHandler
	readonly monitor: RespawnMonitor
	initialized: boolean
}

interface SurfaceInfo {
	readonly pluginId: string
	readonly productName: string
	readonly surfaceId: SurfaceId

	readonly registerProps: DeviceRegisterProps // TODO - explode?
	readonly surfaceLayout: SurfaceSchemaLayoutDefinition
	/** Passed back with each control event, or undefined when the surface doesn't want them */
	readonly controlEventsConnectionId: string | undefined
}

export class SurfaceManager {
	readonly #logger = createLogger('SurfaceManager')

	readonly #surfaces: Map<SurfaceId, SurfaceInfo>
	/** The names the user gave the surfaces in Companion, for those that have one */
	readonly #companionNames = new Map<SurfaceId, string>()
	/** Surfaces which are in the process of being opened */
	readonly #pendingSurfaces: Set<SurfaceId>
	/** Surfaces waiting for their initial DEVICE-CONFIG packet — suppresses that packet in the global deviceConfig handler */
	readonly #readyingSurfaces: Set<SurfaceId>
	readonly #client: CompanionSatelliteClient

	readonly #plugins = new Map<string, PluginEntry>()

	/**
	 * Stable ID registry — key: `${baseSurfaceId}||${pluginId}:${devicePath}` → resolvedSurfaceId.
	 * Persists across rescans so the same physical device always gets the same resolved ID.
	 */
	readonly #idRegistryCache = new Map<string, string>()
	/** Reverse map: resolvedSurfaceId → cacheKey (used for collision checking during ID assignment) */
	readonly #idRegistryReverse = new Map<string, string>()
	/** Stash of original (pre-resolve) surfaceId + uniqueness flag, keyed by resolvedSurfaceId */
	readonly #discoveredCheckBases = new Map<string, { surfaceId: string; surfaceIdIsNotUnique: boolean }>()

	#enabledPluginsConfig: ApiSurfacePluginsEnabled = {}

	// Modules are started before connecting, so assume what current Companion versions support. A change on connect
	// restarts every module, so this way that only happens for older Companion versions
	#supportsNonSquareButtons: boolean = true
	#supportsLeds: boolean = true

	#statusString: string
	#scanIsRunning = false
	#scanPending = false

	public static async create(
		client: CompanionSatelliteClient,
		enabledPluginsConfig: ApiSurfacePluginsEnabled,
		isPackaged: boolean,
	): Promise<SurfaceManager> {
		const manager = new SurfaceManager(client, enabledPluginsConfig)

		const entrypointPath = getSurfaceEntrypointPath(isPackaged)
		const childNodePath = getChildNodePath(isPackaged)

		const rawPlugins = await loadSurfacePlugins()

		const deps: ChildHandlerDependencies = {
			resolveUniqueSurfaceId(baseSurfaceId, surfaceIdIsNotUnique, pluginId, devicePath) {
				const resolved = manager.#resolveUniqueSurfaceId(
					baseSurfaceId,
					surfaceIdIsNotUnique,
					pluginId,
					devicePath,
				)
				manager.#discoveredCheckBases.set(resolved, { surfaceId: baseSurfaceId, surfaceIdIsNotUnique })
				return resolved
			},
			forgetSurfaceId(pluginId, devicePath) {
				manager.#forgetSurfaceId(pluginId, devicePath)
			},
			notifyOpenedDiscoveredSurface(pluginId, info) {
				const handler = manager.#plugins.get(pluginId)?.handler
				if (!handler) {
					manager.#logger.warn(`notifyOpenedDiscoveredSurface: no handler for plugin "${pluginId}"`)
					return
				}
				const checkBase = manager.#discoveredCheckBases.get(info.surfaceId)
				const checkInfo: CheckDeviceInfo = {
					devicePath: '',
					surfaceId: checkBase?.surfaceId ?? info.surfaceId,
					surfaceIdIsNotUnique: checkBase?.surfaceIdIsNotUnique ?? false,
					description: info.description,
				}
				if (!manager.#tryAddSurfaceFromPlugin(handler, checkInfo, { type: 'detect', info })) {
					manager.#logger.warn(`Surface already exists: ${info.surfaceId}`)
				}
			},
			onSurfaceDisconnected(surfaceId) {
				manager.#logger.debug(`Plugin surface disconnected: ${surfaceId}`)
				manager.#cleanupSurfaceById(surfaceId)
			},
			onInputPress(surfaceId, controlId, pressed) {
				try {
					const surface = manager.#getWrappedSurface(surfaceId)
					const control = surface.registerProps.surfaceManifest.controls[controlId]
					if (!control) throw new Error(`Unknown control id: ${controlId}`)
					if (pressed) {
						manager.#client.keyDown(surfaceId, controlId, control)
					} else {
						manager.#client.keyUp(surfaceId, controlId, control)
					}
				} catch (e) {
					manager.#logger.error(`Input press for "${surfaceId}" failed: ${e}`)
				}
			},
			onInputRotate(surfaceId, controlId, delta) {
				try {
					const surface = manager.#getWrappedSurface(surfaceId)
					const control = surface.registerProps.surfaceManifest.controls[controlId]
					if (!control) throw new Error(`Unknown control id: ${controlId}`)
					if (Number.isFinite(delta) && delta !== 0) {
						manager.#client.rotate(surfaceId, controlId, control, delta)
					}
				} catch (e) {
					manager.#logger.error(`Input rotate for "${surfaceId}" failed: ${e}`)
				}
			},
			onChangePage(surfaceId, forward) {
				manager.#client.changePage(surfaceId, forward)
			},
			onPincodeEntry(surfaceId, keycode) {
				manager.#client.pincodeKey(surfaceId, keycode)
			},
			onSetVariableValue(surfaceId, name, value) {
				manager.#client.sendVariableValue(surfaceId, name, value)
			},
			onFirmwareUpdateInfo(surfaceId, updateUrl) {
				manager.#client.sendFirmwareUpdateInfo(surfaceId, updateUrl ?? '')
			},
		}

		try {
			for (const rawPlugin of rawPlugins) {
				try {
					const pluginId = rawPlugin.info.pluginId

					const nodeJsPath = await getNodeJsPath(rawPlugin.runtimeType, isPackaged)
					if (!nodeJsPath) {
						manager.#logger.warn(
							`Skipping plugin "${pluginId}": no bundled Node.js binary found for runtime "${rawPlugin.runtimeType}"`,
						)
						continue
					}

					const verificationToken = nanoid()

					const monitor = new RespawnMonitor([nodeJsPath, entrypointPath], {
						env: {
							...process.env,
							MODULE_ENTRYPOINT: rawPlugin.entrypointPath,
							MODULE_MANIFEST: rawPlugin.manifestPath,
							NODE_PATH: childNodePath,
							VERIFICATION_TOKEN: verificationToken,
						},
						maxRestarts: -1,
						kill: 5000,
						cwd: rawPlugin.basePath,
						fork: false,
						stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
					})

					// `handler` is captured by the onRegister closure below; it will be
					// assigned before the closure is ever invoked (IPC is async).
					const handler = new ChildHandler(rawPlugin.info, rawPlugin.usbIds, monitor, deps, async (token) => {
						if (token !== verificationToken) {
							const err = new Error(`Plugin "${pluginId}" sent invalid verification token`)
							manager.#logger.error(err.message)
							throw err
						}
						// Re-init on every registration so the respawned process starts scanning.
						// Do NOT await — a timeout/failure here must not propagate back through the
						// register response, which would cause the child to call process.exit(11).
						if (manager.isPluginEnabled(pluginId)) {
							handler
								.init(manager.#supportsNonSquareButtons, manager.#supportsLeds)
								.then(() => {
									manager.#logger.info(`[${pluginId}] initialized`)
									const entry = manager.#plugins.get(pluginId)
									if (entry) entry.initialized = true
									manager.scanForSurfaces()
								})
								.catch((e) => {
									manager.#logger.error(`Plugin "${pluginId}" init failed: ${e}`)
								})
						}
					})

					manager.#plugins.set(pluginId, { handler, monitor, initialized: false })

					monitor.on('stdout', (data: Buffer) =>
						manager.#logger.debug(`[${pluginId}] stdout: ${data.toString().trim()}`),
					)
					monitor.on('stderr', (data: Buffer) =>
						manager.#logger.warn(`[${pluginId}] stderr: ${data.toString().trim()}`),
					)
					monitor.on('warn', (err: Error) => manager.#logger.warn(`[${pluginId}] monitor warning: ${err}`))
					monitor.on('crash', () => manager.#logger.error(`[${pluginId}] process crashed`))
					let lastExit = 'unknown reason'
					monitor.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
						lastExit = signal ? `signal ${signal}` : `code ${code}`
					})
					monitor.on('sleep', () => {
						manager.#logger.warn(`[${pluginId}] process exited with ${lastExit}, restarting`)
						// Mark as not initialized until the respawned process completes init().
						const entry = manager.#plugins.get(pluginId)
						if (entry) entry.initialized = false
						// Clean up all surfaces belonging to this plugin — the child process
						// no longer has those device connections and will rediscover on respawn.
						for (const surfaceId of manager.#surfaces.keys().toArray()) {
							if (manager.#surfaces.get(surfaceId)?.pluginId === pluginId) {
								manager.#cleanupSurfaceById(surfaceId)
							}
						}
					})
					if (manager.isPluginEnabled(pluginId)) {
						monitor.start()
					}
				} catch (e) {
					manager.#logger.error(`Failed to create handler for plugin "${rawPlugin.info.pluginId}": ${e}`)
				}
			}
		} catch (e) {
			// Something failed, cleanup
			await Promise.allSettled(
				manager.#plugins.values().map(async ({ monitor }) => new Promise<void>((res) => monitor.stop(res))),
			)
			throw e
		}

		return manager
	}

	private constructor(client: CompanionSatelliteClient, enabledPluginsConfig: ApiSurfacePluginsEnabled) {
		this.#client = client
		this.#enabledPluginsConfig = enabledPluginsConfig
		this.#surfaces = new Map()
		this.#pendingSurfaces = new Set()
		this.#readyingSurfaces = new Set()

		try {
			usb.addEventListener('connect', this.#onUsbAttach)
			usb.addEventListener('disconnect', this.#onUsbDetach)
		} catch (e) {
			this.#logger.error(`Failed to enable usb hotplug: ${e}`)
		}

		this.#statusString = 'Connecting'
		this.#showStatusCard(this.#statusString, true)

		client.on('connected', () => {
			this.#logger.info('connected')

			if (client.approved === false) {
				// Companion refuses the surfaces until this satellite is approved, and then makes it reconnect
				this.#showStatusCard('Awaiting approval', true)
			} else {
				this.#showStatusCard('Connected', false)
			}

			// A module reads host capabilities once at init() time, so any change requires restarting
			// all modules so they re-init (and re-evaluate whether to declare e.g. `leds`).
			const newSupportsNonSquareButtons: boolean = client.supportsNonSquareBitmaps
			const newSupportsLeds: boolean = client.supportsLeds
			if (
				newSupportsNonSquareButtons !== this.#supportsNonSquareButtons ||
				newSupportsLeds !== this.#supportsLeds
			) {
				this.#logger.info(
					`Host capabilities changed (supportsNonSquareButtons: ${this.#supportsNonSquareButtons}->${newSupportsNonSquareButtons}, supportsLeds: ${this.#supportsLeds}->${newSupportsLeds}), restarting all modules`,
				)
				this.#supportsNonSquareButtons = newSupportsNonSquareButtons
				this.#supportsLeds = newSupportsLeds
				for (const [, entry] of this.#plugins.entries()) {
					if (entry.initialized) {
						entry.initialized = false
						entry.handler.destroy()
					}
				}
			}

			this.syncCapabilitiesAndRegisterAllDevices()
		})
		client.on('disconnected', () => {
			this.#logger.info('disconnected')

			// The names came from this Companion, which may not be the one connected to next
			this.#companionNames.clear()

			// A security error keeps happening until the settings change, so show that rather than 'Connecting'
			const securityError = client.securityError
			if (securityError) {
				this.#showStatusCard(SECURITY_ERROR_STATUS[securityError.code], false)
			} else {
				this.#showStatusCard('Connecting', true)
			}
		})
		client.on('connecting', () => {
			this.#showStatusCard('Connecting', true)
		})

		client.on(
			'brightness',
			wrapAsync(
				async (msg) => {
					const plugin = this.#getPluginForSurface(msg.deviceId)

					await plugin.setBrightness(msg.deviceId, msg.percent)
				},
				(e) => {
					this.#logger.error(`Set brightness: ${e}`)
				},
			),
		)
		client.on(
			'clearDeck',
			wrapAsync(
				async (msg) => {
					const plugin = this.#getPluginForSurface(msg.deviceId)

					await plugin.blankSurface(msg.deviceId)
				},
				(e) => {
					this.#logger.error(`Clear deck: ${e}`)
				},
			),
		)
		client.on(
			'draw',
			wrapAsync(
				async (msg) => {
					const surface = this.#getWrappedSurface(msg.deviceId)
					const plugin = this.#getPluginForSurface(msg.deviceId)

					if (msg.controlId === undefined && typeof msg.keyIndex !== 'number')
						throw new Error('No controlId or keyIndex provided for draw command')

					const controlId = resolveControlId(surface, msg.controlId, msg.keyIndex)
					// Ignore a bad index. This can happen if there are gaps in the layout
					if (!controlId) return

					const control = surface.registerProps.surfaceManifest.controls[controlId]
					const presetName = control?.stylePreset ?? 'default'
					const preset =
						surface.surfaceLayout.stylePresets[presetName] ?? surface.surfaceLayout.stylePresets['default']
					const bitmap = preset?.bitmap

					let image: string | undefined
					if (msg.image && bitmap) {
						const format: PixelFormat = bitmap.format ?? 'rgb'
						if (msg.image.startsWith('data:')) {
							// Compressed bitmap (png/webp) streamed by Companion (API v1.12+).
							// Decode it directly to the surface's pixel format.
							const computed = await ImageTransformer.fromImageDataUrl(msg.image).toBuffer(format)
							image = computed.buffer.toString('base64')
						} else if (format === 'rgb') {
							image = msg.image
						} else {
							const computed = await ImageTransformer.fromBuffer(
								Buffer.from(msg.image, 'base64'),
								bitmap.w,
								bitmap.h,
								'rgb',
							).toBuffer(format)
							image = computed.buffer.toString('base64')
						}
					}

					// Parse the page-number from the location
					let pageNumber: number | undefined = undefined
					if (typeof msg.location === 'string') {
						const locationParts = msg.location.split('/')
						if (locationParts.length === 3) {
							pageNumber = Number(locationParts[0])
							if (isNaN(pageNumber)) {
								this.#logger.warn(`Received invalid page number: ${locationParts[0]}`)
								pageNumber = undefined
							}
						} else {
							this.#logger.warn(`Received invalid location format: ${msg.location}`)
						}
					}

					await plugin.draw(msg.deviceId, [
						{
							pageNumber,
							controlId: controlId,
							image: image,
							color: msg.color,
							text: msg.text,
							leds: preset?.leds ? msg.leds : undefined,
							pressed: msg.pressed ?? false,
						} satisfies Complete<IpcDrawProps>,
					])
				},
				(e) => {
					this.#logger.error(`Draw: ${e}`)
				},
			),
		)
		client.on(
			'variableValue',
			wrapAsync(
				async (msg) => {
					const plugin = this.#getPluginForSurface(msg.deviceId)

					await plugin.onVariableValue(msg.deviceId, msg.name, msg.value)
				},
				(e) => {
					this.#logger.error(`Error handling variable value: ${e}`)
				},
			),
		)
		client.on(
			'lockedState',
			wrapAsync(
				async (msg) => {
					const plugin = this.#getPluginForSurface(msg.deviceId)

					await plugin.showLockedStatus(msg.deviceId, msg.locked, msg.characterCount, msg.rotation)
				},
				(e) => {
					this.#logger.error(`Clear deck: ${e}`)
				},
			),
		)
		client.on(
			'controlEvent',
			wrapAsync(
				async (msg) => {
					const surface = this.#getWrappedSurface(msg.deviceId)
					if (!surface.controlEventsConnectionId) return

					const controlId = resolveControlId(surface, msg.controlId, msg.keyIndex)
					if (!controlId) return

					const plugin = this.#getPluginForSurface(msg.deviceId)
					await plugin.controlEvent(msg.deviceId, surface.controlEventsConnectionId, controlId, msg.event)
				},
				(e) => {
					this.#logger.error(`Control event: ${e}`)
				},
			),
		)
		client.on(
			'newDevice',
			wrapAsync(
				async (msg) => {
					const plugin = this.#getPluginForSurface(msg.deviceId)

					let config: Record<string, unknown> = {}
					const surface = this.#getWrappedSurface(msg.deviceId)

					// The appearance can only be described once the device has been added
					if (surface.registerProps.surfaceAppearance) {
						this.#client.sendDeviceAppearance(msg.deviceId, surface.registerProps.surfaceAppearance)
					}

					if (this.#client.supportsDeviceSerial && surface.registerProps.configFields?.length) {
						this.#readyingSurfaces.add(msg.deviceId)
						// Companion (v1.10+) sends DEVICE-CONFIG immediately after acknowledging ADD-DEVICE
						// if there is stored config. Only wait if this surface has config fields — otherwise
						// DEVICE-CONFIG is never sent and we'd needlessly delay readySurface.
						config = await new Promise<Record<string, unknown>>((resolve) => {
							const timer = setTimeout(() => {
								client.off('deviceConfig', onConfig)
								resolve({})
							}, 100)
							const onConfig = (cfgMsg: { deviceId: string; config: Record<string, unknown> }) => {
								if (cfgMsg.deviceId !== msg.deviceId) return
								clearTimeout(timer)
								client.off('deviceConfig', onConfig)
								resolve(cfgMsg.config)
							}
							client.on('deviceConfig', onConfig)
						}).finally(() => {
							this.#readyingSurfaces.delete(msg.deviceId)
						})
					}

					await plugin.readySurface(msg.deviceId, config)
				},
				(e) => {
					this.#logger.error(`Setup device: ${e}`)
				},
			),
		)
		client.on(
			'deviceConfig',
			wrapAsync(
				async (msg) => {
					// Suppress the initial packet already consumed by the newDevice handler
					if (this.#readyingSurfaces.has(msg.deviceId)) return

					const plugin = this.#getPluginForSurface(msg.deviceId)

					await plugin.updateConfig(msg.deviceId, msg.config)
				},
				(e) => {
					this.#logger.error(`Device config update: ${e}`)
				},
			),
		)
		client.on('deviceName', (msg) => {
			if (!this.#surfaces.has(msg.deviceId)) return

			if (msg.name) {
				this.#companionNames.set(msg.deviceId, msg.name)
			} else {
				this.#companionNames.delete(msg.deviceId)
			}
		})
		client.on(
			'deviceErrored',
			wrapAsync(
				async (msg) => {
					const plugin = this.#getPluginForSurface(msg.deviceId)

					await plugin.showStatus(msg.deviceId, this.#client.displayHost, msg.message)

					// Try again to add the device, in case we can recover
					this.#delayRetryAddOfDevice(msg.deviceId)
				},
				(e) => {
					this.#logger.error(`Failed device: ${e}`)
				},
			),
		)
	}

	#delayRetryAddOfDevice(surfaceId: string) {
		setTimeout(() => {
			try {
				const surface = this.#surfaces.get(surfaceId)
				if (!surface) return

				// Don't retry if the client already has the device
				if (this.#client.hasDevice(surfaceId)) return

				this.#logger.debug(`retry add: ${surfaceId}`)

				this.#client.addDevice(surfaceId, surface.productName, surface.registerProps)
			} catch (e) {
				this.#logger.error(`Retry add failed: ${e}`)
			}
		}, 1000)
	}

	public async close(): Promise<void> {
		usb.removeEventListener('connect', this.#onUsbAttach)
		usb.removeEventListener('disconnect', this.#onUsbDetach)

		// Shut down all plugins in parallel so they all reset their surfaces within the
		// caller's shutdown window (the exit-hook `wait` in main.ts), rather than sequentially.
		await Promise.allSettled(
			this.#plugins.values().map(async ({ handler, monitor }) => {
				// Prevent the monitor from respawning the child after it exits
				monitor.shouldRestart = false
				if (monitor.child) {
					// Child is running — send a graceful destroy over IPC
					await handler.dispose()
				} else {
					// Child isn't running (sleeping between restart attempts) —
					// skip the IPC destroy to avoid a 5 s timeout, just clean up listeners
					handler.cancelListeners()
				}
				await new Promise<void>((res) => monitor.stop(res))
			}),
		)
	}

	#getWrappedSurface(surfaceId: string): SurfaceInfo {
		const surface = this.#surfaces.get(surfaceId)
		if (!surface) throw new Error(`Missing device for serial: "${surfaceId}"`)
		return surface
	}
	#getPluginForSurface(surfaceId: string): ChildHandler {
		const surface = this.#getWrappedSurface(surfaceId)
		const entry = this.#plugins.get(surface.pluginId)
		if (!entry) throw new Error(`Missing plugin for surface: "${surfaceId}"`)
		if (!entry.initialized) throw new Error(`Plugin for "${surfaceId}" is not yet initialized`)
		return entry.handler
	}

	#onUsbAttach = (_dev: unknown): void => {
		this.#logger.debug(`Found a usb device`)

		// most of the time it is available now
		this.scanForSurfaces()
		// sometimes it ends up delayed
		setTimeout(() => this.scanForSurfaces(), 1000)
	}

	#onUsbDetach = (_dev: unknown): void => {
		// Rescan after a short timeout
		setTimeout(() => this.scanForSurfaces(), 1000)
	}

	#cleanupSurfaceById(surfaceId: string): void {
		const surface = this.#surfaces.get(surfaceId)
		if (!surface) return

		try {
			// cleanup
			this.#surfaces.delete(surfaceId)
			this.#companionNames.delete(surfaceId)
			this.#client.removeDevice(surfaceId)
		} catch (_e) {
			// Ignore
		}
	}

	public syncCapabilitiesAndRegisterAllDevices(): void {
		this.#logger.debug(`registerAll ${this.#surfaces.keys().toArray().join(',')}`)
		for (const surface of this.#surfaces.values()) {
			try {
				// If it is still in the process of initialising skip it
				if (this.#pendingSurfaces.has(surface.surfaceId)) continue

				const entry = this.#plugins.get(surface.pluginId)
				if (!entry) throw new Error(`Missing plugin for surface: "${surface.surfaceId}"`)
				if (!entry.initialized) continue

				entry.handler.showStatus(surface.surfaceId, this.#client.displayHost, this.#statusString).catch((e) => {
					this.#logger.error(`Show status failed for "${surface.surfaceId}": ${e}`)
				})

				// Re-init device
				this.#client.addDevice(surface.surfaceId, surface.productName, surface.registerProps)
			} catch (e) {
				this.#logger.error(`Register failed for "${surface.surfaceId}": ${e}`)
			}
		}

		this.scanForSurfaces()
	}

	/**
	 * Scan for and open any surfaces
	 */
	public scanForSurfaces(): void {
		if (this.#scanIsRunning) {
			this.#scanPending = true
			return
		}

		this.#scanIsRunning = true
		this.#scanPending = false

		void Promise.allSettled([
			HID.devicesAsync()
				.then(async (devices) => {
					this.#logger.debug(`HID scan found ${devices.length} devices`)
					await Promise.allSettled(
						this.#plugins.entries().map(async ([pluginId, entry]) => {
							try {
								if (!this.isPluginEnabled(pluginId)) return
								if (!entry.initialized) return
								const relevant = devices.filter(
									(d) => d.path && entry.handler.isRelevantHidDevice(d.vendorId, d.productId),
								)
								if (relevant.length === 0) return
								this.#logger.debug(
									`[${pluginId}] checking ${relevant.length} HID devices: ${relevant.map((d) => `${d.vendorId.toString(16)}:${d.productId.toString(16)} ${d.path}`).join(', ')}`,
								)

								const hidDevices: HIDDevice[] = relevant.map(
									(device) =>
										({
											vendorId: device.vendorId,
											productId: device.productId,
											path: device.path!,
											serialNumber:
												device.serialNumber ||
												createHash('sha1')
													.update(`${device.vendorId}:${device.productId}`)
													.digest('hex')
													.slice(0, 20),
											manufacturer: device.manufacturer,
											product: device.product,
											release: device.release,
											interface: device.interface,
											usagePage: device.usagePage,
											usage: device.usage,
										}) satisfies Complete<HIDDevice>,
								)

								const results = await entry.handler.checkHidDevices(hidDevices)
								this.#logger.debug(
									`[${pluginId}] accepted ${results.length} of ${hidDevices.length} HID devices`,
								)
								for (const info of results) {
									const hid = hidDevices.find((d) => d.path === info.devicePath)
									if (!hid) {
										this.#logger.warn(
											`Plugin "${pluginId}" returned unknown devicePath: ${info.devicePath}`,
										)
										continue
									}
									this.#tryAddSurfaceFromPlugin(entry.handler, info, { type: 'hid', hid })
								}
							} catch (e) {
								this.#logger.error(`Plugin "${pluginId}" HID check failed: ${e}`)
							}
						}),
					)
				})
				.catch((e) => {
					this.#logger.error(`HID scan failed: ${e}`)
				}),

			...this.#plugins.entries().map(async ([pluginId, entry]) => {
				try {
					if (!this.isPluginEnabled(pluginId)) return
					if (!entry.initialized) return

					const surfaceInfos = await entry.handler.scanForDevices()
					if (surfaceInfos.length > 0)
						this.#logger.debug(`[${pluginId}] scan found ${surfaceInfos.length} devices`)
					for (const surfaceInfo of surfaceInfos) {
						this.#tryAddSurfaceFromPlugin(entry.handler, surfaceInfo, { type: 'scan' })
					}
				} catch (e) {
					this.#logger.error(`Plugin "${pluginId}" scan failed: ${e}`)
				}
			}),
		]).finally(() => {
			this.#scanIsRunning = false

			if (this.#scanPending) {
				this.scanForSurfaces()
			}
		})
	}

	/**
	 * List all of the currently open surfaces
	 */
	public getOpenSurfacesInfo(): ApiSurfaceInfo[] {
		return this.#surfaces
			.values()
			.map((surface) => ({
				pluginId: surface.pluginId,
				pluginName: this.#plugins.get(surface.pluginId)?.handler.info?.pluginName ?? 'Unknown',
				surfaceId: surface.surfaceId,
				productName: surface.productName,
				name: this.#companionNames.get(surface.surfaceId) ?? '',
			}))
			.toArray()
			.sort((a, b) => a.surfaceId.localeCompare(b.surfaceId))
	}

	/**
	 * List all of the available/installed plugins
	 */
	public getAvailablePluginsInfo(): ApiSurfacePluginInfo[] {
		return this.#plugins
			.values()
			.map(({ handler }) => handler.info)
			.toArray()
			.sort((a, b) => a.pluginName.localeCompare(b.pluginName))
	}

	private isPluginEnabled(pluginId: string): boolean {
		return this.#enabledPluginsConfig[pluginId] ?? false
	}

	public updatePluginsEnabled(enabledPlugins: ApiSurfacePluginsEnabled): void {
		const oldEnabledPlugins = this.#enabledPluginsConfig
		this.#enabledPluginsConfig = enabledPlugins

		// call init/destroy as needed
		for (const [pluginId, entry] of this.#plugins.entries()) {
			const wasEnabled = oldEnabledPlugins[pluginId] ?? false
			const isEnabled = this.isPluginEnabled(pluginId)
			if (wasEnabled === isEnabled) continue

			if (isEnabled) {
				// Spawn the child process. When it starts it will send 'register', which triggers
				// the onRegister callback in create() — that callback calls handler.init().
				entry.monitor.start()
			} else {
				entry.initialized = false
				// Gracefully close open devices, then stop the monitor so it doesn't respawn.
				entry.handler.destroy()
				entry.monitor.stop()
			}
		}

		// Disable any surfaces whose plugin has been disabled
		for (const [surfaceId, surface] of this.#surfaces.entries()) {
			if (this.isPluginEnabled(surface.pluginId)) continue

			this.#cleanupSurfaceById(surfaceId)
		}

		// Trigger a scan, to pick up anything just enabled
		this.scanForSurfaces()
	}

	#tryAddSurfaceFromPlugin(
		plugin: ChildHandler,
		pluginInfo: CheckDeviceInfo,
		openInfo:
			| {
					type: 'scan'
			  }
			| {
					type: 'hid'
					hid: HIDDevice
			  }
			| {
					type: 'detect'
					info: OpenDeviceResult
			  },
	): boolean {
		// For the 'detect' path, PluginWrapper already called shouldOpenDiscoveredSurface
		// and the OpenDeviceResult.surfaceId is already the resolvedSurfaceId.
		// For 'hid'/'scan' paths, we resolve the ID ourselves using the stable cache.
		const devicePath = openInfo.type === 'hid' ? openInfo.hid.path : pluginInfo.devicePath
		const resolvedSurfaceId =
			openInfo.type === 'detect'
				? openInfo.info.surfaceId
				: this.#resolveUniqueSurfaceId(
						pluginInfo.surfaceId,
						pluginInfo.surfaceIdIsNotUnique,
						plugin.info.pluginId,
						devicePath,
					)

		if (this.#pendingSurfaces.has(resolvedSurfaceId) || this.#surfaces.has(resolvedSurfaceId)) return false
		this.#pendingSurfaces.add(resolvedSurfaceId)

		// Determine the serial number and uniqueness from either stashed info (detect) or the pluginInfo directly
		const serialNumber = pluginInfo.surfaceId
		const serialIsUnique = !pluginInfo.surfaceIdIsNotUnique

		this.#logger.debug(
			`adding new surface: ${resolvedSurfaceId} (serial=${serialNumber}, unique=${serialIsUnique})`,
		)
		this.#logger.debug(`existing = ${JSON.stringify(this.#surfaces.keys().toArray())}`)

		const pOpen =
			openInfo.type === 'hid'
				? plugin.openHidDevice(openInfo.hid, resolvedSurfaceId)
				: openInfo.type === 'scan'
					? plugin.openScannedDevice(pluginInfo, resolvedSurfaceId)
					: Promise.resolve(openInfo.info)

		pOpen
			.then(async (result) => {
				if (!result) return

				// Ensure the plugin is still enabled and the same instance
				if (
					!this.isPluginEnabled(plugin.info.pluginId) ||
					this.#plugins.get(plugin.info.pluginId)?.handler !== plugin
				) {
					return
				}

				let bitmapSize = result.surfaceLayout.stylePresets.default.bitmap
				if (!bitmapSize) {
					bitmapSize = Object.values(result.surfaceLayout.stylePresets).find((s) => !!s.bitmap)?.bitmap
				}

				const openedInfo: SurfaceInfo = {
					pluginId: plugin.info.pluginId,
					surfaceId: resolvedSurfaceId,
					productName: pluginInfo.description,
					surfaceLayout: result.surfaceLayout,
					controlEventsConnectionId: result.controlEvents?.connectionId,
					registerProps: {
						serialNumber,
						serialIsUnique,

						brightness: result.supportsBrightness,
						surfaceManifest: translateModuleToSatelliteSurfaceLayout(result.surfaceLayout),
						transferVariables: translateModuleToSatelliteTransferVariables(result.transferVariables),
						configFields: translateModuleToSatelliteConfigFields(result.configFields),
						canChangePage: result.canChangePage,
						controlEvents: !!result.controlEvents,
						surfaceAppearance: result.surfaceAppearance,

						gridSize: calculateGridSize(result.surfaceLayout),
						fallbackBitmapSize: bitmapSize ? Math.min(bitmapSize.h, bitmapSize.w) : 0,
					},
				}

				this.#surfaces.set(resolvedSurfaceId, openedInfo)

				this.#client.addDevice(resolvedSurfaceId, openedInfo.productName, openedInfo.registerProps)
			})
			.catch((e) => {
				this.#logger.error(`Open "${resolvedSurfaceId}" failed: ${e}`)
			})
			.finally(() => {
				this.#pendingSurfaces.delete(resolvedSurfaceId)
				// Clean up stashed discovery info
				this.#discoveredCheckBases.delete(resolvedSurfaceId)
			})

		return true
	}

	/**
	 * Return a stable collision-resolved surface ID for a device.
	 *
	 * The cache key is `{baseSurfaceId}||{pluginId}:{devicePath}`. If the same
	 * (surfaceId, pluginId, devicePath) tuple has been seen before, the same
	 * resolved ID is returned — regardless of whether the device is currently open.
	 * This prevents re-scans from generating new IDs for already-open devices.
	 *
	 * Collisions (two different devices sharing the same base surfaceId) are broken
	 * by appending `-dev2`, `-dev3`, … matching Companion's suffix convention.
	 */
	#resolveUniqueSurfaceId(
		baseSurfaceId: string,
		surfaceIdIsNotUnique: boolean,
		pluginId: string,
		devicePath: string,
	): string {
		const cacheKey = `${baseSurfaceId}||${pluginId}:${devicePath}`

		const cached = this.#idRegistryCache.get(cacheKey)
		if (cached !== undefined) return cached

		for (let i = 1; ; i++) {
			const resolvedId = i > 1 || surfaceIdIsNotUnique ? `${baseSurfaceId}-dev${i}` : baseSurfaceId
			if (!this.#idRegistryReverse.has(resolvedId)) {
				this.#idRegistryCache.set(cacheKey, resolvedId)
				this.#idRegistryReverse.set(resolvedId, cacheKey)
				return resolvedId
			}
		}
	}

	/**
	 * Remove the ID registry entry for a device that is no longer present.
	 * Called from the per-plugin forgetDiscoveredSurfaces handler.
	 */
	#forgetSurfaceId(pluginId: string, devicePath: string): void {
		const pathSuffix = `||${pluginId}:${devicePath}`
		for (const [key, resolvedId] of this.#idRegistryCache.entries()) {
			if (key.endsWith(pathSuffix)) {
				this.#idRegistryCache.delete(key)
				this.#idRegistryReverse.delete(resolvedId)
				break
			}
		}
	}

	#statusCardTimer: NodeJS.Timeout | undefined
	#showStatusCard(message: string, runLoop: boolean): void {
		this.#statusString = message

		if (this.#statusCardTimer) {
			clearInterval(this.#statusCardTimer)
			this.#statusCardTimer = undefined
		}

		if (runLoop) {
			let dots = ''
			this.#statusCardTimer = setInterval(() => {
				dots += ' .'
				if (dots.length > 7) dots = ''

				this.#doDrawStatusCard(message + dots)
			}, 1000)
		}

		this.#doDrawStatusCard(message)
	}

	#doDrawStatusCard(message: string) {
		for (const dev of this.#surfaces.values()) {
			const plugin = this.#plugins.get(dev.pluginId)
			if (!plugin) continue

			plugin.handler.showStatus(dev.surfaceId, this.#client.displayHost, message).catch((e) => {
				this.#logger.error(`Show status failed for "${dev.surfaceId}": ${e}`)
			})
		}
	}
}

/**
 * Find the control a message is for. Companion addresses a control by its id when the surface was added with a
 * manifest, or otherwise by its index in the grid
 */
function resolveControlId(
	surface: SurfaceInfo,
	controlId: string | undefined,
	keyIndex: number | undefined,
): string | undefined {
	if (controlId !== undefined) return controlId
	if (keyIndex === undefined) return undefined

	const { columns } = surface.registerProps.gridSize
	const row = Math.floor(keyIndex / columns)
	const column = keyIndex % columns

	return Object.entries(surface.registerProps.surfaceManifest.controls).find(
		([_id, control]) => control.row === row && control.column === column,
	)?.[0]
}
