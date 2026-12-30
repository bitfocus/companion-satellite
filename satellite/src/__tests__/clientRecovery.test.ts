import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
	CompanionSatelliteClient,
	type CompanionSatelliteSocketFactory,
	type DeviceRegisterProps,
} from '../client/client.js'
import type { ICompanionSatelliteClient, ICompanionSatelliteClientOptions } from '../client/socketImplementations.js'

class FakeSocket implements ICompanionSatelliteClient {
	readonly writes: string[] = []
	ended = false
	destroyed = false

	constructor(private readonly options: ICompanionSatelliteClientOptions) {}

	connect(): void {
		this.options.onConnect()
	}

	receive(line: string): void {
		this.options.onData(Buffer.from(`${line}\n`), false)
	}

	close(): void {
		this.options.onClose()
	}

	write(data: string): void {
		this.writes.push(data)
	}

	end(): void {
		this.ended = true
	}

	destroy(): void {
		this.destroyed = true
	}
}

function createClient(): { client: CompanionSatelliteClient; sockets: FakeSocket[] } {
	const sockets: FakeSocket[] = []
	const socketFactory: CompanionSatelliteSocketFactory = (options) => {
		const socket = new FakeSocket(options)
		sockets.push(socket)
		return socket
	}

	return { client: new CompanionSatelliteClient({ socketFactory }), sockets }
}

const CONNECTION = { mode: 'tcp', host: '127.0.0.1', port: 16622 } as const

describe('CompanionSatelliteClient connection recovery', () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	it('reconnects when the connection is lost', async () => {
		const { client, sockets } = createClient()
		const disconnected = vi.fn()
		client.on('disconnected', disconnected)

		await client.connect(CONNECTION)
		sockets[0].connect()
		sockets[0].close()

		expect(client.connected).toBe(false)
		expect(disconnected).toHaveBeenCalledOnce()

		await vi.advanceTimersByTimeAsync(1000)
		expect(sockets).toHaveLength(2)
	})

	it('ignores a delayed close from a socket which has been replaced', async () => {
		const { client, sockets } = createClient()

		await client.connect(CONNECTION)
		sockets[0].connect()

		await client.connect({ ...CONNECTION, host: '127.0.0.2' })
		sockets[1].connect()
		sockets[0].close()

		expect(client.connected).toBe(true)
		await vi.advanceTimersByTimeAsync(1000)
		expect(sockets).toHaveLength(2)
	})

	it('ignores data from a socket which has been replaced', async () => {
		const { client, sockets } = createClient()
		const logs: string[] = []
		client.on('log', (l) => logs.push(l))

		await client.connect(CONNECTION)
		sockets[0].connect()
		await client.connect({ ...CONNECTION, host: '127.0.0.2' })

		sockets[0].receive('BEGIN CompanionVersion=4.0.0 ApiVersion=1.7.0')
		expect(logs.some((l) => l.startsWith('Connected to Companion'))).toBe(false)
	})

	it('resets the state of the old connection when connecting again', async () => {
		const { client, sockets } = createClient()
		const disconnected = vi.fn()
		client.on('disconnected', disconnected)

		await client.connect(CONNECTION)
		sockets[0].connect()

		await client.connect({ ...CONNECTION, host: '127.0.0.2' })

		expect(disconnected).toHaveBeenCalledOnce()
		expect(client.connected).toBe(false)
		expect(sockets[0].ended).toBe(true)
	})

	it('resets the state straight away on disconnect, without waiting for the socket to close', async () => {
		const { client, sockets } = createClient()
		const disconnected = vi.fn()
		client.on('disconnected', disconnected)

		await client.connect(CONNECTION)
		sockets[0].connect()
		client.disconnect()

		expect(sockets[0].ended).toBe(true)
		expect(client.connected).toBe(false)
		expect(disconnected).toHaveBeenCalledOnce()

		// The close arriving later must not emit again, or reconnect
		sockets[0].close()
		expect(disconnected).toHaveBeenCalledOnce()
		await vi.advanceTimersByTimeAsync(1000)
		expect(sockets).toHaveLength(1)
	})

	it('reconnects when the handshake never completes, even while pings are answered', async () => {
		const { client, sockets } = createClient()

		await client.connect(CONNECTION)
		sockets[0].connect()

		// Answer the pings, so that the ping timeout doesn't fire
		const pong = setInterval(() => sockets[0].receive('PONG'), 100)
		await vi.advanceTimersByTimeAsync(9999)
		expect(sockets[0].destroyed).toBe(false)

		await vi.advanceTimersByTimeAsync(1)
		clearInterval(pong)
		expect(sockets[0].destroyed).toBe(true)

		sockets[0].close()
		await vi.advanceTimersByTimeAsync(1000)
		expect(sockets).toHaveLength(2)
	})

	it('reconnects when connecting takes too long', async () => {
		const { client, sockets } = createClient()

		await client.connect(CONNECTION)

		await vi.advanceTimersByTimeAsync(10000)
		expect(sockets[0].destroyed).toBe(true)

		sockets[0].close()
		await vi.advanceTimersByTimeAsync(1000)
		expect(sockets).toHaveLength(2)
	})

	it('reconnects when CAPS never arrives', async () => {
		const { client, sockets } = createClient()

		await client.connect(CONNECTION)
		sockets[0].connect()
		sockets[0].receive('BEGIN CompanionVersion=4.0.0 ApiVersion=1.10.0')

		// Answer the pings, so that the ping timeout doesn't fire
		const pong = setInterval(() => sockets[0].receive('PONG'), 100)
		await vi.advanceTimersByTimeAsync(9999)
		expect(sockets[0].destroyed).toBe(false)

		await vi.advanceTimersByTimeAsync(1)
		clearInterval(pong)
		expect(sockets[0].destroyed).toBe(true)
	})

	it('keeps the connection once the handshake completes', async () => {
		const { client, sockets } = createClient()
		const connected = vi.fn()
		client.on('connected', connected)

		await client.connect(CONNECTION)
		sockets[0].connect()
		sockets[0].receive('BEGIN CompanionVersion=4.0.0 ApiVersion=1.10.0')
		sockets[0].receive('CAPS')

		const pong = setInterval(() => sockets[0].receive('PONG'), 100)
		await vi.advanceTimersByTimeAsync(20000)
		clearInterval(pong)

		expect(connected).toHaveBeenCalledOnce()
		expect(sockets[0].destroyed).toBe(false)
	})

	it('destroys a socket which is still connecting on disconnect', async () => {
		const { client, sockets } = createClient()

		await client.connect(CONNECTION)
		client.disconnect()

		expect(sockets[0].destroyed).toBe(true)
		expect(sockets[0].ended).toBe(false)

		// Should it connect anyway, it is not used
		sockets[0].connect()
		expect(client.connected).toBe(false)
	})
})

