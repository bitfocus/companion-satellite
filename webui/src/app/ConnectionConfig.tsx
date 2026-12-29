import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { useForm } from '@tanstack/react-form'
import type { ApiConfigData, ApiConfigDataUpdate } from '../Api/types.js'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSatelliteApi } from '@/Api/Context.js'
import { Button } from '@/components/ui/button.js'
import { Switch } from '@/components/ui/switch.js'
import React, { JSX, useState } from 'react'
import {
	CONNECTION_CONFIG_QUERY_KEY,
	CONNECTION_STATUS_QUERY_KEY,
	TRUSTED_SERVERS_QUERY_KEY,
	USAGE_STATISTICS_QUERY_KEY,
} from './constants.js'
import { BarLoader } from 'react-spinners'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.js'
import { cn } from '@/lib/utils.js'

const PROTOCOL_ITEMS = [
	{ value: 'tcp', label: 'TCP (Default)' },
	{ value: 'ws', label: 'WebSocket (Advanced)' },
]

const BITMAP_CACHE_SIZE_ITEMS = [
	{ value: 'off', label: 'Off' },
	{ value: 'low', label: 'Low' },
	{ value: 'medium', label: 'Medium (Default)' },
	{ value: 'high', label: 'High' },
]

export function ConnectionConfig(): JSX.Element {
	const api = useSatelliteApi()
	const config = useQuery({ queryKey: [CONNECTION_CONFIG_QUERY_KEY], queryFn: api.getConfig, refetchInterval: 5000 })

	return (
		<div>
			<h3 className="text-2xl font-bold dark:text-white">Configuration</h3>

			{config.isLoading ? <BarLoader color="#ffffff" className="mt-4" /> : null}
			{config.error ? <p>Error: {config.error.message.toString()}</p> : null}
			{config.data ? <ConnectionConfigContent config={config.data} /> : null}
		</div>
	)
}

