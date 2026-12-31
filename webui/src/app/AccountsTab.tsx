import { cn } from '@/lib/utils'
import { JSX, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ShieldAlert } from 'lucide-react'
import { useSatelliteApi } from '@/Api/Context'
import { restLogin } from '@/Api/rest'
import type { ApiAuthAccount, ApiAuthAccountUpdate } from '@/Api/types'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ErrorState, LoadingState } from '@/components/LoadState'
import { SectionHeading } from '@/components/SectionHeading'
import { useAuthStatus } from './authHooks'
import { AUTH_ACCOUNTS_QUERY_KEY, AUTH_STATUS_QUERY_KEY } from './constants'

type Role = ApiAuthAccount['role']

const ROLE_ITEMS: { value: Role; label: string }[] = [
	{ value: 'admin', label: 'Admin' },
	{ value: 'readonly', label: 'Read-only' },
]

const PASSWORD_MIN_LENGTH = 8

/** Shown once the confirmation has been typed, but doesn't match */
function PasswordMismatch({ password, confirm }: { password: string; confirm: string }): JSX.Element | null {
	if (!confirm || confirm === password) return null
	return <p className="text-xs text-destructive">The passwords don't match</p>
}

function RoleSelect({
	id,
	value,
	onChange,
	disabled,
	className,
}: {
	id?: string
	value: Role
	onChange: (role: Role) => void
	disabled?: boolean
	className?: string
}): JSX.Element {
	return (
		<Select value={value} items={ROLE_ITEMS} onValueChange={(role) => onChange(role as Role)} disabled={disabled}>
			<SelectTrigger id={id} className={cn('w-36', className)}>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{ROLE_ITEMS.map((item) => (
					<SelectItem key={item.value} value={item.value}>
						{item.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	)
}

/** The accounts which can use the http api */
export function AccountsTab(): JSX.Element {
	const api = useSatelliteApi()
	const status = useAuthStatus()
	const accounts = useQuery({ queryKey: [AUTH_ACCOUNTS_QUERY_KEY], queryFn: api.authAccounts, refetchInterval: 10000 })

	return (
		<div className="space-y-10">
			<div>
				<SectionHeading
					title="Accounts"
					description={
						<>
							Who can log in to the web interface and HTTP API. Admins can change anything, read-only accounts can only
							look.{api.includeLogin ? null : ' This window never needs a login.'}
						</>
					}
				/>

				{/* The web ui shows this in its header already */}
				{!api.includeLogin && status.data && !status.data.authEnabled ? (
					<Alert className="mb-4">
						<ShieldAlert />
						<AlertTitle>No login is needed</AlertTitle>
						<AlertDescription>
							Anyone who can reach this Satellite's web interface or HTTP API can change its settings.
						</AlertDescription>
					</Alert>
				) : null}

				{accounts.isLoading ? <LoadingState /> : null}
				{accounts.error ? <ErrorState title="Couldn't load the accounts" error={accounts.error} /> : null}

				{accounts.data?.length ? (
					<ul className="divide-y rounded-lg border">
						{accounts.data.map((account) => (
							<AccountRow
								key={account.username}
								account={account}
								isLastAdmin={account.role === 'admin' && accounts.data?.filter((a) => a.role === 'admin').length === 1}
								isOnlyAccount={accounts.data?.length === 1}
							/>
						))}
					</ul>
				) : null}
			</div>

			<AddAccount isFirst={accounts.data?.length === 0} />
		</div>
	)
}

function useInvalidateAccounts(): () => Promise<void> {
	const queryClient = useQueryClient()
	return async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: [AUTH_ACCOUNTS_QUERY_KEY] }),
			queryClient.invalidateQueries({ queryKey: [AUTH_STATUS_QUERY_KEY] }),
		])
	}
}

/**
 * @param isLastAdmin Whether this is the only admin, which must stay an admin while there are other accounts
 * @param isOnlyAccount Whether this is the only account, which can be deleted to turn the login off
 */
