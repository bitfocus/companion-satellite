import { Input } from '@/components/ui/input'
import type { ApiConfigData, ApiConfigDataUpdate } from '../Api/types.js'
import { Button } from '@/components/ui/button.js'
import { Switch } from '@/components/ui/switch.js'
import { JSX } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.js'
import { ConfigFormElement, ConfigLoader, FormRow, FormSection, SaveRow } from './ConfigForm.js'
import { useConfigForm, useConnectionStatus } from './configHooks.js'

const PROTOCOL_ITEMS = [
	{ value: 'tcp', label: 'TCP (Default)' },
	{ value: 'ws', label: 'WebSocket (Advanced)' },
]

const FIELDS = ['protocol', 'host', 'port', 'wsAddress', 'encryptionRequired', 'pinnedServerFingerprint'] as const

export function ConnectionConfig(): JSX.Element {
	// The connection status above already shows when Satellite is loading or can't be reached
	return <ConfigLoader quiet>{(config) => <ConnectionConfigContent config={config} />}</ConfigLoader>
}

function ConnectionConfigContent({ config }: { config: ApiConfigData }): JSX.Element {
	const form = useConfigForm(config, FIELDS, (update: ApiConfigDataUpdate, isChanged) => {
		// A pin belongs to an address, so only send it when the user changed it, else changing the address would copy it.
		// A pin made on first use while the form was open is not a change by the user
		if (isChanged('pinnedServerFingerprint')) update.pinnedServerFingerprint ||= null
		else delete update.pinnedServerFingerprint
	})

	return (
		<ConfigFormElement form={form}>
			<FormSection title="Companion Connection" first />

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

			<FormSection title="Encryption" />

			<form.Field
				name="encryptionRequired"
				children={(field) => (
					<FormRow
						label="Require Encryption"
						htmlFor={field.name}
						hint={
							<>
								Never connect to Companion unencrypted. Older versions of Companion, without encryption support (before
								Satellite API 1.18.0), can't be used while this is on.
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
								The fingerprint Companion&apos;s key must have, for this address. Each address has its own, listed under
								Trusted Companions. Find it in Companion&apos;s Settings &gt; Protocols &gt; Satellite. While set, the
								connection is always encrypted.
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
						<div className="flex flex-wrap gap-2">
							<Input
								type="text"
								id={field.name}
								name={field.name}
								placeholder="Not pinned"
								className="font-mono text-xs basis-full sm:basis-0 flex-1"
								value={field.state.value ?? ''}
								onBlur={field.handleBlur}
								onChange={(e) => field.handleChange(e.target.value || null)}
							/>
							<form.Subscribe
								selector={(state) => isSameAddress(state.values, config)}
								children={(sameAddress) =>
									// The connected Companion is at the saved address, so its key is only offered for that address
									sameAddress ? (
										<PinCurrentKeyButton
											current={field.state.value}
											onPin={(fingerprint) => field.handleChange(fingerprint)}
										/>
									) : null
								}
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

			<form.Subscribe
				selector={(state) => [state.canSubmit, state.isSubmitting, state.isDirty] as const}
				children={([canSubmit, isSubmitting, isDirty]) => (
					<SaveRow canSubmit={canSubmit} isSubmitting={isSubmitting} isDirty={isDirty} />
				)}
			/>
		</ConfigFormElement>
	)
}

function isValidFingerprint(value: string): boolean {
	return /^[0-9a-f]{64}$/i.test(value.replace(/[\s:]/g, ''))
}

function isSameAddress(a: ApiConfigData, b: ApiConfigData): boolean {
	if (a.protocol !== b.protocol) return false
	return a.protocol === 'ws' ? a.wsAddress === b.wsAddress : a.host === b.host && a.port === b.port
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
