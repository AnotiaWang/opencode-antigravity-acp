export interface Deferred<T = void> {
  readonly promise: Promise<T>
  readonly resolve: (value: T | PromiseLike<T>) => void
  readonly reject: (reason?: unknown) => void
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1500,
  pollMs = 5,
  message = `waitFor timed out after ${timeoutMs}ms`,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

export function waitUntil(
  predicate: () => boolean,
  timeoutMs = 1500,
  pollMs = 5,
): Promise<void> {
  return waitFor(predicate, timeoutMs, pollMs, `waitUntil timed out after ${timeoutMs}ms`)
}
