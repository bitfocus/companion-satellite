import { useSyncExternalStore } from 'react'

/**
 * The token from logging in to the http api, and whether the api has asked for a login.
 *
 * The token is kept in localStorage, so a login lasts across reloads and is shared between tabs. Satellite only serves
 * its own ui from this origin, so nothing else can read it
 */

const STORAGE_KEY = 'companion-satellite-api-token'

function readStoredToken(): string | null {
	try {
		return localStorage.getItem(STORAGE_KEY)
	} catch {
		return null
	}
}

let token: string | null = readStoredToken()
let loginNeeded = false
const listeners = new Set<() => void>()

function notify(): void {
	for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

export function getAuthToken(): string | null {
	return token
}

/**
 * Use a token from a login, or forget it with null
 */
export function setAuthToken(newToken: string | null): void {
	token = newToken
	loginNeeded = false
	try {
		if (newToken) localStorage.setItem(STORAGE_KEY, newToken)
		else localStorage.removeItem(STORAGE_KEY)
	} catch {
		// The token only lasts until the page is closed
	}
	notify()
}

/**
 * The api refused a request for having no valid token, so the token (if any) is useless and a login is needed
 */
export function reportLoginNeeded(): void {
	if (loginNeeded && token === null) return
	setAuthToken(null)
	loginNeeded = true
	notify()
}

/** Whether the api has refused a request for needing a login, since the last login */
export function useLoginNeeded(): boolean {
	return useSyncExternalStore(subscribe, () => loginNeeded)
}

/** The current token, so that the ui updates when logging in or out */
export function useAuthToken(): string | null {
	return useSyncExternalStore(subscribe, () => token)
}

// Follow logins and logouts in other tabs
try {
	window.addEventListener('storage', (event) => {
		if (event.key !== STORAGE_KEY) return
		token = event.newValue
		if (token) loginNeeded = false
		notify()
	})
} catch {
	// Not in a browser
}
