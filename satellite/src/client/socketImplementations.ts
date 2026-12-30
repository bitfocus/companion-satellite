import { Socket } from 'net'
import { WebSocket, type RawData } from 'ws'

export interface ICompanionSatelliteClientEvents {
	error: [Error]
	close: []
	data: [Buffer]
	connect: []
}

export interface ICompanionSatelliteClientOptions {
	onError: (error: Error) => void
	onClose: () => void
	/**
	 * Data received. Over TCP this is part of the byte stream. Over WebSocket it is one whole message, and `isBinary`
	 * says whether it was a binary frame
	 */
	onData: (data: Buffer, isBinary: boolean) => void
	onConnect: () => void
}

export interface ICompanionSatelliteClient {
	/** Send data. Over WebSocket, a string is sent as a text frame and bytes as a binary frame */
	write(data: string | Uint8Array): void
	end(): void
	destroy(): void
}

export interface TcpConnectionDetails {
	mode: 'tcp'
	host: string
	port: number
}
export interface WsConnectionDetails {
	mode: 'ws'
	url: string
}
export type SomeConnectionDetails = TcpConnectionDetails | WsConnectionDetails

export class CompanionSatelliteTcpClient implements ICompanionSatelliteClient {
	#socket: Socket

	constructor(options: ICompanionSatelliteClientOptions, details: TcpConnectionDetails) {
		this.#socket = new Socket()

		this.#socket.on('error', (err) => options.onError(err))
		this.#socket.on('close', () => options.onClose())
		this.#socket.on('data', (data) => options.onData(data, true))
		this.#socket.on('connect', () => options.onConnect())

		this.#socket.connect(details.port, details.host)
	}

	write(data: string | Uint8Array): void {
		this.#socket.write(data)
	}
	end(): void {
		this.#socket.end()
	}
	destroy(): void {
		this.#socket.destroy()
	}
}

export class CompanionSatelliteWsClient implements ICompanionSatelliteClient {
	#socket: WebSocket

	constructor(options: ICompanionSatelliteClientOptions, details: WsConnectionDetails) {
		this.#socket = new WebSocket(details.url, {
			timeout: 5000,
		})

		this.#socket.on('error', (err) => options.onError(err))
		this.#socket.on('close', () => options.onClose())
		this.#socket.on('message', (data, isBinary) => options.onData(toBuffer(data), isBinary))
		this.#socket.on('open', () => options.onConnect())
	}

	write(data: string | Uint8Array): void {
		this.#socket.send(data, { binary: typeof data !== 'string' })
	}
	end(): void {
		this.#socket.close()
	}
	destroy(): void {
		// close() would wait up to 30s for the other end to reply, which it won't when the connection has gone
		this.#socket.terminate()
	}
}

function toBuffer(data: RawData): Buffer {
	if (Buffer.isBuffer(data)) return data
	if (Array.isArray(data)) return Buffer.concat(data)
	return Buffer.from(data)
}

export function formatConnectionUrl(details: SomeConnectionDetails): string {
	if (details.mode === 'tcp') {
		return `tcp://${details.host}:${details.port}`
	} else {
		return details.url
	}
}
