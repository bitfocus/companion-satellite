import { useSyncExternalStore } from 'react'

/**
 * Satellite refuses api requests made through a hostname which doesn't belong to it, to protect against DNS rebinding.
 * When that happens nothing in the ui can work, so the explanation from the server is kept here to be shown in its place
 */

let hostNotAllowedMessage: string | null = null
const listeners = new Set<() => void>()

export function reportHostNotAllowed(message: string): void {
	if (hostNotAllowedMessage === message) return
	hostNotAllowedMessage = message
	for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

/**
 * The explanation from the server, if it refused a request because of the hostname the ui was opened with
 */
export function useHostNotAllowed(): string | null {
	return useSyncExternalStore(subscribe, () => hostNotAllowedMessage)
}
