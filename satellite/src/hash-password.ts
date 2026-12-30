/* eslint-disable n/no-process-exit */
/**
 * Hash a password for the passwordHash of an account in an auth file (see `--auth-file`).
 * The password is read from the terminal without showing it, or from stdin when piped in:
 *   $ node satellite/dist/hash-password.js
 *   $ echo -n 'the password' | node satellite/dist/hash-password.js
 */
import { AuthAccountError, hashPassword, validatePassword } from './auth.js'

/** Read a line from the terminal, without echoing what is typed */
async function readHiddenLine(prompt: string): Promise<string> {
	process.stderr.write(prompt)
	const stdin = process.stdin
	stdin.setRawMode(true)
	stdin.setEncoding('utf8')
	stdin.resume()

	return new Promise((resolve, reject) => {
		let line = ''
		const onData = (chunk: string) => {
			for (const char of chunk) {
				if (char === '\r' || char === '\n') {
					finish()
					resolve(line)
					return
				} else if (char === '\u0003') {
					// Ctrl+C
					finish()
					reject(new Error('Cancelled'))
					return
				} else if (char === '\u007f' || char === '\b') {
					line = line.slice(0, -1)
				} else {
					line += char
				}
			}
		}
		const finish = () => {
			stdin.off('data', onData)
			stdin.setRawMode(false)
			stdin.pause()
			process.stderr.write('\n')
		}
		stdin.on('data', onData)
	})
}

async function readPipedPassword(): Promise<string> {
	// Decoded as a whole, as a character can be split between chunks
	const chunks: Buffer[] = []
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
	const input = Buffer.concat(chunks).toString('utf8')
	// A trailing newline (eg from echo) is not part of the password
	return input.replace(/\r?\n$/, '')
}

async function run(): Promise<void> {
	let password: string
	if (process.stdin.isTTY) {
		password = await readHiddenLine('Password: ')
		const repeated = await readHiddenLine('Repeat password: ')
		if (password !== repeated) throw new AuthAccountError("The passwords don't match", 400)
	} else {
		password = await readPipedPassword()
	}

	validatePassword(password)
	console.log(await hashPassword(password))
}

run().catch((e) => {
	console.error(e instanceof Error ? e.message : e)
	process.exit(1)
})
