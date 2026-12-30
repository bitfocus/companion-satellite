import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Conf from 'conf'
import {
	getServerAddressKey,
	listenToSecurityConfigChanges,
	satelliteConfigSchema,
	type SatelliteConfig,
} from '../config.js'
import type { CompanionSatelliteClient, CompanionSatelliteClientEvents } from '../client/client.js'
import type { SomeConnectionDetails } from '../client/socketImplementations.js'

const FINGERPRINT = Array.from({ length: 32 }, () => 'AB').join(':')
const OTHER_FINGERPRINT = Array.from({ length: 32 }, () => 'CD').join(':')
const TCP: SomeConnectionDetails = { mode: 'tcp', host: 'companion.local', port: 16622 }

describe('getServerAddressKey', () => {
	it.each<[SomeConnectionDetails, string]>([
		[{ mode: 'tcp', host: ' Companion.Local ', port: 16622 }, 'tcp://companion.local:16622'],
		[{ mode: 'tcp', host: '::1', port: 16622 }, 'tcp://[::1]:16622'],
		[{ mode: 'tcp', host: '[::1]', port: 16622 }, 'tcp://[::1]:16622'],
		[{ mode: 'ws', url: 'ws://Proxy.local:80/' }, 'ws://proxy.local'],
		[{ mode: 'ws', url: 'wss://proxy.local/companion-a/' }, 'wss://proxy.local/companion-a'],
		[{ mode: 'ws', url: 'ws://127.0.0.1:16623' }, 'ws://127.0.0.1:16623'],
	])('keys %j as %s', (details, expected) => {
		expect(getServerAddressKey(details)).toBe(expected)
	})
})

class FakeClient extends EventEmitter<CompanionSatelliteClientEvents> {
	connectionDetails = TCP
	serverFingerprint: string | null = null
	encryptionState = 'disconnected'
	approved: boolean | null = null
	setSecurityOptions = vi.fn()
}

describe('listenToSecurityConfigChanges', () => {
	let dir: string
	let config: Conf<SatelliteConfig>
	let client: FakeClient

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satellite-trust-test-'))
		config = new Conf<SatelliteConfig>({ schema: satelliteConfigSchema, projectName: 'satellite-test', cwd: dir })
		client = new FakeClient()
		listenToSecurityConfigChanges(config, client as unknown as CompanionSatelliteClient)
	})
	afterEach(() => {
		;(config as any)._closeWatcher?.()
		fs.rmSync(dir, { recursive: true, force: true })
	})

	const session = (fingerprint: string, approved: boolean) =>
		client.emit('encryptedSession', { fingerprint, approved, connectionDetails: TCP })

	it('pins on the first approved session when pinning on first use', () => {
		config.set('pinServerKeyOnFirstUse', true)
		session(FINGERPRINT, false)
		expect(config.get('trustedServers')).toEqual({})

		session(FINGERPRINT, true)
		expect(config.get('trustedServers')).toEqual({
			'tcp://companion.local:16622': {
				fingerprint: FINGERPRINT,
				source: 'first-use',
				addedAt: expect.any(Number),
				lastConnectedAt: expect.any(Number),
			},
		})
	})

	it('does not pin when pinning on first use is off', () => {
		session(FINGERPRINT, true)
		expect(config.get('trustedServers')).toEqual({})
	})

	it('records when a pinned server was last connected to, without changing its pin', () => {
		config.set('pinServerKeyOnFirstUse', true)
		config.set('trustedServers', {
			'tcp://companion.local:16622': {
				fingerprint: FINGERPRINT,
				source: 'manual',
				addedAt: 1,
				lastConnectedAt: null,
			},
		})

		session(OTHER_FINGERPRINT, true)
		expect(config.get('trustedServers')['tcp://companion.local:16622'].lastConnectedAt).toBeNull()

		session(FINGERPRINT, true)
		expect(config.get('trustedServers')['tcp://companion.local:16622']).toEqual({
			fingerprint: FINGERPRINT,
			source: 'manual',
			addedAt: 1,
			lastConnectedAt: expect.any(Number),
		})
	})

	it('pins the current session when pinning on first use is turned on', () => {
		client.serverFingerprint = FINGERPRINT
		client.encryptionState = 'encrypted'
		client.approved = true

		config.set('pinServerKeyOnFirstUse', true)
		expect(config.get('trustedServers')['tcp://companion.local:16622']?.fingerprint).toBe(FINGERPRINT)
	})
})
