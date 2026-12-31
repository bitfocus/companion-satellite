import { Input } from '@/components/ui/input'
import type { ApiConfigData } from '../Api/types.js'
import { useQuery } from '@tanstack/react-query'
import { useSatelliteApi } from '@/Api/Context.js'
import { Switch } from '@/components/ui/switch.js'
import { ErrorState } from '@/components/LoadState'
import { JSX, useState } from 'react'
import { USAGE_STATISTICS_QUERY_KEY } from './constants.js'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.js'
import { ConfigFormElement, ConfigLoader, FormRow, FormSection, SaveRow } from './ConfigForm.js'
import { useConfigForm } from './configHooks.js'

const BITMAP_CACHE_SIZE_ITEMS = [
	{ value: 'off', label: 'Off' },
	{ value: 'low', label: 'Low' },
	{ value: 'medium', label: 'Medium (Default)' },
	{ value: 'high', label: 'High' },
]

const FIELDS = [
	'installationName',
	'mdnsEnabled',
	'detailedUsageEnabled',
	'bitmapCacheSize',
	'httpEnabled',
	'httpPort',
	'httpAllowAnyHost',
] as const

export function SettingsTab(): JSX.Element {
	return <ConfigLoader>{(config) => <SettingsContent config={config} />}</ConfigLoader>
}

function SettingsContent({ config }: { config: ApiConfigData }): JSX.Element {
	const api = useSatelliteApi()
	const form = useConfigForm(
		config,
		api.includeApiEnable ? FIELDS : FIELDS.filter((f) => f !== 'httpEnabled' && f !== 'httpPort'),
	)

	return (
		<ConfigFormElement form={form}>
			<FormSection title="This Satellite" first />

			<form.Field
				name="installationName"
				children={(field) => (
					<FormRow
						label="Installation Name"
						htmlFor={field.name}
						hint="The name of this Satellite, shown in Companion and in MDNS announcements."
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

			<FormSection title="MDNS Discovery" />

			<form.Field
				name="mdnsEnabled"
				children={(field) => (
					<FormRow
						label="MDNS Announce"
						htmlFor={field.name}
						hint={
							<>
								Announce this Satellite installation to the network, by its Installation Name.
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

			<FormSection title="Usage Statistics" />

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
								Basic version information is always sent when checking for updates. Read the full privacy policy on the{' '}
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
			<div className="sm:col-span-3 sm:col-start-2 -mt-2">
				<UsageStatisticsPreview />
			</div>

			<FormSection title="Bitmap Cache" />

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

			<FormSection title="HTTP Interface & API" />

			{api.includeApiEnable && (
				<>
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

			<form.Field
				name="httpAllowAnyHost"
				children={(field) => (
					<FormRow
						label="Allow Any Hostname"
						htmlFor={field.name}
						hint={
							<>
								By default, the HTTP interface only answers when it is accessed through this machine's IP address,
								hostname or .local name, which protects against DNS rebinding.
								<br />
								Turn this on if you access Satellite through a reverse proxy or another DNS name.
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

			<form.Subscribe
				selector={(state) => [state.canSubmit, state.isSubmitting, state.isDirty] as const}
				children={([canSubmit, isSubmitting, isDirty]) => (
					<SaveRow canSubmit={canSubmit} isSubmitting={isSubmitting} isDirty={isDirty} />
				)}
			/>
		</ConfigFormElement>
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
			{payload.error ? <ErrorState title="Couldn't load the statistics" error={payload.error} /> : null}
			{payload.data ? (
				<pre className="mt-2 max-h-80 overflow-auto rounded-md bg-muted p-2 text-xs">
					{JSON.stringify(payload.data, null, 2)}
				</pre>
			) : null}
		</details>
	)
}
