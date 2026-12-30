import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { parseLineParameters, splitSatelliteCommand } from '@companion-app/satellite-protocol/codec'
import type { SatelliteSurfaceAppearance } from '@companion-app/satellite-protocol/schemas'
import { CompanionSatelliteClient, type DeviceRegisterProps } from '../client/client.js'

const APPEARANCE: SatelliteSurfaceAppearance = {
	size: { width: 100, height: 50 },
	bodyColor: '#202020',
	controls: { '0/0': { x: 0, y: 0, width: 50, height: 50 } },
}

function registerProps(overrides: Partial<DeviceRegisterProps> = {}): DeviceRegisterProps {
	return {
		serialNumber: 'abc',
		serialIsUnique: true,
		brightness: true,
		surfaceManifest: {
			stylePresets: { default: { bitmap: { w: 72, h: 72 } } },
			controls: { '0/0': { row: 0, column: 0 } },
		},
		transferVariables: undefined,
		configFields: undefined,
		canChangePage: undefined,
		controlEvents: true,
		surfaceAppearance: APPEARANCE,
		gridSize: { rows: 1, columns: 1 },
		fallbackBitmapSize: 72,
		...overrides,
	}
}

/** A fake Companion, which records the lines the client sends */
class FakeCompanion {
	readonly lines: string[] = []
	#server: Server
	#socket: Socket | undefined
	#waiters: Array<() => void> = []

	constructor() {
		this.#server = createServer((socket) => {
			this.#socket = socket
			let buffer = ''
			socket.on('data', (data) => {
				buffer += data.toString()
				let i
				while ((i = buffer.indexOf('\n')) !== -1) {
					const line = buffer.slice(0, i)
					buffer = buffer.slice(i + 1)
					if (!line.startsWith('PING')) this.lines.push(line)
				}
				for (const w of this.#waiters.splice(0)) w()
			})
			this.#notify()
		})
	}

	#notify() {
		for (const w of this.#waiters.splice(0)) w()
	}

	async listen(): Promise<number> {
		await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve))
		return (this.#server.address() as AddressInfo).port
	}

	send(line: string): void {
		this.#socket?.write(`${line}\n`)
	}

	/** Wait until a condition holds, re-checking whenever something arrives */
	async waitFor<T>(fn: () => T | undefined): Promise<T> {
		const deadline = Date.now() + 2000
		for (;;) {
			const result = fn()
			if (result !== undefined) return result
			if (Date.now() > deadline) throw new Error('Timed out')
			await new Promise<void>((resolve) => {
				this.#waiters.push(resolve)
				setTimeout(resolve, 20)
			})
		}
	}

	/** The parameters of the last line sent with this command */
	lastMessage(command: string): Record<string, string | true> | undefined {
		const line = this.lines.findLast((l) => splitSatelliteCommand(l).command === command)
		return line
			? (parseLineParameters(splitSatelliteCommand(line).body) as Record<string, string | true>)
			: undefined
	}

	get hasClient(): boolean {
		return !!this.#socket
	}

	async close(): Promise<void> {
		this.#socket?.destroy()
		await new Promise<void>((resolve) => this.#server.close(() => resolve()))
	}
}

