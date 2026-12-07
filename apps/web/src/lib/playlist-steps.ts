import { useRef, useState } from 'react'

/** How a step changes the playlist the steps above it made (see the API's `combine`). */
export type StepOp = 'add' | 'subtract' | 'only'

/** The most further steps a playlist may have, as the API allows. */
export const MAX_STEPS = 5

/** A step as the page holds it: its operation, its type, and every option any type may have. */
export type Step<K extends string, O> = { key: number; op: StepOp } & { kind: K } & O

/** The further steps of a new playlist, with what adding, changing and removing one takes. */
export function useSteps<K extends string, O>(start: (op: StepOp) => { kind: K } & O) {
  const [steps, setSteps] = useState<Array<Step<K, O>>>([])
  const next = useRef(1)
  return {
    steps,
    add: (op: StepOp) => {
      const key = next.current++
      setSteps((current) => [...current, { key, op, ...start(op) }])
    },
    update: (key: number, patch: Partial<{ kind: K } & O>) =>
      setSteps((current) => current.map((step) => (step.key === key ? { ...step, ...patch } : step))),
    remove: (key: number) => setSteps((current) => current.filter((step) => step.key !== key)),
  }
}
