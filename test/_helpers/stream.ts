/**
 * Drains a ReadableStream into an array of emitted parts.
 */
export async function readAllParts<T = any>(stream: ReadableStream<T>): Promise<T[]> {
  const reader = stream.getReader()
  const out: T[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}