describe('CompanionSatelliteClient control events and appearance', () => {
	let companion: FakeCompanion
	let client: CompanionSatelliteClient

	afterEach(async () => {
		client?.disconnect()
		await companion?.close()
	})

	async function connect(apiVersion: string): Promise<void> {
		companion = new FakeCompanion()
		const port = await companion.listen()

		client = new CompanionSatelliteClient()
		client.on('error', () => null)
		const connected = new Promise<void>((resolve) => client.once('connected', resolve))
		await client.connect({ mode: 'tcp', host: '127.0.0.1', port })

		await companion.waitFor(() => (companion.hasClient ? true : undefined))
		companion.send(`BEGIN CompanionVersion=5.3.0 ApiVersion=${apiVersion}`)
		companion.send('CAPS SUBSCRIPTIONS=0')
		await connected
	}

	async function addDevice(props: DeviceRegisterProps): Promise<Record<string, string | true>> {
		client.addDevice('dev1', 'Test', props)
		return companion.waitFor(() => companion.lastMessage('ADD-DEVICE'))
	}

	it('requests control events when Companion supports them', async () => {
		await connect('1.17.0')

		const params = await addDevice(registerProps())
		expect(params.CONTROL_EVENTS).toBe('press,hold')
	})

	it('does not request control events from an older Companion', async () => {
		await connect('1.16.0')

		const params = await addDevice(registerProps())
		expect(params.CONTROL_EVENTS).toBeUndefined()
	})

	it('does not request control events for a surface which does not want them', async () => {
		await connect('1.17.0')

		const params = await addDevice(registerProps({ controlEvents: false }))
		expect(params.CONTROL_EVENTS).toBeUndefined()
	})

	it('reports control events by control id or key, and ignores unknown events', async () => {
		await connect('1.17.0')

		const events: unknown[] = []
		client.on('controlEvent', (e) => events.push(e))

		companion.send('CONTROL-EVENT DEVICEID=dev1 CONTROLID="0/0" EVENT=press')
		companion.send('CONTROL-EVENT DEVICEID=dev1 KEY=3 EVENT=hold')
		companion.send('CONTROL-EVENT DEVICEID=dev1 CONTROLID="0/0" EVENT=double-press')
		companion.send('CONTROL-EVENT DEVICEID=dev1 CONTROLID="0/0" EVENT=hold')

		await companion.waitFor(() => (events.length >= 3 ? true : undefined))
		expect(events).toEqual([
			{ deviceId: 'dev1', controlId: '0/0', keyIndex: undefined, event: 'press' },
			{ deviceId: 'dev1', controlId: undefined, keyIndex: 3, event: 'hold' },
			{ deviceId: 'dev1', controlId: '0/0', keyIndex: undefined, event: 'hold' },
		])
	})

	it('sends the appearance as base64 json', async () => {
		await connect('1.15.0')

		client.sendDeviceAppearance('dev1', APPEARANCE)

		const params = await companion.waitFor(() => companion.lastMessage('DEVICE-APPEARANCE'))
		expect(params.DEVICEID).toBe('dev1')
		expect(JSON.parse(Buffer.from(String(params.APPEARANCE), 'base64').toString())).toEqual(APPEARANCE)
	})

	it('does not send the appearance to a Companion which does not support it', async () => {
		await connect('1.14.0')

		client.sendDeviceAppearance('dev1', APPEARANCE)
		client.changePage('dev1', true)

		// The page change is sent after, so once it has arrived the appearance would have too
		await companion.waitFor(() => companion.lastMessage('CHANGE-PAGE'))
		expect(companion.lastMessage('DEVICE-APPEARANCE')).toBeUndefined()
	})
})

describe('CompanionSatelliteClient surface names', () => {
	let companion: FakeCompanion
	let client: CompanionSatelliteClient

	afterEach(async () => {
		client?.disconnect()
		await companion?.close()
	})

	async function connect(apiVersion: string): Promise<void> {
		companion = new FakeCompanion()
		const port = await companion.listen()

		client = new CompanionSatelliteClient()
		client.on('error', () => null)
		const connected = new Promise<void>((resolve) => client.once('connected', resolve))
		await client.connect({ mode: 'tcp', host: '127.0.0.1', port })

		await companion.waitFor(() => (companion.hasClient ? true : undefined))
		companion.send(`BEGIN CompanionVersion=5.3.0 ApiVersion=${apiVersion}`)
		companion.send('CAPS SUBSCRIPTIONS=0')
		await connected
	}

	it('sends an empty default name, so Companion reports the name the user set', async () => {
		await connect('1.18.0')

		client.addDevice('dev1', 'Test', registerProps())
		const params = await companion.waitFor(() => companion.lastMessage('ADD-DEVICE'))
		expect(params.DEFAULT_NAME).toBe('')
	})

	it('does not send a default name to an older Companion', async () => {
		await connect('1.17.0')

		client.addDevice('dev1', 'Test', registerProps())
		const params = await companion.waitFor(() => companion.lastMessage('ADD-DEVICE'))
		expect(params.DEFAULT_NAME).toBeUndefined()
	})

	it('reports the names Companion sends', async () => {
		await connect('1.18.0')

		const names: unknown[] = []
		client.on('deviceName', (e) => names.push(e))

		companion.send('DEVICE-NAME DEVICEID=dev1 NAME="Main desk"')
		companion.send('DEVICE-NAME DEVICEID=dev1 NAME=""')

		await companion.waitFor(() => (names.length >= 2 ? true : undefined))
		expect(names).toEqual([
			{ deviceId: 'dev1', name: 'Main desk' },
			{ deviceId: 'dev1', name: '' },
		])
	})
})
