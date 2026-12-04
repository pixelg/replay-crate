// Stories' fixtures are dated against the clock when they load, and the app reads it again when it
// renders, so a run crossing midnight would put "today" and "yesterday" out of step (#351). Every
// preview page therefore starts at the same local noon, and time passes from there: timers,
// waiting and playback progress behave as usual.
//
// Import this before anything that reads the clock as it loads.

const START = new Date(2026, 9, 14, 12).getTime() // Wednesday 14 October 2026, mid-month

const RealDate = Date
const offset = START - RealDate.now()
const now = () => RealDate.now() + offset

// A proxy, not a subclass, so dates made before or outside it are still `instanceof Date`.
globalThis.Date = new Proxy(RealDate, {
  construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
  apply: () => new RealDate(now()).toString(),
  get: (target, key, receiver) => (key === 'now' ? now : Reflect.get(target, key, receiver)),
})
