import type { Me } from '@replay-crate/api-client'
import { cn } from 'cn'

/** Spotify profile picture, or the user's initial when they don't have one. */
export function UserAvatar({ user, className }: { user: Me; className?: string }) {
  const name = user.displayName ?? user.id
  return user.imageUrl ? (
    <img src={user.imageUrl} alt="" className={cn('rounded-full object-cover', className)} />
  ) : (
    // The initial is a picture, not part of any label, so it's generated content: as text it would
    // be visible text that the account menu's name has to contain (axe label-content-name-mismatch).
    <span
      aria-hidden
      data-initial={name.charAt(0).toUpperCase()}
      className={cn(
        'flex items-center justify-center rounded-full bg-primary font-semibold text-primary-foreground before:content-[attr(data-initial)]',
        className,
      )}
    />
  )
}
