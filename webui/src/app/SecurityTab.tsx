import { Input } from '@/components/ui/input'
import type { ApiConfigData } from '../Api/types.js'
import { Switch } from '@/components/ui/switch.js'
import { JSX } from 'react'
import { MyErrorBoundary } from '@/Util/ErrorBoundary'
import { ConfigFormElement, ConfigLoader, FormRow, FormSection, SaveRow } from './ConfigForm.js'
import { useConfigForm, useConnectionStatus } from './configHooks.js'
import { TrustedServers } from './TrustedServers'

const FIELDS = ['installationName', 'pinServerKeyOnFirstUse'] as const

export function SecurityTab(): JSX.Element {
	return (
		<div className="space-y-10">
			<MyErrorBoundary>
				<ConfigLoader>{(config) => <SecurityConfigContent config={config} />}</ConfigLoader>
			</MyErrorBoundary>

			<MyErrorBoundary>
				<TrustedServers />
			</MyErrorBoundary>
		</div>
	)
}

function SecurityConfigContent({ config }: { config: ApiConfigData }): JSX.Element {
	const form = useConfigForm(config, FIELDS)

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
			<SatelliteIdentityRow />

			<FormSection title="Pinning" />

			<form.Field
				name="pinServerKeyOnFirstUse"
				children={(field) => (
					<FormRow
						label="Pin Companion Key"
						htmlFor={field.name}
						hint={
							<>
								Remember the key of each Companion the first time an encrypted connection to it is approved, and refuse
								to connect if it changes. This protects against something on the network pretending to be Companion.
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
