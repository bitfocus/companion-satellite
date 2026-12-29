import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { parseLineParameters, splitSatelliteCommand, type ParsedParams } from '@companion-app/satellite-protocol/codec'
import {
	CompanionSatelliteClient,
	type CompanionSatelliteClientDrawProps,
	type DeviceRegisterProps,
} from '../client/client.js'

const DEVICE_PROPS: DeviceRegisterProps = {
	serialNumber: 'abc',
	serialIsUnique: true,
	brightness: true,
	surfaceManifest: {
		stylePresets: { default: { bitmap: { w: 10, h: 10 } }, empty: {} },
		controls: {
			'0/0': { row: 0, column: 0 },
			'0/1': { row: 0, column: 1 },
			'1/0': { row: 1, column: 0, stylePreset: 'empty' },
		},
	},
	transferVariables: undefined,
	configFields: undefined,
	canChangePage: undefined,
	gridSize: { rows: 2, columns: 2 },
	fallbackBitmapSize: 72,
	controlEvents: false,
	surfaceAppearance: null,
}

// Two controls with a 10x10 bitmap, counted as RGBA
const BYTES_PER_FRAME = 2 * 10 * 10 * 4

interface SentMessage {
	command: string
	params: ParsedParams
}

/**
 * Connect a client to a fake socket, completing the handshake with a Companion which supports bitmap caching
 */
async function createConnectedClient(caps = 'BITMAP_CACHE=1'): Promise<{
	client: CompanionSatelliteClient
	sent: SentMessage[]
	draws: CompanionSatelliteClientDrawProps[]
	receive: (line: string) => void
}> {
	const client = new CompanionSatelliteClient()
	const sent: SentMessage[] = []
	const draws: CompanionSatelliteClientDrawProps[] = []

	const internals = client as any
	internals.socket = {
		write: (data: string) => {
			for (const line of data.split('\n').filter(Boolean)) {
				const { command, body } = splitSatelliteCommand(line)
				sent.push({ command, params: parseLineParameters(body) })
			}
		},
		destroy: () => {},
		end: () => {},
	}
	internals._connected = true

	const receive = (line: string) => internals._handleReceivedData(internals.socket, Buffer.from(`${line}\n`), false)
	client.on('draw', (props) => draws.push(props))

	receive('BEGIN CompanionVersion=5.2.0 ApiVersion=1.16.0')
	receive(`CAPS ${caps}`)
	await new Promise((resolve) => setImmediate(resolve))

	return { client, sent, draws, receive }
}

const flush = async () => new Promise((resolve) => setImmediate(resolve))

const SHRINK_DELAY = 10000

