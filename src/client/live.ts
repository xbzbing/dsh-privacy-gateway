import { useEffect, useMemo, useRef } from 'react'

/**
 * One request in flight at a time, for a component that reads something and
 * asks again when it changes.
 *
 * Every such component repeated the same three lines — abort what is in flight,
 * make a controller, keep it where the cleanup can reach it — and got the third
 * part wrong in a different way each time: a stale answer landing after a newer
 * one is the failure this pattern exists to prevent.
 */
export interface Live {
  /** A signal for the next request. The one before it is aborted, and its `.then` sees `aborted`. */
  next(): AbortSignal
  /** Abandons whatever is in flight; the cleanup of an effect calls this. */
  abort(): void
}

/** The live request of one component, aborted when it unmounts. */
export function useLive(): Live {
  const ref = useRef<AbortController | null>(null)
  // One object for the life of the component: a new one each render would make
  // every effect that names it run again, which is the opposite of the point.
  const live = useMemo<Live>(() => ({
    next(): AbortSignal {
      ref.current?.abort()
      const ac = new AbortController()
      ref.current = ac
      return ac.signal
    },
    abort(): void {
      ref.current?.abort()
    },
  }), [])
  useEffect(() => () => ref.current?.abort(), [])
  return live
}
