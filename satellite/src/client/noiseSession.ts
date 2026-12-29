import Noise from 'noise-handshake'
// eslint-plugin-n maps `.js` to `.ts` here, which this plain js package doesn't have
// eslint-disable-next-line n/no-missing-import
import CipherState from 'noise-handshake/cipher.js'
// eslint-disable-next-line n/no-missing-import
import { generateKeyPair, type KeyPair } from 'noise-handshake/dh.js'
import { createHash } from 'node:crypto'
import { chunkSatellitePlaintext, normaliseSatelliteKeyFingerprint } from '@companion-app/satellite-protocol/encryption'

/**
 * noise-handshake writes the nonce as 32 bits, so it would wrap (reusing nonces) after 2^32 messages. The session is
 * closed before that, and a new handshake is done when reconnecting
 */
const MAX_MESSAGES_PER_DIRECTION = 2 ** 32 - 1

export type SatelliteKeyPair = KeyPair

/**
 * The key pair for a secret key, or a new one when none is given
 * @param secretKeyHex - the secret key, as 64 hex characters
 */
export function satelliteKeyPairFromSecret(secretKeyHex: string | undefined): SatelliteKeyPair {
	if (secretKeyHex && /^[0-9a-f]{64}$/i.test(secretKeyHex)) {
		return generateKeyPair(Buffer.from(secretKeyHex, 'hex'))
	}
	return generateKeyPair()
}

/**
 * The fingerprint of a public key, as formatSatelliteKeyFingerprint gives it, but synchronously, as the server key is
 * checked in the middle of the handshake
 */
export function formatSatelliteKeyFingerprintSync(publicKey: Uint8Array): string {
	const fingerprint = normaliseSatelliteKeyFingerprint(createHash('sha256').update(publicKey).digest('hex'))
	if (!fingerprint) throw new Error('Failed to format fingerprint')
	return fingerprint
}

export interface SatelliteNoiseHandshakeResult {
	/** Companion's static public key */
	remoteStaticKey: Buffer
}

/**
 * The client end of an encrypted Satellite session: the Noise XX handshake (as initiator), then the line stream
 * encrypted in Noise transport messages. Messages are sent and received whole; framing them is up to the caller.
 *
 * Every failure throws, after which the connection must be closed.
 */
export class SatelliteNoiseClientSession {
	readonly #send: (message: Buffer) => void
	readonly #verifyRemoteKey: (remoteStaticKey: Buffer) => void
	readonly #onComplete: () => void

	#noise: Noise | null
	#sendCipher: CipherState | null = null
	#receiveCipher: CipherState | null = null
	#remoteStaticKey: Buffer | null = null
	/** Transport messages encrypted while the last handshake message is being sent, which must go after it */
	#heldMessages: Buffer[] | null = null

	/**
	 * @param keyPair - this client's static key pair
	 * @param prologue - the prologue, built from the plaintext BEGIN, CAPS and ENCRYPT-START lines
	 * @param send - sends a whole Noise message to the server
	 * @param verifyRemoteKey - checks Companion's key against the trust policy, before this client sends its own.
	 * 	Throw to abort the handshake
	 * @param onComplete - called once the handshake is complete, just before its last message is sent, as the server
	 * 	may start sending encrypted data as soon as it has that
	 */
	constructor(
		keyPair: SatelliteKeyPair,
		prologue: Uint8Array,
		send: (message: Buffer) => void,
		verifyRemoteKey: (remoteStaticKey: Buffer) => void,
		onComplete: () => void,
	) {
		this.#send = send
		this.#verifyRemoteKey = verifyRemoteKey
		this.#onComplete = onComplete

		this.#noise = new Noise('XX', true, keyPair)
		this.#noise.initialise(prologue)
	}

	/** Companion's static public key, once its handshake message has been received */
	get remoteStaticKey(): Buffer | null {
		return this.#remoteStaticKey
	}

	get isComplete(): boolean {
		return this.#sendCipher !== null
	}

	/** Send the first handshake message. Call once, after `ENCRYPT-START OK` */
	start(): void {
		const noise = this.#noise
		if (!noise) throw new Error('Handshake already complete')

		// -> e
		// noise-handshake zeroes its ephemeral key once the handshake completes, and this message is that key, so copy it
		this.#send(Buffer.from(noise.send()))
	}

	/**
	 * Process a message from the server
	 * @returns the decrypted bytes of the line stream, or null for a handshake message
	 */
	receive(message: Uint8Array): Buffer | null {
		const noise = this.#noise
		if (noise) {
			// <- e, ee, s, es
			const payload = noise.recv(Buffer.from(message))
			if (payload.length > 0) throw new Error('Handshake payloads must be empty')
			if (!noise.rs) throw new Error('Handshake did not provide the server key')

			const remoteStaticKey = Buffer.from(noise.rs)
			// Check the server before telling it who we are
			this.#verifyRemoteKey(remoteStaticKey)

			// -> s, se
			const reply = Buffer.from(noise.send())
			if (!noise.complete || !noise.tx || !noise.rx) throw new Error('Handshake is not complete')

			this.#sendCipher = new CipherState(noise.tx)
			this.#receiveCipher = new CipherState(noise.rx)
			this.#remoteStaticKey = remoteStaticKey
			this.#noise = null

			this.#onComplete()

			// Sending may lead to data being received and replied to straight away, which must follow the reply
			this.#heldMessages = []
			try {
				this.#send(reply)
			} finally {
				const held = this.#heldMessages
				this.#heldMessages = null
				for (const heldMessage of held) this.#send(heldMessage)
			}
			return null
		}

		const cipher = this.#receiveCipher
		if (!cipher) throw new Error('Session is closed')
		if ((cipher.nonce ?? 0) >= MAX_MESSAGES_PER_DIRECTION) throw new Error('Session has received too many messages')
		return Buffer.from(cipher.decrypt(Buffer.from(message)))
	}

	/** Encrypt and send part of the line stream, split to fit in Noise messages */
	send(text: string, maxMessageSize: number): void {
		const cipher = this.#sendCipher
		if (!cipher) throw new Error('Handshake is not complete')

		for (const chunk of chunkSatellitePlaintext(Buffer.from(text, 'utf8'), maxMessageSize)) {
			if ((cipher.nonce ?? 0) >= MAX_MESSAGES_PER_DIRECTION) throw new Error('Session has sent too many messages')
			const encrypted = Buffer.from(cipher.encrypt(Buffer.from(chunk)))
			if (this.#heldMessages) {
				this.#heldMessages.push(encrypted)
			} else {
				this.#send(encrypted)
			}
		}
	}
}