describe('bitmap cache', () => {
	let ctx: Awaited<ReturnType<typeof createConnectedClient>>
	beforeEach(async () => {
		// Only fake the timers, as flush() relies on setImmediate
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		ctx = await createConnectedClient()
	})
	afterEach(() => {
		vi.useRealTimers()
	})

	it('scales the budget by the bitmaps of each device', async () => {
		ctx.client.setBitmapCacheBitmapsPerButton(5)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		ctx.client.addDevice('dev2', 'Test', DEVICE_PROPS)
		await flush()

		const budgets = ctx.sent.filter((m) => m.command === 'BITMAP-CACHE')
		expect(budgets).toEqual([{ command: 'BITMAP-CACHE', params: { BYTES: `${BYTES_PER_FRAME * 5 * 2}` } }])

		ctx.client.removeDevice('dev2')
		await flush()
		vi.advanceTimersByTime(SHRINK_DELAY)
		await flush()
		expect(ctx.sent.filter((m) => m.command === 'BITMAP-CACHE').at(-1)?.params.BYTES).toBe(`${BYTES_PER_FRAME * 5}`)
	})

	it('holds the cache for a while after a device goes away', async () => {
		ctx.client.setBitmapCacheBitmapsPerButton(5)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await flush()

		ctx.client.removeDevice('dev1')
		await flush()
		vi.advanceTimersByTime(SHRINK_DELAY - 1)
		await flush()
		expect(ctx.sent.filter((m) => m.command === 'BITMAP-CACHE').map((m) => m.params.BYTES)).toEqual([
			`${BYTES_PER_FRAME * 5}`,
		])

		vi.advanceTimersByTime(1)
		await flush()
		expect(ctx.sent.filter((m) => m.command === 'BITMAP-CACHE').map((m) => m.params.BYTES)).toEqual([
			`${BYTES_PER_FRAME * 5}`,
			'0',
		])
	})

	it('gives each device that goes away the full delay', async () => {
		ctx.client.setBitmapCacheBitmapsPerButton(5)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		ctx.client.addDevice('dev2', 'Test', DEVICE_PROPS)
		await flush()
		const budgets = () => ctx.sent.filter((m) => m.command === 'BITMAP-CACHE').map((m) => m.params.BYTES)

		ctx.client.removeDevice('dev1')
		await flush()
		vi.advanceTimersByTime(SHRINK_DELAY - 1000)
		ctx.client.removeDevice('dev2')
		await flush()

		// dev1's delay has passed, but dev2 has only just gone
		vi.advanceTimersByTime(1000)
		await flush()
		expect(budgets()).toEqual([`${BYTES_PER_FRAME * 5 * 2}`])

		vi.advanceTimersByTime(SHRINK_DELAY - 1000)
		await flush()
		expect(budgets()).toEqual([`${BYTES_PER_FRAME * 5 * 2}`, '0'])
	})

	it('keeps the cache when a device is replugged', async () => {
		ctx.client.setBitmapCacheBitmapsPerButton(5)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await flush()

		ctx.client.removeDevice('dev1')
		await flush()
		vi.advanceTimersByTime(SHRINK_DELAY / 2)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await flush()
		vi.advanceTimersByTime(SHRINK_DELAY * 2)
		await flush()

		expect(ctx.sent.filter((m) => m.command === 'BITMAP-CACHE').map((m) => m.params.BYTES)).toEqual([
			`${BYTES_PER_FRAME * 5}`,
		])
	})

	it('gives a device which goes away again after a replug the full delay', async () => {
		ctx.client.setBitmapCacheBitmapsPerButton(5)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await flush()
		const budgets = () => ctx.sent.filter((m) => m.command === 'BITMAP-CACHE').map((m) => m.params.BYTES)

		ctx.client.removeDevice('dev1')
		await flush()
		vi.advanceTimersByTime(5000)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await flush()
		vi.advanceTimersByTime(1000)
		ctx.client.removeDevice('dev1')
		await flush()

		// The first removal's delay would end here, but it was cancelled by the replug
		vi.advanceTimersByTime(SHRINK_DELAY - 6000)
		await flush()
		expect(budgets()).toEqual([`${BYTES_PER_FRAME * 5}`])

		vi.advanceTimersByTime(6000)
		await flush()
		expect(budgets()).toEqual([`${BYTES_PER_FRAME * 5}`, '0'])
	})

	it('sends a budget again after Companion rejects it', async () => {
		ctx.client.setBitmapCacheBitmapsPerButton(5)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await flush()
		ctx.receive('BITMAP-CACHE ERROR MESSAGE="Something went wrong"')

		ctx.client.setBitmapCacheBitmapsPerButton(5)
		await flush()

		expect(ctx.sent.filter((m) => m.command === 'BITMAP-CACHE').map((m) => m.params.BYTES)).toEqual([
			`${BYTES_PER_FRAME * 5}`,
			`${BYTES_PER_FRAME * 5}`,
		])
	})

	it('grows the cache straight away while a shrink is held back', async () => {
		ctx.client.setBitmapCacheBitmapsPerButton(5)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		ctx.client.addDevice('dev2', 'Test', DEVICE_PROPS)
		await flush()

		ctx.client.removeDevice('dev2')
		await flush()
		ctx.client.addDevice('dev2', 'Test', DEVICE_PROPS)
		ctx.client.addDevice('dev3', 'Test', DEVICE_PROPS)
		await flush()
		vi.advanceTimersByTime(SHRINK_DELAY * 2)
		await flush()

		expect(ctx.sent.filter((m) => m.command === 'BITMAP-CACHE').map((m) => m.params.BYTES)).toEqual([
			`${BYTES_PER_FRAME * 5 * 2}`,
			`${BYTES_PER_FRAME * 5 * 3}`,
		])
	})

	it('sends a budget of 0 when disabled', async () => {
		ctx.client.setBitmapCacheBitmapsPerButton(16)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await flush()
		ctx.client.setBitmapCacheBitmapsPerButton(0)
		await flush()

		expect(ctx.sent.filter((m) => m.command === 'BITMAP-CACHE').map((m) => m.params.BYTES)).toEqual([
			`${BYTES_PER_FRAME * 16}`,
			'0',
		])
	})

	it('does not enable caching when Companion does not offer it', async () => {
		ctx = await createConnectedClient('BITMAP_CACHE=0')
		ctx.client.setBitmapCacheBitmapsPerButton(16)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await flush()

		expect(ctx.sent.filter((m) => m.command === 'BITMAP-CACHE')).toEqual([])
	})

	it('stores, reuses and evicts bitmaps', () => {
		ctx.receive('BITMAP-CACHE OK BYTES=1000')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=AAAA BITMAP_ID=one')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=one')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=BBBB')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=one')
		ctx.receive('BITMAP-EVICT BITMAP_IDS=one,two')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=one')

		expect(ctx.draws.map((d) => d.image)).toEqual(['AAAA', 'AAAA', 'BBBB', 'AAAA', undefined])
	})

	it('does not store bitmaps before Companion has confirmed a budget', () => {
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=AAAA BITMAP_ID=one')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=one')

		expect(ctx.draws.map((d) => d.image)).toEqual(['AAAA', undefined])
		expect(ctx.sent.filter((m) => m.command === 'BITMAP-COST')).toEqual([])
	})

	it('keeps using the cache until Companion confirms it is turned off', async () => {
		ctx.client.setBitmapCacheBitmapsPerButton(5)
		ctx.client.addDevice('dev1', 'Test', DEVICE_PROPS)
		await flush()
		ctx.receive(`BITMAP-CACHE OK BYTES=${BYTES_PER_FRAME * 5}`)

		ctx.client.setBitmapCacheBitmapsPerButton(0)
		await flush()
		// Sent by Companion before it received the budget of 0
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=AAAA BITMAP_ID=one')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=one')
		ctx.receive('BITMAP-EVICT ALL=1')
		ctx.receive('BITMAP-CACHE OK BYTES=0')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=BBBB BITMAP_ID=two')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=two')

		expect(ctx.draws.map((d) => d.image)).toEqual(['AAAA', 'AAAA', 'BBBB', undefined])
	})

	it('stops storing bitmaps when Companion goes well over the budget', () => {
		ctx.receive('BITMAP-CACHE OK BYTES=10')
		const twelve = 'A'.repeat(12)
		ctx.receive(`KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=${twelve} BITMAP_ID=one`)
		// Replacing a bitmap doesn't count it twice
		ctx.receive(`KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=${twelve} BITMAP_ID=one`)
		ctx.receive(`KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=${'B'.repeat(12)} BITMAP_ID=two`)
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=one')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=two')

		// Evicting makes room again
		ctx.receive('BITMAP-EVICT BITMAP_IDS=one')
		ctx.receive(`KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=${'C'.repeat(12)} BITMAP_ID=three`)
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=three')

		expect(ctx.draws.map((d) => d.image?.[0])).toEqual(['A', 'A', 'B', 'A', undefined, 'C', 'C'])
	})

	it('evicts everything', () => {
		ctx.receive('BITMAP-CACHE OK BYTES=1000')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=AAAA BITMAP_ID=one')
		ctx.receive('BITMAP-EVICT ALL=1')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=one')

		expect(ctx.draws.map((d) => d.image)).toEqual(['AAAA', undefined])
	})

	it('reports the cost of compressed bitmaps only', () => {
		ctx.receive('BITMAP-CACHE OK BYTES=1000')
		const dataUrl = 'data:image/png;base64,AAAA'
		ctx.receive(`KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=${dataUrl} BITMAP_ID=png`)
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=AAAA BITMAP_ID=rgb')

		expect(ctx.sent.filter((m) => m.command === 'BITMAP-COST')).toEqual([
			{ command: 'BITMAP-COST', params: { BITMAP_ID: 'png', BYTES: `${dataUrl.length}` } },
		])
	})

	it('forgets the cache when the connection restarts', () => {
		ctx.receive('BITMAP-CACHE OK BYTES=1000')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/0 BITMAP=AAAA BITMAP_ID=one')
		ctx.receive('BEGIN CompanionVersion=5.2.0 ApiVersion=1.16.0')
		ctx.receive('KEY-STATE DEVICEID=dev1 CONTROLID=0/1 BITMAP_ID=one')

		expect(ctx.draws.map((d) => d.image)).toEqual(['AAAA', undefined])
	})
})
