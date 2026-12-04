import { logout, meQueryOptions } from '@replay-crate/api-client'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useCallback } from 'react'
import { api } from './api.ts'
import { clearJustPlayed } from './just-played.ts'

/**
 * Logs out and goes to the login page. The page leaves the account even when the API
 * can't be told (offline, say): staying put without a word would be worse.
 */
export function useLogout() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()

  return useCallback(async () => {
    try {
      await logout(api)
    } catch (error) {
      console.warn('Logout request failed; leaving the account in this tab anyway.', error)
    } finally {
      // Drop every cached query so nothing from this account survives, and record that
      // nobody is signed in, so the login page shows without asking the API again.
      queryClient.clear()
      queryClient.setQueryData(meQueryOptions(api).queryKey, null)
      clearJustPlayed()
      await navigate({ to: '/connect' })
    }
  }, [queryClient, navigate])
}
