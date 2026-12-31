import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button.js'
import type { ApiConfigData } from '../Api/types.js'
import { useQuery } from '@tanstack/react-query'
import { useSatelliteApi } from '@/Api/Context.js'
import { LoadingState, ErrorState } from '@/components/LoadState'
import React, { JSX } from 'react'
import { CONNECTION_CONFIG_QUERY_KEY } from './constants.js'
import { cn } from '@/lib/utils.js'
import { SectionHeading } from '@/components/SectionHeading'

/**
 * Load the config, and show the form for it once it has loaded
 * @param quiet Show nothing while loading or failing, for when something else on the page already says so
 */
export function ConfigLoader({
	children,
	quiet,
}: {
	children: (config: ApiConfigData) => JSX.Element
	quiet?: boolean
}): JSX.Element {
	const api = useSatelliteApi()
	const config = useQuery({ queryKey: [CONNECTION_CONFIG_QUERY_KEY], queryFn: api.getConfig, refetchInterval: 5000 })

	return (
		<>
			{config.isLoading && !quiet ? <LoadingState /> : null}
			{config.error && !quiet ? <ErrorState title="Couldn't load the settings" error={config.error} /> : null}
			{config.data ? children(config.data) : null}
		</>
	)
}

export function ConfigFormElement({
	form,
	children,
}: {
	form: { handleSubmit: () => Promise<void> }
	children: React.ReactNode
}): JSX.Element {
	return (
		<form
			onSubmit={(e) => {
				e.preventDefault()
				e.stopPropagation()
				form.handleSubmit().catch((e) => console.error(e))
			}}
		>
			<div className="grid gap-3 grid-cols-1 sm:grid-cols-4 mt-2">{children}</div>
		</form>
	)
}

export function SaveRow({
	canSubmit,
	isSubmitting,
	isDirty,
}: {
	canSubmit: boolean
	isSubmitting: boolean
	isDirty: boolean
}): JSX.Element {
	return (
		<div className="sm:col-span-3 sm:col-start-2 flex justify-start">
			<Button type="submit" disabled={!canSubmit || !isDirty}>
				{isSubmitting ? '...' : 'Save'}
			</Button>
		</div>
	)
}

export function FormSection({ title, first }: { title: string; first?: boolean }): JSX.Element {
	return (
		<>
			<SectionHeading title={title} className={cn('sm:col-span-4 mb-0', !first && 'mt-6')} />
		</>
	)
}

export function FormRow({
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
			<Label
				className={cn('-mb-1.5 sm:mb-0 sm:justify-self-end sm:text-right content-center', hidden && 'hidden')}
				htmlFor={htmlFor}
			>
				{label}
			</Label>
			<div className={cn('sm:col-span-3', hidden && 'hidden')}>{children}</div>
			{hint && (
				<div className={cn('sm:col-span-3 sm:col-start-2 -mt-3', hidden && 'hidden')}>
					<p className="text-sm text-gray-500 p-1">{hint}</p>
				</div>
			)}
		</>
	)
}
