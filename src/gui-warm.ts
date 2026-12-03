import { createEffect, on, onCleanup } from "solid-js"

export function createPopoverActions(
  visit: () => object,
  signal: AbortSignal,
  reset: () => void,
  reportError: (error: unknown) => void,
) {
  createEffect(on(visit, reset))
  let mounted = true
  onCleanup(() => {
    mounted = false
  })

  return async (action: (isCurrentVisit: () => boolean) => Promise<void>, finish: () => void) => {
    const originalVisit = visit()
    const isCurrentVisit = () => mounted && !signal.aborted && visit() === originalVisit
    try {
      await action(isCurrentVisit)
    } catch (error) {
      if (isCurrentVisit()) reportError(error)
    } finally {
      if (isCurrentVisit()) finish()
    }
  }
}
