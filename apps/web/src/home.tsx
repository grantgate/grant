// SPDX-License-Identifier: Apache-2.0
import { API_BASE_PATH } from '@grantgate/sdk'
import { useQuery } from '@tanstack/react-query'

interface Meta {
    version: string
    edition: string
}

export function Home() {
    const meta = useQuery({
        queryKey: ['meta'],
        queryFn: async (): Promise<Meta> => {
            const response = await fetch(`${API_BASE_PATH}/meta`)

            if (!response.ok) {
                throw new Error(`Server answered ${response.status}`)
            }

            return response.json()
        }
    })

    return (
        <main className="mx-auto max-w-3xl px-6 py-16">
            <h1 className="text-4xl font-bold tracking-tight">Grant</h1>
            <p className="mt-3 text-lg">Design your own release buttons. Approve from chat.</p>
            <p className="mt-8 text-sm" aria-live="polite">
                {meta.isPending && 'Connecting to the server…'}
                {meta.isError && `Server unreachable: ${meta.error.message}`}
                {meta.data && `Server ${meta.data.version} (${meta.data.edition}) · pre-alpha`}
            </p>
        </main>
    )
}
