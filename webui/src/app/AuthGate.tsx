import { JSX, ReactNode, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useSatelliteApi } from '@/Api/Context'
import { useLoginNeeded } from '@/Api/authToken'
import { restLogin, restLogout } from '@/Api/rest'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ErrorState, LoadingState } from '@/components/LoadState'
import { useAuthStatus } from './authHooks'

/**
 * Shows a login form in place of the ui whenever the api needs one. The ui is hidden rather than removed meanwhile,
 * so that nothing typed into it is lost when a session expires
 */
export function AuthGate({ children }: { children: ReactNode }): JSX.Element {
	const api = useSatelliteApi()
	if (!api.includeLogin) return <>{children}</>
	return <RestAuthGate>{children}</RestAuthGate>
}

function RestAuthGate({ children }: { children: ReactNode }): JSX.Element {
	const status = useAuthStatus()
	const loginNeeded = useLoginNeeded()

	// Once there are no accounts, an earlier refusal no longer matters
	const needsLogin =
		status.data?.authEnabled !== false && (loginNeeded || (!!status.data?.authEnabled && !status.data.account))

	return (
		<>
			{needsLogin ? <LoginForm /> : null}
			{!needsLogin && status.isLoading ? <LoadingState /> : null}
			{/* If the status can't be loaded, the ui is shown anyway, so that each section says what failed */}
			<div hidden={needsLogin || status.isLoading}>{children}</div>
		</>
	)
}

function LoginForm(): JSX.Element {
	const queryClient = useQueryClient()
	const [username, setUsername] = useState('')
	const [password, setPassword] = useState('')

	const login = useMutation({
		mutationFn: async () => restLogin(username, password),
		onSuccess: async () => {
			setPassword('')
			// Everything which failed without a login can load now
			await queryClient.invalidateQueries()
		},
	})

	return (
		<form
			className="mx-auto my-auto w-full max-w-sm space-y-4 px-6 py-6"
			onSubmit={(e) => {
				e.preventDefault()
				login.mutate()
			}}
		>
			<div className="space-y-1 text-center">
				<h2 className="text-xl font-semibold">Log in</h2>
				<p className="text-sm text-muted-foreground">This Satellite needs a login to view or change its settings.</p>
			</div>
			{login.error ? <ErrorState title="Couldn't log in" error={login.error} /> : null}
			<div className="space-y-2">
				<Label htmlFor="login-username">Username</Label>
				<Input
					id="login-username"
					autoComplete="username"
					autoFocus
					value={username}
					onChange={(e) => setUsername(e.target.value)}
				/>
			</div>
			<div className="space-y-2">
				<Label htmlFor="login-password">Password</Label>
				<Input
					id="login-password"
					type="password"
					autoComplete="current-password"
					value={password}
					onChange={(e) => setPassword(e.target.value)}
				/>
			</div>
			<Button type="submit" className="w-full" disabled={!username || !password || login.isPending}>
				{login.isPending ? 'Logging in…' : 'Log in'}
			</Button>
		</form>
	)
}

const noticeLinkClass = 'underline underline-offset-3 hover:text-foreground'

/**
 * A line saying who is logged in, or that no login is needed. Shown at the top of the card, like the update notices
 */
export function AuthNotice(): JSX.Element | null {
	const api = useSatelliteApi()
	const status = useAuthStatus()
	const queryClient = useQueryClient()
	const logout = useMutation({
		mutationFn: restLogout,
		onSettled: async () => queryClient.invalidateQueries(),
	})

	if (!api.includeLogin || !status.data) return null

	if (!status.data.authEnabled) {
		return (
			<p className="text-xs text-muted-foreground text-center mb-2">
				No login is needed, so anyone on the network can change these settings ·{' '}
				<a href="#accounts" className={noticeLinkClass}>
					Add an account
				</a>
			</p>
		)
	}

	const account = status.data.account
	if (!account) return null

	return (
		<p className="text-xs text-muted-foreground text-center mb-2">
			Logged in as <span className="font-medium text-foreground">{account.username}</span>
			{account.role === 'readonly' ? ' (read-only, so settings can be viewed but not changed)' : ''} ·{' '}
			<button type="button" className={noticeLinkClass} disabled={logout.isPending} onClick={() => logout.mutate()}>
				Log out
			</button>
		</p>
	)
}
