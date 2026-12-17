export function encodeVarint(value: number): number[] {
  const bytes: number[] = []
  let v = value
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  bytes.push(v & 0x7f)
  return bytes
}

export function encodeVarintField(fieldNumber: number, value: number): number[] {
  return [...encodeVarint(fieldNumber * 8), ...encodeVarint(value)]
}

export function encodeBytesField(
  fieldNumber: number,
  payload: readonly number[] | Uint8Array | string,
): number[] {
  const raw =
    typeof payload === "string"
      ? Array.from(new TextEncoder().encode(payload))
      : Array.from(payload)
  return [...encodeVarint(fieldNumber * 8 + 2), ...encodeVarint(raw.length), ...raw]
}

export interface GenMetadataUsageInput {
  readonly modelId?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly thoughtTokens?: number
  readonly textOutputTokens?: number
}

/**
 * Encodes a synthetic `agy` `gen_metadata.data` protobuf blob matching
 * `root.f1 (GenerationMetadata) -> f4 (ChatModelUsage)`.
 */
export function encodeGenMetadataBlob(usage: GenMetadataUsageInput): Uint8Array {
  const f4Payload: number[] = []
  if (usage.modelId !== undefined) f4Payload.push(...encodeVarintField(1, usage.modelId))
  if (usage.inputTokens !== undefined) f4Payload.push(...encodeVarintField(2, usage.inputTokens))
  if (usage.outputTokens !== undefined) f4Payload.push(...encodeVarintField(3, usage.outputTokens))
  if (usage.cachedReadTokens !== undefined) {
    f4Payload.push(...encodeVarintField(5, usage.cachedReadTokens))
  }
  if (usage.thoughtTokens !== undefined) f4Payload.push(...encodeVarintField(9, usage.thoughtTokens))
  if (usage.textOutputTokens !== undefined) {
    f4Payload.push(...encodeVarintField(10, usage.textOutputTokens))
  }
  const f1Payload = encodeBytesField(4, f4Payload)
  return new Uint8Array(encodeBytesField(1, f1Payload))
}

export function encodeCheckpointPayload(
  summaryText: string,
  outerField = 30,
  innerField = 5,
): Uint8Array {
  const inner = encodeBytesField(innerField, summaryText)
  return new Uint8Array(encodeBytesField(outerField, inner))
}
