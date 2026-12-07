import { Minus, Plus, ListFilter, X } from 'lucide-react'
import { cn } from 'cn'
import type { ReactNode } from 'react'
import { MAX_STEPS, type Step, type StepOp } from '../lib/playlist-steps.ts'
import { Button } from './ui/button.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select.tsx'

const ops = [
  { value: 'add', label: 'Add', sign: '+', icon: Plus },
  { value: 'subtract', label: 'Subtract', sign: '−', icon: Minus },
  { value: 'only', label: 'Only if also', sign: '&', icon: ListFilter },
] as const satisfies ReadonlyArray<{ value: StepOp; label: string; sign: string; icon: unknown }>

const opHints = (noun: string): Record<StepOp, string> => ({
  add: `Adds its ${noun} after the ones above, skipping any already in.`,
  subtract: `Leaves out every one of the ${noun} it picks.`,
  only: `Keeps only ${noun} this also picks.`,
})

/**
 * The steps after a playlist's first type, each a card with its sign (+, −, &), its type and its options
 * (`children`), then a button for each way to add one. Step numbers count the first type as step 1.
 */
export function StepList<K extends string, O>({
  steps,
  kinds,
  noun,
  onAdd,
  onChange,
  onRemove,
  children,
}: {
  steps: Array<Step<K, O>>
  kinds: ReadonlyArray<{ value: K; label: string }>
  /** What the playlist holds: "tracks" or "episodes". */
  noun: string
  onAdd: (op: StepOp) => void
  onChange: (key: number, patch: Partial<{ kind: K } & O>) => void
  onRemove: (key: number) => void
  /** A step's options; `label` ("Step 2") names its controls. */
  children: (step: Step<K, O>, label: string) => ReactNode
}) {
  const hints = opHints(noun)
  const full = steps.length >= MAX_STEPS
  return (
    <section aria-label="Combine" className="flex flex-col gap-2">
      {steps.length > 0 && (
        <ol className="flex flex-col gap-1.5">
          {steps.map((step, index) => {
            const label = `Step ${index + 2}`
            const op = ops.find((each) => each.value === step.op)!
            return (
              <li key={step.key} aria-label={`${label}: ${op.label}`} className="flex flex-col gap-3 rounded-lg border border-border p-3">
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className={cn(
                      'inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-base font-semibold',
                      step.op === 'subtract' && 'text-destructive',
                    )}
                  >
                    {op.sign}
                  </span>
                  <Select items={kinds} value={step.kind} onValueChange={(kind) => kind && onChange(step.key, { kind } as Partial<{ kind: K } & O>)}>
                    <SelectTrigger className="min-w-0 flex-1" size="sm" aria-label={`${label} type`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="rounded-xl">
                      {kinds.map((kind) => (
                        <SelectItem key={kind.value} value={kind.value} className="rounded-lg">
                          {kind.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button variant="ghost" size="sm" className="px-2" aria-label={`Remove step ${index + 2}`} onClick={() => onRemove(step.key)}>
                    <X aria-hidden className="size-4" />
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">{hints[step.op]}</p>
                {children(step, label)}
              </li>
            )
          })}
        </ol>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {ops.map((op) => (
          <Button key={op.value} variant="secondary" size="sm" disabled={full} onClick={() => onAdd(op.value)}>
            <op.icon aria-hidden className="size-4" /> {op.label}
          </Button>
        ))}
      </div>
      {full && <p className="text-xs text-muted-foreground">That's as many steps as a playlist can have.</p>}
    </section>
  )
}

/**
 * Which step brought an item into the preview, as a small tag: nothing for the first type's items, so a
 * playlist of one type looks as it always has.
 */
export function StepTag({ step, labels }: { step: number; labels: ReadonlyArray<string | undefined> }) {
  const label = step > 0 ? labels[step - 1] : undefined
  if (!label) return null
  return (
    <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground" title={`Added by step ${step + 1}`}>
      + {label}
    </span>
  )
}
