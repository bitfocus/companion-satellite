import { fileURLToPath } from 'node:url'
import { GlobalFonts } from '@napi-rs/canvas'

const FONT_SANS_NAME = 'Satellite-sans'

let fontsRegistered = false

/**
 * Register the bundled fonts with canvas.
 * The system default font can't be relied on: it differs between machines, and may draw nothing (eg on some Windows machines, or a minimal linux install)
 */
function ensureFontsRegistered(): void {
	if (fontsRegistered) return
	fontsRegistered = true

	if (GlobalFonts.has(FONT_SANS_NAME)) return

	// Note: this is resolved relative to the bundled surface-entrypoint.mjs in production builds, the same as the icon
	const fontPath = fileURLToPath(new URL('../../assets/fonts/Arimo-Regular.ttf', import.meta.url))
	if (!GlobalFonts.registerFromPath(fontPath, FONT_SANS_NAME)) {
		console.error(`Failed to load font: ${fontPath}`)
	}
}

/**
 * A css font for the bundled sans font at the given pixel size
 */
export function sansFont(px: number): string {
	ensureFontsRegistered()

	// Fallback to the system font in case the bundled font failed to load
	return `${Math.floor(px)}px ${FONT_SANS_NAME}, sans-serif`
}
