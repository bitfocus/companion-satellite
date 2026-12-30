import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'
import tailwindcss from '@tailwindcss/vite'

// https://vitejs.dev/config/
export default defineConfig({
	base: '', // Fix electron file paths

	define: {
		__APP_VERSION__: JSON.stringify(process.env.BUILD_VERSION || process.env.npm_package_version),
	},

	plugins: [react(), tailwindcss()],
	server: {
		proxy: {
			// Keep the Host header, so the api sees requests as coming from this page rather than another website
			'/api': { target: 'http://127.0.0.1:9999', changeOrigin: false },
		},
	},
	build: {
		rollupOptions: {
			input: {
				main: resolve(import.meta.dirname, 'index.html'),
				electron: resolve(import.meta.dirname, 'electron.html'),
				// preload: resolve(import.meta.dirname, 'preload.ts'),
			},
		},
	},
	resolve: {
		alias: {
			'@': resolve(import.meta.dirname, './src'),
		},
	},
})