function AccountRow({
	account,
	isLastAdmin,
	isOnlyAccount,
}: {
	account: ApiAuthAccount
	isLastAdmin: boolean
	isOnlyAccount: boolean
}): JSX.Element {
	const api = useSatelliteApi()
	const status = useAuthStatus()
	const invalidate = useInvalidateAccounts()
	const [newPassword, setNewPassword] = useState<string | null>(null)
	const [confirmPassword, setConfirmPassword] = useState('')

	const isSelf = status.data?.account?.username === account.username

	const update = useMutation({
		mutationFn: async (changes: ApiAuthAccountUpdate) => {
			await api.updateAuthAccount(account.username, changes)
			// Changing your own password ends your session, so log in again with the new one
			if (isSelf && api.includeLogin && changes.password && !changes.role) {
				await restLogin(account.username, changes.password)
			}
		},
		onSuccess: () => {
			setNewPassword(null)
			setConfirmPassword('')
		},
		onSettled: invalidate,
	})
	const remove = useMutation({
		mutationFn: async () => api.deleteAuthAccount(account.username),
		onSettled: invalidate,
	})

	const fromFile = account.source === 'file'
	const busy = update.isPending || remove.isPending

	return (
		<li className="space-y-2 px-3 py-2.5">
			<div className="flex flex-col gap-3 sm:flex-row sm:items-center">
				<div className="min-w-0 sm:flex-1">
					<p className="font-medium break-all">
						{account.username}
						{isSelf ? <span className="text-muted-foreground font-normal"> (you)</span> : null}
					</p>
					{fromFile ? (
						<p className="text-xs text-muted-foreground">From the auth file, so it can only be changed there</p>
					) : isLastAdmin ? (
						<p className="text-xs text-muted-foreground">
							{isOnlyAccount
								? 'The only account, so it must be an admin. Deleting it turns the login off'
								: 'The only admin, so it must stay one'}
						</p>
					) : null}
				</div>
				{/* On a phone the controls go below the name, with the role filling the width above the buttons */}
				<div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
					<RoleSelect
						className="col-span-2 w-full sm:w-36"
						value={account.role}
						disabled={fromFile || isLastAdmin || busy}
						onChange={(role) => {
							if (role !== account.role) update.mutate({ role })
						}}
					/>
					{!fromFile ? (
						<>
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={busy}
								onClick={() => {
									setNewPassword(newPassword === null ? '' : null)
									setConfirmPassword('')
								}}
							>
								Change password
							</Button>
							<Button
								type="button"
								variant="destructive"
								size="sm"
								disabled={busy || (isLastAdmin && !isOnlyAccount)}
								onClick={() => {
									if (window.confirm(`Delete the account "${account.username}"?`)) remove.mutate()
								}}
							>
								Delete
							</Button>
						</>
					) : null}
				</div>
			</div>

			{newPassword !== null ? (
				<form
					className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start"
					onSubmit={(e) => {
						e.preventDefault()
						update.mutate({ password: newPassword })
					}}
				>
					<Input
						type="password"
						autoComplete="new-password"
						aria-label={`New password for ${account.username}`}
						placeholder="New password"
						className="sm:w-64"
						autoFocus
						value={newPassword}
						onChange={(e) => setNewPassword(e.target.value)}
					/>
					<div className="space-y-1 sm:w-64">
						<Input
							type="password"
							autoComplete="new-password"
							aria-label={`Confirm the new password for ${account.username}`}
							placeholder="Confirm new password"
							value={confirmPassword}
							onChange={(e) => setConfirmPassword(e.target.value)}
						/>
						<PasswordMismatch password={newPassword} confirm={confirmPassword} />
					</div>
					<Button
						type="submit"
						size="sm"
						className="self-start"
						disabled={busy || newPassword.length < PASSWORD_MIN_LENGTH || confirmPassword !== newPassword}
					>
						Save password
					</Button>
				</form>
			) : null}

			{update.error ? <ErrorState title="Couldn't change the account" error={update.error} /> : null}
			{remove.error ? <ErrorState title="Couldn't delete the account" error={remove.error} /> : null}
		</li>
	)
}

/**
 * @param isFirst Whether there are no accounts yet, so this one turns on the login
 */
function AddAccount({ isFirst }: { isFirst: boolean }): JSX.Element {
	const api = useSatelliteApi()
	const invalidate = useInvalidateAccounts()
	const [username, setUsername] = useState('')
	const [password, setPassword] = useState('')
	const [confirmPassword, setConfirmPassword] = useState('')
	const [role, setRole] = useState<Role>('admin')

	const create = useMutation({
		mutationFn: async () => {
			await api.createAuthAccount({ username, password, role: isFirst ? 'admin' : role })
			// The first account turns on the login, so log in with it rather than being shown the login form
			if (isFirst && api.includeLogin) await restLogin(username, password)
		},
		onSuccess: () => {
			setUsername('')
			setPassword('')
			setConfirmPassword('')
			setRole('admin')
		},
		onSettled: invalidate,
	})

	return (
		<form
			onSubmit={(e) => {
				e.preventDefault()
				create.mutate()
			}}
		>
			<SectionHeading title="Add Account" />
			{create.error ? <ErrorState title="Couldn't add the account" error={create.error} /> : null}
			<div className="grid gap-3 grid-cols-1 sm:grid-cols-4">
				<Label htmlFor="new-account-username" className="-mb-1.5 sm:mb-0">
					Username
				</Label>
				<Input
					id="new-account-username"
					className="sm:col-span-3"
					autoComplete="off"
					value={username}
					onChange={(e) => setUsername(e.target.value)}
				/>
				<Label htmlFor="new-account-password" className="-mb-1.5 sm:mb-0">
					Password
				</Label>
				<div className="sm:col-span-3 space-y-1">
					<Input
						id="new-account-password"
						type="password"
						autoComplete="new-password"
						value={password}
						onChange={(e) => setPassword(e.target.value)}
					/>
					<p className="text-xs text-muted-foreground">At least {PASSWORD_MIN_LENGTH} characters</p>
				</div>
				<Label htmlFor="new-account-confirm-password" className="-mb-1.5 sm:mb-0">
					Confirm Password
				</Label>
				<div className="sm:col-span-3 space-y-1">
					<Input
						id="new-account-confirm-password"
						type="password"
						autoComplete="new-password"
						value={confirmPassword}
						onChange={(e) => setConfirmPassword(e.target.value)}
					/>
					<PasswordMismatch password={password} confirm={confirmPassword} />
				</div>
				<Label htmlFor="new-account-role" className="-mb-1.5 sm:mb-0">
					Role
				</Label>
				<div className="sm:col-span-3 space-y-1">
					<RoleSelect id="new-account-role" value={isFirst ? 'admin' : role} onChange={setRole} disabled={isFirst} />
					{isFirst ? <p className="text-xs text-muted-foreground">The first account must be an admin</p> : null}
				</div>
				<div className="sm:col-span-3 sm:col-start-2">
					<Button
						type="submit"
						disabled={
							!username || password.length < PASSWORD_MIN_LENGTH || confirmPassword !== password || create.isPending
						}
					>
						Add account
					</Button>
				</div>
			</div>
		</form>
	)
}
