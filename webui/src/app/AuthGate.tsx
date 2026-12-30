import { JSX, ReactNode, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { LogOut, ShieldAlert } from 'lucide-react'
import { useSatelliteApi } from '@/Api/Context'
import { useLoginNeeded } from '@/Api/authToken'
import { restLogin, restLogout } from '@/Api/rest'
import type { ApiAuthStatus } from '@/Api/types'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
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

	const needsLogin = loginNeeded || (!!status.data?.authEnabled && !status.data.account)

	return (
		<>
			{needsLogin ? <LoginForm /> : null}
			{!needsLogin && status.isLoading ? <LoadingState /> : null}
			{/* If the status can't be loaded, the ui is shown anyway, so that each section says what failed */}
			<div hidden={needsLogin || status.isLoading}>
				{status.data ? <AuthNotice status={status.data} /> : null}
				{children}
			</div>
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
			className="mx-auto max-w-sm space-y-4 py-6"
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

/** Who is logged in, or a warning that no login is needed */
function AuthNotice({ status }: { status: ApiAuthStatus }): JSX.Element | null {
	const queryClient = useQueryClient()
	const logout = useMutation({
		mutationFn: restLogout,
		onSettled: async () => queryClient.invalidateQueries(),
	})

	if (!status.authEnabled) {
		return (
			<Alert className="mb-4">
				<ShieldAlert />
				<AlertTitle>No login is needed</AlertTitle>
				<AlertDescription>
					<p>
						Anyone who can reach this Satellite can change its settings.{' '}
						<a href="#accounts" className="underline underline-offset-3">
							Add an account
						</a>{' '}
						to require a login.
					</p>
				</AlertDescription>
			</Alert>
		)
	}

	if (!status.account) return null

	return (
		<div className="mb-4 space-y-3">
			<div className="flex items-center justify-between gap-4 text-sm text-muted-foreground">
				<span>
					Logged in as <span className="font-medium text-foreground">{status.account.username}</span>
					{status.account.role === 'readonly' ? ' (read-only)' : ''}
				</span>
				<Button type="button" variant="ghost" size="sm" disabled={logout.isPending} onClick={() => logout.mutate()}>
					<LogOut />
					Log out
				</Button>
			</div>
			{status.account.role === 'readonly' ? (
				<Alert>
					<ShieldAlert />
					<AlertTitle>Read-only account</AlertTitle>
					<AlertDescription>You can view the settings, but changing them needs an admin account.</AlertDescription>
				</Alert>
			) : null}
		</div>
	)
}