const DEVICE_PROPS: DeviceRegisterProps = {
	serialNumber: 'abc',
	serialIsUnique: true,
	brightness: true,
	surfaceManifest: { stylePresets: { default: {} }, controls: {} },
	transferVariables: undefined,
	configFields: undefined,
	canChangePage: undefined,
	gridSize: { rows: 2, columns: 2 },
	fallbackBitmapSize: 72,
	controlEvents: false,
	surfaceAppearance: null,
}

describe('CompanionSatelliteClient device registration', () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	async function createConnectedClient() {
		const { client, sockets } = createClient()
		const deviceErrors: string[] = []
		client.on('deviceErrored', ({ deviceId }) => deviceErrors.push(deviceId))

		await client.connect(CONNECTION)
		const socket = sockets[0]
		socket.connect()
		socket.receive('BEGIN CompanionVersion=4.0.0 ApiVersion=1.7.0')
		await vi.advanceTimersByTimeAsync(0)

		// Keep the connection alive while time is advanced
		const pong = setInterval(() => socket.receive('PONG'), 100)
		onTestFinished(() => clearInterval(pong))

		return { client, socket, deviceErrors }
	}

	it('gives up on the device when Companion does not reply to ADD-DEVICE', async () => {
		const { client, socket, deviceErrors } = await createConnectedClient()

		client.addDevice('dev1', 'Test', DEVICE_PROPS)
		expect(socket.writes.some((w) => w.startsWith('ADD-DEVICE'))).toBe(true)
		expect(client.hasDevice('dev1')).toBe(true)
		expect(() => client.addDevice('dev1', 'Test', DEVICE_PROPS)).toThrow('Device is already being added')

		await vi.advanceTimersByTimeAsync(9999)
		expect(client.hasDevice('dev1')).toBe(true)

		await vi.advanceTimersByTimeAsync(1)
		expect(client.hasDevice('dev1')).toBe(false)
		expect(deviceErrors).toEqual(['dev1'])

		// It can then be retried
		client.addDevice('dev1', 'Test', DEVICE_PROPS)
		expect(client.hasDevice('dev1')).toBe(true)
	})

	it('keeps the device once Companion has accepted it', async () => {
		const { client, socket, deviceErrors } = await createConnectedClient()
		const newDevices: string[] = []
		client.on('newDevice', ({ deviceId }) => newDevices.push(deviceId))

		client.addDevice('dev1', 'Test', DEVICE_PROPS)
		socket.receive('ADD-DEVICE OK DEVICEID=dev1')

		await vi.advanceTimersByTimeAsync(20000)
		expect(client.hasDevice('dev1')).toBe(true)
		expect(newDevices).toEqual(['dev1'])
		expect(deviceErrors).toEqual([])
	})

	it('handles Companion replying while ADD-DEVICE is being sent', async () => {
		const { client, socket, deviceErrors } = await createConnectedClient()

		const write = socket.write.bind(socket)
		socket.write = (data) => {
			write(data)
			if (data.startsWith('ADD-DEVICE')) socket.receive('ADD-DEVICE OK DEVICEID=dev1')
		}

		client.addDevice('dev1', 'Test', DEVICE_PROPS)

		await vi.advanceTimersByTimeAsync(20000)
		expect(client.hasDevice('dev1')).toBe(true)
		expect(deviceErrors).toEqual([])
	})

	it('releases the device when Companion rejects it, so that it can be retried', async () => {
		const { client, socket, deviceErrors } = await createConnectedClient()

		client.addDevice('dev1', 'Test', DEVICE_PROPS)
		socket.receive('ADD-DEVICE ERROR DEVICEID=dev1 MESSAGE=Rejected')

		expect(client.hasDevice('dev1')).toBe(false)
		expect(deviceErrors).toEqual(['dev1'])

		// The timeout must not report it a second time
		await vi.advanceTimersByTimeAsync(20000)
		expect(deviceErrors).toEqual(['dev1'])
	})

	it('ignores the reply to a retry once the device has been added', async () => {
		const { client, socket, deviceErrors } = await createConnectedClient()
		const newDevices: string[] = []
		client.on('newDevice', ({ deviceId }) => newDevices.push(deviceId))

		client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await vi.advanceTimersByTimeAsync(10000)
		client.addDevice('dev1', 'Test', DEVICE_PROPS)

		// The reply to the first ADD-DEVICE arrives late, followed by the reply to the retry
		socket.receive('ADD-DEVICE OK DEVICEID=dev1')
		socket.receive('ADD-DEVICE ERROR DEVICEID=dev1 MESSAGE="Already added"')

		expect(client.hasDevice('dev1')).toBe(true)
		expect(newDevices).toEqual(['dev1'])
		expect(deviceErrors).toEqual(['dev1']) // Only from the timeout

		await vi.advanceTimersByTimeAsync(20000)
		expect(deviceErrors).toEqual(['dev1'])
	})

	it('ignores the reply to ADD-DEVICE for a device removed while it was being added', async () => {
		const { client, socket } = await createConnectedClient()
		const newDevices: string[] = []
		client.on('newDevice', ({ deviceId }) => newDevices.push(deviceId))

		client.addDevice('dev1', 'Test', DEVICE_PROPS)
		client.removeDevice('dev1')
		socket.receive('ADD-DEVICE OK DEVICEID=dev1')

		expect(client.hasDevice('dev1')).toBe(false)
		expect(newDevices).toEqual([])

		// It can still be added again
		client.addDevice('dev1', 'Test', DEVICE_PROPS)
		socket.receive('ADD-DEVICE OK DEVICEID=dev1')
		expect(client.hasDevice('dev1')).toBe(true)
		expect(newDevices).toEqual(['dev1'])
	})

	it('ignores a late reply to ADD-DEVICE for a device removed after timing out', async () => {
		const { client, socket } = await createConnectedClient()

		client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await vi.advanceTimersByTimeAsync(10000)
		client.removeDevice('dev1')
		socket.receive('ADD-DEVICE OK DEVICEID=dev1')

		expect(client.hasDevice('dev1')).toBe(false)
	})

	it('does not leave the device pending when ADD-DEVICE cannot be sent', async () => {
		const { client, deviceErrors } = await createConnectedClient()

		expect(() => client.addDevice('dev1', 'Bad\nName', DEVICE_PROPS)).toThrow('newlines')
		expect(client.hasDevice('dev1')).toBe(false)

		await vi.advanceTimersByTimeAsync(20000)
		expect(deviceErrors).toEqual([])
	})

	it('cancels the timeout of a pending device when the connection is lost', async () => {
		const { client, socket, deviceErrors } = await createConnectedClient()

		client.addDevice('dev1', 'Test', DEVICE_PROPS)
		socket.close()

		expect(client.hasDevice('dev1')).toBe(false)
		await vi.advanceTimersByTimeAsync(20000)
		expect(deviceErrors).toEqual([])
	})
})
