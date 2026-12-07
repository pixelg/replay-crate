/** Items a playlist add left out because Spotify no longer has them (the API's `UnavailableItems`). */
export type UnavailableItems = { trackIds: string[]; episodeIds: string[] }

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** What to tell the user about the items left out, or null when none were. */
export function describeUnavailable({ trackIds, episodeIds }: UnavailableItems): string | null {
  const parts = [trackIds.length && count(trackIds.length, 'track'), episodeIds.length && count(episodeIds.length, 'episode')].filter(Boolean)
  if (!parts.length) return null
  const many = trackIds.length + episodeIds.length > 1
  return `${parts.join(' and ')} ${many ? 'are' : 'is'} no longer on Spotify, so ${many ? 'they were' : 'it was'} left out.`
}