function ConnectionConfigContent({ config }: { config: ApiConfigData }): JSX.Element {
	const api = useSatelliteApi()
	const queryClient = useQueryClient()

	const form = useForm({
		defaultValues: config,
		onSubmit: async ({ value }) => {
			// Do something with form data
			console.log('saving', value)

			// A pin belongs to an address, so only send it when it was changed, else changing the address would copy it
			const update: ApiConfigDataUpdate = { ...value }
			if ((value.pinnedServerFingerprint || null) === config.pinnedServerFingerprint) {
				delete update.pinnedServerFingerprint
			} else {
				update.pinnedServerFingerprint = value.pinnedServerFingerprint || null
			}

			const savedData = await api.saveConfig(update)

			console.log('new', savedData)
			form.reset(savedData)
			await queryClient.invalidateQueries({ queryKey: [CONNECTION_STATUS_QUERY_KEY] })
			await queryClient.invalidateQueries({ queryKey: [TRUSTED_SERVERS_QUERY_KEY] })
		},
	})

	return (
		<form
			onSubmit={(e) => {
				e.preventDefault()
				e.stopPropagation()
				form.handleSubmit().catch((e) => console.error(e))
			}}
		>
			<div className="grid gap-3 grid-cols-4 mt-2">
				<legend className="col-span-3 col-start-2 px-1">Companion Connection</legend>

				<form.Field
					name="protocol"
					children={(field) => (
						<FormRow label="Protocol" htmlFor={field.name} hint="TCP is recommended for most use cases.">
							<Select
								value={field.state.value}
								items={PROTOCOL_ITEMS}
								onValueChange={(value) => field.handleChange(value as 'tcp' | 'ws')}
							>
								<SelectTrigger id={field.name} name={field.name} className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{PROTOCOL_ITEMS.map((value) => (
										<SelectItem key={value.value} value={value.value}>
											{value.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</FormRow>
					)}
				/>
				<form.Subscribe
					selector={(state) => state.values.protocol}
					children={(protocol) => (
						<>
							<form.Field
								name="host"
								children={(field) => (
									<FormRow label="Address" htmlFor={field.name} hidden={protocol !== 'tcp'}>
										<Input
											type="text"
											id={field.name}
											name={field.name}
											placeholder="Companion address (eg 127.0.0.1 or companion.local)"
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(e) => field.handleChange(e.target.value)}
										/>
									</FormRow>
								)}
							/>
							<form.Field
								name="port"
								children={(field) => (
									<FormRow
										label="Port"
										htmlFor={field.name}
										hidden={protocol !== 'tcp'}
										hint="Only change this if you know what you are doing. In almost all cases this should be left at the default."
									>
										<Input
											type="number"
											id={field.name}
											name={field.name}
											placeholder="16622"
											min={1}
											max={65535}
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(e) => field.handleChange(Number(e.target.value))}
										/>
									</FormRow>
								)}
							/>
							<form.Field
								name="wsAddress"
								children={(field) => (
									<FormRow
										label="Websocket URL"
										htmlFor={field.name}
										hidden={protocol !== 'ws'}
										hint="This must be a full URL, eg ws://127.0.0.1:16623"
									>
										<Input
											type="text"
											id={field.name}
											name={field.name}
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(e) => field.handleChange(e.target.value)}
										/>
									</FormRow>
								)}
							/>
						</>
					)}
				/>

				<hr className="col-span-3 col-start-2" />

				<legend className="col-span-3 col-start-2 px-1">Security</legend>

				<SatelliteIdentityRow />

				<form.Field
					name="encryptionRequired"
					children={(field) => (
						<FormRow
							label="Require Encryption"
							htmlFor={field.name}
							hint={
								<>
									Never connect to Companion unencrypted. Older versions of Companion, without encryption support
									(before Satellite API 1.18.0), can't be used while this is on.
								</>
							}
						>
							<Switch
								id={field.name}
								name={field.name}
								checked={field.state.value}
								onBlur={field.handleBlur}
								onCheckedChange={(checked) => field.handleChange(checked)}
							/>
						</FormRow>
					)}
				/>
				<form.Field
					name="pinServerKeyOnFirstUse"
					children={(field) => (
						<FormRow
							label="Pin Companion Key"
							htmlFor={field.name}
							hint={
								<>
									Remember the key of each Companion the first time an encrypted connection to it is approved, and
									refuse to connect if it changes. This protects against something on the network pretending to be
									Companion.
								</>
							}
						>
							<Switch
								id={field.name}
								name={field.name}
								checked={field.state.value}
								onBlur={field.handleBlur}
								onCheckedChange={(checked) => field.handleChange(checked)}
							/>
						</FormRow>
					)}
				/>
				<form.Field
					name="pinnedServerFingerprint"
					validators={{
						onChange: ({ value }) =>
							value && !isValidFingerprint(value) ? 'This must be a whole SHA-256 fingerprint' : undefined,
					}}
					children={(field) => (
						<FormRow
							label="Pinned Fingerprint"
							htmlFor={field.name}
							hint={
								<>
									The fingerprint Companion&apos;s key must have, for the address above. Each address has its own,
									listed under Trusted Companions. Find it in Companion&apos;s Settings &gt; Protocols &gt; Satellite.
									While set, the connection is always encrypted.
									<br />
									Clear this if Companion was reinstalled or its key was regenerated.
									{field.state.meta.errors.length > 0 ? (
										<>
											<br />
											<span className="text-red-600 dark:text-red-400">{field.state.meta.errors.join(', ')}</span>
										</>
									) : null}
								</>
							}
						>
							<div className="flex gap-2">
								<Input
									type="text"
									id={field.name}
									name={field.name}
									placeholder="Not pinned"
									className="font-mono text-xs"
									value={field.state.value ?? ''}
									onBlur={field.handleBlur}
									onChange={(e) => field.handleChange(e.target.value || null)}
								/>
								<PinCurrentKeyButton
									current={field.state.value}
									onPin={(fingerprint) => field.handleChange(fingerprint)}
								/>
								<Button
									type="button"
									variant="outline"
									disabled={!field.state.value}
									onClick={() => field.handleChange(null)}
								>
									Clear
								</Button>
							</div>
						</FormRow>
					)}
				/>

				<hr className="col-span-3 col-start-2" />

				<legend className="col-span-3 col-start-2 px-1">MDNS Discovery</legend>

				<form.Field
					name="mdnsEnabled"
					children={(field) => (
						<FormRow
							label="MDNS Announce"
							htmlFor={field.name}
							hint={
								<>
									Announce this Satellite installation to the network.
									<br />
									This allows for easy setup from inside Companion.
								</>
							}
						>
							<Switch
								id={field.name}
								name={field.name}
								checked={field.state.value}
								onBlur={field.handleBlur}
								onCheckedChange={(checked) => field.handleChange(checked)}
							/>
						</FormRow>
					)}
				/>
				<form.Field
					name="installationName"
					children={(field) => (
						<FormRow
							label="Installation Name"
							htmlFor={field.name}
							hint="Name to use for this installation in MDNS announcements."
						>
							<Input
								type="text"
								id={field.name}
								name={field.name}
								value={field.state.value}
								onBlur={field.handleBlur}
								onChange={(e) => field.handleChange(e.target.value)}
							/>
						</FormRow>
					)}
				/>

				<hr className="col-span-3 col-start-2" />

				<legend className="col-span-3 col-start-2 px-1">Usage Statistics</legend>

				<form.Field
					name="detailedUsageEnabled"
					children={(field) => (
						<FormRow
							label="Detailed Statistics"
							htmlFor={field.name}
							hint={
								<>
									Anonymous usage statistics help us improve Satellite. No personal data is collected.
									<br />
									Basic version information is always sent when checking for updates. Read the full privacy policy on
									the{' '}
									<a
										href="https://bitfocus.io/legal/privacy/"
										target="_blank"
										rel="noreferrer"
										className="underline underline-offset-3"
									>
										Bitfocus website
									</a>
									.
								</>
							}
						>
							<Switch
								id={field.name}
								name={field.name}
								checked={field.state.value}
								onBlur={field.handleBlur}
								onCheckedChange={(checked) => field.handleChange(checked)}
							/>
						</FormRow>
					)}
				/>
				<div className="col-span-3 col-start-2 -mt-2">
					<UsageStatisticsPreview />
				</div>

				<hr className="col-span-3 col-start-2" />

				<legend className="col-span-3 col-start-2 px-1">Bitmap Cache</legend>

				<form.Field
					name="bitmapCacheSize"
					children={(field) => (
						<FormRow
							label="Cache Size"
							htmlFor={field.name}
							hint={
								<>
									Cache button images, so that Companion only has to send each one once. This reduces network usage,
									especially for animated buttons. Requires Companion 5.2 or later.
									<br />A larger cache can hold longer animations, but uses more memory. It grows with the number of
									buttons on the connected surfaces.
								</>
							}
						>
							<Select
								value={field.state.value}
								items={BITMAP_CACHE_SIZE_ITEMS}
								onValueChange={(value) => field.handleChange(value as ApiConfigData['bitmapCacheSize'])}
							>
								<SelectTrigger id={field.name} name={field.name} className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{BITMAP_CACHE_SIZE_ITEMS.map((value) => (
										<SelectItem key={value.value} value={value.value}>
											{value.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</FormRow>
					)}
				/>

				{api.includeApiEnable && (
					<>
						<hr className="col-span-3 col-start-2" />

						<legend className="col-span-3 col-start-2 px-1">HTTP Interface & API</legend>

						<form.Field
							name="httpEnabled"
							children={(field) => (
								<FormRow label="HTTP Enabled" htmlFor={field.name}>
									<Switch
										id={field.name}
										name={field.name}
										checked={field.state.value}
										onBlur={field.handleBlur}
										onCheckedChange={(checked) => field.handleChange(checked)}
									/>
								</FormRow>
							)}
						/>
						<form.Field
							name="httpPort"
							children={(field) => (
								<FormRow label="HTTP Port" htmlFor={field.name}>
									<Input
										type="number"
										id={field.name}
										name={field.name}
										placeholder="9999"
										min={1}
										max={65535}
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(e) => field.handleChange(Number(e.target.value))}
									/>
								</FormRow>
							)}
						/>
					</>
				)}

				<form.Subscribe
					selector={(state) => [state.canSubmit, state.isSubmitting, state.isDirty]}
					children={([canSubmit, isSubmitting, isDirty]) => (
						<div className="col-span-3 col-start-2 flex justify-start">
							<Button type="submit" disabled={!canSubmit || !isDirty}>
								{isSubmitting ? '...' : 'Submit'}
							</Button>
						</div>
					)}
				/>
			</div>
		</form>
	)
}

function isValidFingerprint(value: string): boolean {
	return /^[0-9a-f]{64}$/i.test(value.replace(/[\s:]/g, ''))
}

function useConnectionStatus() {
	const api = useSatelliteApi()
	return useQuery({ queryKey: [CONNECTION_STATUS_QUERY_KEY], queryFn: api.getStatus, refetchInterval: 2000 })
}

/** The fingerprint of this Satellite's own key, for comparing with what Companion shows */
function SatelliteIdentityRow(): JSX.Element | null {
	const status = useConnectionStatus()
	const fingerprint = status.data?.encryption.clientFingerprint
	if (!fingerprint) return null

	return (
		<FormRow
			label="Satellite Fingerprint"
			htmlFor="clientFingerprint"
			hint="This identifies this Satellite to Companion. Compare it with the one Companion shows before approving it."
		>
			<Input id="clientFingerprint" readOnly className="font-mono text-xs" value={fingerprint} />
		</FormRow>
	)
}

/** Fill in the key of the Companion connected to now */
function PinCurrentKeyButton({
	current,
	onPin,
}: {
	current: string | null
	onPin: (fingerprint: string) => void
}): JSX.Element | null {
	const status = useConnectionStatus()
	const fingerprint = status.data?.encryption.state === 'encrypted' ? status.data.encryption.serverFingerprint : null
	if (!fingerprint || current) return null

	return (
		<Button
			type="button"
			variant="outline"
			title={`Pin the key of the Companion connected to now: ${fingerprint}`}
			onClick={() => onPin(fingerprint)}
		>
			Pin current
		</Button>
	)
}

function UsageStatisticsPreview(): JSX.Element {
	const api = useSatelliteApi()
	const [open, setOpen] = useState(false)

	const payload = useQuery({
		queryKey: [USAGE_STATISTICS_QUERY_KEY],
		queryFn: api.getUsageStatistics,
		enabled: open,
	})

	return (
		<details className="text-sm px-1" onToggle={(e) => setOpen(e.currentTarget.open)}>
			<summary className="cursor-pointer text-gray-500">View the data being collected</summary>
			{payload.error ? <p>Error: {payload.error.message.toString()}</p> : null}
			{payload.data ? (
				<pre className="mt-2 max-h-80 overflow-auto rounded-md bg-muted p-2 text-xs">
					{JSON.stringify(payload.data, null, 2)}
				</pre>
			) : null}
		</details>
	)
}

function FormRow({
	label,
	htmlFor,
	hint,
	hidden,
	children,
}: {
	label: string
	htmlFor: string
	hint?: string | React.ReactNode
	hidden?: boolean
	children: JSX.Element
}): JSX.Element {
	return (
		<>
			<Label className={cn('justify-self-end content-center', hidden && 'hidden')} htmlFor={htmlFor}>
				{label}
			</Label>
			<div className={cn('col-span-3', hidden && 'hidden')}>{children}</div>
			{hint && (
				<div className={cn('col-span-3 col-start-2 -mt-3', hidden && 'hidden')}>
					<p className="text-sm text-gray-500 p-1">{hint}</p>
				</div>
			)}
		</>
	)
}
