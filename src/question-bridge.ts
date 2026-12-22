import type { Form } from "@opencode/schema/form"
import type { AcpElicitationRequestParams } from "./acp-client.js"

/**
 * Bridges Antigravity questions (`ask_question`) to OpenCode's native
 * `question` tool. Answers follow OpenCode's semantics: a single choice is
 * either one option or typed text, and a multiple choice is the selected
 * options plus optional typed text.
 */

/** Input shape of one entry in OpenCode's `question` tool. */
export interface OpenCodeQuestion {
  readonly question: string
  readonly header: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
  readonly multiple?: boolean
}

export interface BridgedQuestions {
  readonly questions: readonly OpenCodeQuestion[]
  readonly fields: Form.Fields
  /**
   * Maps answers (labels or typed text, per question) back to elicitation
   * content. Returns `undefined` when nothing was answered, so the caller can
   * cancel instead of sending agy a schema-violating empty payload.
   */
  readonly respond: (answers: ReadonlyArray<readonly string[] | undefined>) => AcpElicitationContent | undefined
}

export type AcpElicitationFieldValue = string | number | boolean | string[]
export type AcpElicitationContent = Record<string, AcpElicitationFieldValue>

export interface BridgedElicitationForm {
  readonly title: string
  readonly metadata: Record<string, unknown>
  readonly fields: Form.Fields
  /**
   * Maps a submitted OpenCode `Form.Answer` back to the MCP elicitation's
   * original property keys and types, validating required fields and schema
   * constraints. Returns `undefined` when required fields are missing or any
   * value violates the schema so the caller cancels instead of sending invalid
   * content to `agy`.
   */
  readonly respond: (answer: Form.Answer) => AcpElicitationContent | undefined
}

interface Choice {
  readonly label: string
  readonly value: string
}

interface QuestionPlan {
  readonly question: string
  /** `qN`: the selected option ID(s). Absent for free-form questions. */
  readonly choiceKey?: string
  /** `qN_other`: typed text. */
  readonly textKey?: string
  readonly choices: readonly Choice[]
  readonly multiple: boolean
}

/** agy names questions `qN` (choices) and `qN_other` (typed text), without leading zeroes. */
const QUESTION_KEY = /^q(0|[1-9]\d*)(_other)?$/

const UNSAFE_SCHEMA_KEYS = new Set(["__proto__", "constructor", "prototype"])
const MAX_REGEX_PATTERN_LENGTH = 512

/**
 * JSON Schema keywords used by general MCP elicitation forms that `agy`'s
 * `ask_question` never emits. Their presence indicates a general MCP form
 * that happened to name a property `qN` / `qN_other` and must route to
 * `elicitationToForm()` so constraints and defaults are preserved.
 */
const MCP_ONLY_SCHEMA_KEYWORDS = [
  "enum",
  "enumNames",
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "default",
] as const

const ALLOWED_STRING_FORMATS = new Set(["email", "uri", "date", "date-time"] as const)
type AllowedStringFormat = "email" | "uri" | "date" | "date-time"

const MAX_FORM_TITLE_LENGTH = 120

function asRecord(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function hasMcpOnlyKeywords(schema: Record<string, any> | undefined): boolean {
  if (!schema) return false
  for (const key of MCP_ONLY_SCHEMA_KEYWORDS) {
    if (schema[key] !== undefined) return true
  }
  const items = asRecord(schema.items)
  if (items && (items.enum !== undefined || items.enumNames !== undefined)) {
    return true
  }
  return false
}

function readChoices(schema: Record<string, any> | undefined): Choice[] | undefined {
  const variants = Array.isArray(schema?.oneOf) ? schema.oneOf : Array.isArray(schema?.anyOf) ? schema.anyOf : undefined
  if (!variants || variants.length === 0) return undefined
  // Labels are the answer identity in OpenCode, so they must be unique.
  const seen = new Set<string>()
  const choices: Choice[] = []
  for (const variant of variants) {
    const value = asRecord(variant)?.const
    if (typeof value !== "string") return undefined
    const label = nonEmpty(variant.title) ?? value
    let unique = label
    for (let n = 2; seen.has(unique); n++) unique = `${label} (${n})`
    seen.add(unique)
    choices.push({ label: unique, value })
  }
  return choices
}

function planQuestion(n: number, choice?: Record<string, any>, other?: Record<string, any>): QuestionPlan | undefined {
  if (hasMcpOnlyKeywords(choice) || hasMcpOnlyKeywords(other)) return undefined
  if (other && (other.type !== "string" || other.oneOf !== undefined || other.anyOf !== undefined)) {
    return undefined
  }
  const textKey = other ? `q${n}_other` : undefined
  if (!choice) {
    return textKey ? { question: nonEmpty(other!.title) ?? textKey, textKey, choices: [], multiple: false } : undefined
  }
  const multiple = choice.type === "array"
  if (!multiple && choice.type !== "string") return undefined
  const choices = readChoices(multiple ? asRecord(choice.items) : choice)
  if (!choices) return undefined
  return { question: nonEmpty(choice.title) ?? `q${n}`, choiceKey: `q${n}`, textKey, choices, multiple }
}

/**
 * Converts the form `agy acp` sends for `ask_question` into OpenCode
 * questions. Returns `undefined` for any other form (including general MCP
 * elicitation forms that happen to contain a `qN` property alongside other
 * properties or MCP schema constraints).
 */
export function elicitationToQuestions(params: AcpElicitationRequestParams): BridgedQuestions | undefined {
  if (params.mode !== undefined && params.mode !== "form") return undefined
  const properties = asRecord(asRecord(params.requestedSchema)?.properties)
  if (!properties) return undefined

  const fields = new Map<number, { choice?: Record<string, any>; other?: Record<string, any> }>()
  for (const [key, value] of Object.entries(properties)) {
    const match = QUESTION_KEY.exec(key)
    const field = asRecord(value)
    // Strict whole-form match: never drop non-qN fields and hijack a general MCP form.
    if (!match || !field) return undefined
    const num = Number(match[1])
    const slot = match[2] ? "other" : "choice"
    const entry = fields.get(num) ?? {}
    if (entry[slot] !== undefined) return undefined
    entry[slot] = field
    fields.set(num, entry)
  }
  // agy serializes `q10` before `q2`; restore numeric order.
  const plans: QuestionPlan[] = []
  for (const [n, { choice, other }] of [...fields].sort(([a], [b]) => a - b)) {
    const plan = planQuestion(n, choice, other)
    if (!plan) return undefined
    plans.push(plan)
  }
  if (plans.length === 0) return undefined

  const questions = plans.map((plan, index) => ({
    header: plans.length > 1 ? `Question ${index + 1}` : "Question",
    question: plan.question,
    options: plan.choices.map((c) => ({ label: c.label, description: "" })),
    ...(plan.multiple ? { multiple: true } : {}),
  }))
  // Mirror the built-in question tool's field keys/values. ACP can start at
  // q1 or skip numbers; respond() maps the ordered answers back to those keys.
  const required = asRecord(params.requestedSchema)?.required
  const field = (plan: QuestionPlan, index: number): Form.Field => {
    const question = questions[index]
    return {
      key: `q${index}`,
      title: question.header,
      description: question.question,
      type: plan.multiple ? "multiselect" : "string",
      options: question.options.map(({ label }) => ({ label, value: label, description: "" })),
      custom: !!plan.textKey,
      required: Array.isArray(required) && required.includes(plan.choiceKey ?? plan.textKey),
    }
  }
  return {
    questions,
    fields: [field(plans[0], 0), ...plans.slice(1).map((plan, i) => field(plan, i + 1))],
    respond: (answers) => {
      const content: AcpElicitationContent = {}
      let answered = false
      plans.forEach((plan, index) => {
        const values: string[] = []
        const typed: string[] = []
        for (const entry of answers[index] ?? []) {
          const choice = plan.choices.find((c) => c.label === entry)
          if (choice) values.push(choice.value)
          else if (entry.trim()) typed.push(entry)
        }
        if (plan.choiceKey && values.length > 0) {
          content[plan.choiceKey] = plan.multiple ? values : values[0]
          answered = true
        }
        if (plan.textKey && typed.length > 0) {
          content[plan.textKey] = typed.join(", ")
          answered = true
        }
      })
      // Nothing answered (dismissed or empty form): cancel, don't accept {}.
      return answered ? content : undefined
    },
  }
}

export function formAnswers(fields: Form.Fields, answer: Form.Answer): Array<string[] | undefined> {
  return fields.map(({ key }) => {
    const value = answer[key]
    if (typeof value === "string") return [value]
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value
    return undefined
  })
}

interface ParsedEnumOptions {
  readonly options: Form.Option[]
  readonly values: ReadonlySet<string>
}

/**
 * Extracts string enum options from `oneOf` / `anyOf` (titled choices) or
 * `enum` (+ optional `enumNames`).
 * - Returns `undefined` when none of those keywords are present.
 * - Returns `null` when present but empty or containing non-string entries
 *   (caller must decline the whole form instead of degrading to free text).
 */
function readMcpEnumOptions(schema: Record<string, any>): ParsedEnumOptions | undefined | null {
  const hasOneOf = schema.oneOf !== undefined
  const hasAnyOf = schema.anyOf !== undefined
  const hasEnum = schema.enum !== undefined
  if (!hasOneOf && !hasAnyOf && !hasEnum) return undefined

  const options: Form.Option[] = []
  const seenValues = new Set<string>()

  if (hasOneOf || hasAnyOf) {
    const variants = hasOneOf ? schema.oneOf : schema.anyOf
    if (!Array.isArray(variants) || variants.length === 0) return null
    for (const rawVariant of variants) {
      const variant = asRecord(rawVariant)
      if (!variant || typeof variant.const !== "string") return null
      const value = variant.const
      if (seenValues.has(value)) continue
      seenValues.add(value)
      const label = nonEmpty(variant.title) ?? value
      const description = nonEmpty(variant.description)
      options.push({
        value,
        label,
        ...(description ? { description } : {}),
      })
    }
    return options.length > 0 ? { options, values: seenValues } : null
  }

  if (!Array.isArray(schema.enum) || schema.enum.length === 0) return null
  const enumNames = Array.isArray(schema.enumNames) ? schema.enumNames : undefined
  for (let i = 0; i < schema.enum.length; i++) {
    const rawVal = schema.enum[i]
    if (typeof rawVal !== "string") return null
    if (seenValues.has(rawVal)) continue
    seenValues.add(rawVal)
    const rawName = enumNames && i < enumNames.length ? nonEmpty(enumNames[i]) : undefined
    options.push({
      value: rawVal,
      label: rawName ?? rawVal,
    })
  }
  return options.length > 0 ? { options, values: seenValues } : null
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function unicodeLength(value: string): number {
  let count = 0
  for (const _ of value) count++
  return count
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const RFC3339_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/

function matchesStringFormat(value: string, format: AllowedStringFormat): boolean {
  if (format === "email") {
    return SIMPLE_EMAIL_RE.test(value)
  }
  if (format === "uri") {
    if (/\s/.test(value)) return false
    try {
      const parsed = new URL(value)
      return parsed.protocol.length > 1
    } catch {
      return false
    }
  }
  if (format === "date") {
    const m = ISO_DATE_RE.exec(value)
    if (!m) return false
    return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))
  }
  if (format === "date-time") {
    const m = RFC3339_DATE_TIME_RE.exec(value)
    if (!m) return false
    if (!isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return false
    const hour = Number(m[4])
    const minute = Number(m[5])
    const second = Number(m[6])
    if (hour > 23 || minute > 59 || second > 60) return false
    if (m[7]) {
      const tzHour = Number(m[8])
      const tzMinute = Number(m[9])
      if (tzHour > 23 || tzMinute > 59) return false
    }
    return true
  }
  return false
}

/**
 * Conservative static guard against catastrophic backtracking (ReDoS) from
 * untrusted MCP `pattern` schemas before compiling or executing a `RegExp`:
 * rejects overly long patterns, numeric backreferences (`\1`–`\9`), and
 * quantified groups that contain an inner unbounded/counted quantifier or
 * alternation (`(a+)+`, `(a|aa)+`, etc.).
 */
function isSafeRegexPattern(pattern: string): boolean {
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) return false

  const readQuantifierEnd = (start: number): number => {
    const ch = pattern[start]
    if (ch === "*" || ch === "+") {
      return pattern[start + 1] === "?" ? start + 2 : start + 1
    }
    if (ch === "{") {
      const close = pattern.indexOf("}", start + 1)
      if (close !== -1) {
        const body = pattern.slice(start + 1, close)
        if (/^\d+(?:,\d*)?$/.test(body)) {
          // `{1}` / `{0,1}` do not repeat; treat `{n}` (n>=2), `{n,}`, `{n,m}` (m>=2) as repeating.
          const parts = body.split(",")
          const min = Number(parts[0])
          const max = parts.length === 1 ? min : parts[1] === "" ? Infinity : Number(parts[1])
          if (max > 1) {
            return pattern[close + 1] === "?" ? close + 2 : close + 1
          }
        }
      }
    }
    return -1
  }

  const stack: Array<{ hasRepeater: boolean; hasAlternation: boolean }> = []
  let inCharClass = false
  let escaped = false

  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i]
    if (escaped) {
      escaped = false
      if (!inCharClass && ch >= "1" && ch <= "9") return false
      i++
      continue
    }
    if (ch === "\\") {
      escaped = true
      i++
      continue
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false
      i++
      continue
    }
    if (ch === "[") {
      inCharClass = true
      i++
      continue
    }
    if (ch === "(") {
      stack.push({ hasRepeater: false, hasAlternation: false })
      i++
      continue
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1].hasAlternation = true
      i++
      continue
    }
    if (ch === ")") {
      const group = stack.pop()
      const qEnd = readQuantifierEnd(i + 1)
      if (group && qEnd !== -1) {
        if (group.hasRepeater || group.hasAlternation) return false
        if (stack.length > 0) stack[stack.length - 1].hasRepeater = true
        i = qEnd
        continue
      }
      if (group && stack.length > 0) {
        if (group.hasRepeater) stack[stack.length - 1].hasRepeater = true
      }
      i++
      continue
    }

    const qEnd = readQuantifierEnd(i)
    if (qEnd !== -1) {
      if (stack.length > 0) stack[stack.length - 1].hasRepeater = true
      i = qEnd
      continue
    }
    i++
  }

  return true
}

function formatElicitationTitle(rawMessage: string | undefined): string {
  if (!rawMessage) return "Input required"
  // Strip control characters and collapse runs of whitespace/newlines to single spaces.
  const collapsed = rawMessage.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
  if (!collapsed) return "Input required"
  const codePoints = Array.from(collapsed)
  if (codePoints.length <= MAX_FORM_TITLE_LENGTH) return collapsed
  return `${codePoints.slice(0, MAX_FORM_TITLE_LENGTH - 1).join("").trimEnd()}…`
}

type GenericFieldPlan =
  | {
      readonly kind: "string"
      readonly fieldKey: string
      readonly propName: string
      readonly required: boolean
      readonly optionValues?: ReadonlySet<string>
      readonly format?: AllowedStringFormat
      readonly minLength?: number
      readonly maxLength?: number
      readonly patternRe?: RegExp
    }
  | {
      readonly kind: "number" | "integer"
      readonly fieldKey: string
      readonly propName: string
      readonly required: boolean
      readonly minimum?: number
      readonly maximum?: number
    }
  | {
      readonly kind: "boolean"
      readonly fieldKey: string
      readonly propName: string
      readonly required: boolean
    }
  | {
      readonly kind: "multiselect"
      readonly fieldKey: string
      readonly propName: string
      readonly required: boolean
      readonly optionValues: ReadonlySet<string>
      readonly minItems?: number
      readonly maxItems?: number
    }

function buildGenericField(
  index: number,
  propName: string,
  prop: Record<string, any>,
  required: boolean,
): { readonly field: Form.Field; readonly plan: GenericFieldPlan } | undefined {
  const fieldKey = `f${index}`
  const title = nonEmpty(prop.title) ?? propName
  const description = nonEmpty(prop.description)
  const base = {
    key: fieldKey,
    title,
    ...(description ? { description } : {}),
    ...(required ? { required: true } : {}),
  }

  const rawType = prop.type
  const hasExplicitEnumKeywords =
    prop.enum !== undefined || prop.oneOf !== undefined || prop.anyOf !== undefined
  const effectiveType =
    typeof rawType === "string"
      ? rawType
      : rawType === undefined && hasExplicitEnumKeywords
        ? "string"
        : undefined

  if (effectiveType === "string") {
    const parsedOptions = readMcpEnumOptions(prop)
    if (parsedOptions === null) return undefined

    let minLength: number | undefined
    if (prop.minLength !== undefined) {
      if (!isNonNegativeSafeInt(prop.minLength)) return undefined
      minLength = prop.minLength
    }
    let maxLength: number | undefined
    if (prop.maxLength !== undefined) {
      if (!isNonNegativeSafeInt(prop.maxLength)) return undefined
      maxLength = prop.maxLength
    }
    if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
      return undefined
    }

    let pattern: string | undefined
    let patternRe: RegExp | undefined
    if (prop.pattern !== undefined) {
      if (typeof prop.pattern !== "string" || !isSafeRegexPattern(prop.pattern)) return undefined
      try {
        patternRe = new RegExp(prop.pattern)
      } catch {
        return undefined
      }
      pattern = prop.pattern
    }

    const format =
      typeof prop.format === "string" &&
      ALLOWED_STRING_FORMATS.has(prop.format as AllowedStringFormat)
        ? (prop.format as AllowedStringFormat)
        : undefined

    let defaultVal: string | undefined
    if (typeof prop.default === "string") {
      const candidate = prop.default
      const candLen = unicodeLength(candidate)
      const validOption = !parsedOptions || parsedOptions.values.has(candidate)
      const validMin = minLength === undefined || candLen >= minLength
      const validMax = maxLength === undefined || candLen <= maxLength
      const validFormat = !format || matchesStringFormat(candidate, format)
      let validPattern = true
      if (patternRe) {
        try {
          validPattern = patternRe.test(candidate)
        } catch {
          validPattern = false
        }
      }
      if (validOption && validMin && validMax && validFormat && validPattern) {
        defaultVal = candidate
      }
    }

    const field: Form.StringField = {
      ...base,
      type: "string",
      ...(format ? { format } : {}),
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(defaultVal !== undefined ? { default: defaultVal } : {}),
      // Free-text StringField MUST omit `options` and `custom`; enum fields lock choices.
      ...(parsedOptions ? { options: parsedOptions.options, custom: false } : {}),
    }
    return {
      field,
      plan: {
        kind: "string",
        fieldKey,
        propName,
        required,
        ...(parsedOptions ? { optionValues: parsedOptions.values } : {}),
        ...(format ? { format } : {}),
        ...(minLength !== undefined ? { minLength } : {}),
        ...(maxLength !== undefined ? { maxLength } : {}),
        ...(patternRe ? { patternRe } : {}),
      },
    }
  }

  if (effectiveType === "number" || effectiveType === "integer") {
    let minimum: number | undefined
    if (prop.minimum !== undefined) {
      if (!isFiniteNumber(prop.minimum)) return undefined
      minimum = prop.minimum
    }
    let maximum: number | undefined
    if (prop.maximum !== undefined) {
      if (!isFiniteNumber(prop.maximum)) return undefined
      maximum = prop.maximum
    }
    if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
      return undefined
    }

    let defaultVal: number | undefined
    if (
      isFiniteNumber(prop.default) &&
      (effectiveType === "number" || Number.isSafeInteger(prop.default)) &&
      (minimum === undefined || prop.default >= minimum) &&
      (maximum === undefined || prop.default <= maximum)
    ) {
      defaultVal = prop.default
    }

    const field: Form.NumberField | Form.IntegerField = {
      ...base,
      type: effectiveType,
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    }
    return {
      field,
      plan: {
        kind: effectiveType,
        fieldKey,
        propName,
        required,
        ...(minimum !== undefined ? { minimum } : {}),
        ...(maximum !== undefined ? { maximum } : {}),
      },
    }
  }

  if (effectiveType === "boolean") {
    const field: Form.BooleanField = {
      ...base,
      type: "boolean",
      ...(typeof prop.default === "boolean" ? { default: prop.default } : {}),
    }
    return {
      field,
      plan: {
        kind: "boolean",
        fieldKey,
        propName,
        required,
      },
    }
  }

  if (effectiveType === "array") {
    const items = asRecord(prop.items)
    if (!items) return undefined
    // MCP 2025-11-25 titled multi-select allows omitting `items.type`,
    // but an explicit non-string `items.type` is unsupported.
    if (items.type !== undefined && items.type !== "string") return undefined
    const parsedOptions = readMcpEnumOptions(items)
    if (!parsedOptions) return undefined

    let minItems: number | undefined
    if (prop.minItems !== undefined) {
      if (!isNonNegativeSafeInt(prop.minItems)) return undefined
      minItems = prop.minItems
    }
    let maxItems: number | undefined
    if (prop.maxItems !== undefined) {
      if (!isNonNegativeSafeInt(prop.maxItems)) return undefined
      maxItems = prop.maxItems
    }
    if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
      return undefined
    }

    let defaultVal: string[] | undefined
    if (
      Array.isArray(prop.default) &&
      prop.default.every((v) => typeof v === "string" && parsedOptions.values.has(v))
    ) {
      const deduped = [...new Set(prop.default)]
      if (
        (minItems === undefined || deduped.length >= minItems) &&
        (maxItems === undefined || deduped.length <= maxItems)
      ) {
        defaultVal = deduped
      }
    }

    const field: Form.MultiselectField = {
      ...base,
      type: "multiselect",
      options: parsedOptions.options,
      custom: false,
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
      ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    }
    return {
      field,
      plan: {
        kind: "multiselect",
        fieldKey,
        propName,
        required,
        optionValues: parsedOptions.values,
        ...(minItems !== undefined ? { minItems } : {}),
        ...(maxItems !== undefined ? { maxItems } : {}),
      },
    }
  }

  return undefined
}

/**
 * Converts a general MCP Form Elicitation request (`mode === "form"` or omitted)
 * into OpenCode `Form.Fields` and a validating response mapper.
 * Returns `undefined` (so the caller declines safely) if the mode is unsupported
 * (e.g. `"url"`), the schema has no properties, any `required` key is missing
 * from `properties`, any property key is unsafe, or any property cannot be
 * losslessly represented as an OpenCode `Form.Field`.
 */
export function elicitationToForm(
  params: AcpElicitationRequestParams,
): BridgedElicitationForm | undefined {
  if (params.mode !== undefined && params.mode !== "form") return undefined
  const schema = asRecord(params.requestedSchema)
  if (!schema) return undefined
  if (schema.type !== undefined && schema.type !== "object") return undefined
  const properties = asRecord(schema.properties)
  if (!properties) return undefined

  const propEntries = Object.entries(properties)
  if (propEntries.length === 0) return undefined

  for (const [propName] of propEntries) {
    if (!propName || UNSAFE_SCHEMA_KEYS.has(propName)) return undefined
  }

  const requiredSet = new Set<string>()
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return undefined
    for (const reqKey of schema.required) {
      if (typeof reqKey !== "string" || !Object.hasOwn(properties, reqKey)) return undefined
      requiredSet.add(reqKey)
    }
  }

  const builtFields: Form.Field[] = []
  const plans: GenericFieldPlan[] = []
  for (let i = 0; i < propEntries.length; i++) {
    const [propName, rawProp] = propEntries[i]
    const prop = asRecord(rawProp)
    if (!prop) return undefined
    const built = buildGenericField(i, propName, prop, requiredSet.has(propName))
    if (!built) return undefined
    builtFields.push(built.field)
    plans.push(built.plan)
  }

  const fields: Form.Fields = [builtFields[0], ...builtFields.slice(1)]
  const rawMessage = nonEmpty(params.message)
  const toolCallId = nonEmpty(params.toolCallId)
  const title = formatElicitationTitle(rawMessage)
  const metadata: Record<string, unknown> = {
    kind: "elicitation",
    ...(rawMessage ? { message: rawMessage } : {}),
    ...(toolCallId ? { toolCallId } : {}),
  }

  return {
    title,
    metadata,
    fields,
    respond: (answer) => {
      if (!answer || typeof answer !== "object" || Array.isArray(answer)) return undefined
      const content: AcpElicitationContent = {}

      for (const plan of plans) {
        const hasValue = Object.hasOwn(answer, plan.fieldKey)
        const raw = hasValue ? answer[plan.fieldKey] : undefined

        if (raw === undefined) {
          if (plan.required) return undefined
          continue
        }

        if (plan.kind === "string") {
          if (typeof raw !== "string") return undefined
          // Treat an empty string submitted for an optional constrained field as omitted.
          if (!plan.required && raw === "") {
            const emptyViolatesOptions = Boolean(plan.optionValues && !plan.optionValues.has(""))
            const emptyViolatesMin = plan.minLength !== undefined && plan.minLength > 0
            const emptyViolatesFormat = plan.format !== undefined
            let emptyViolatesPattern = false
            if (plan.patternRe) {
              try {
                emptyViolatesPattern = !plan.patternRe.test("")
              } catch {
                emptyViolatesPattern = true
              }
            }
            if (
              emptyViolatesOptions ||
              emptyViolatesMin ||
              emptyViolatesFormat ||
              emptyViolatesPattern
            ) {
              continue
            }
          }
          if (plan.optionValues && !plan.optionValues.has(raw)) return undefined
          const rawLen = unicodeLength(raw)
          if (plan.minLength !== undefined && rawLen < plan.minLength) return undefined
          if (plan.maxLength !== undefined && rawLen > plan.maxLength) return undefined
          if (plan.format && !matchesStringFormat(raw, plan.format)) return undefined
          if (plan.patternRe) {
            try {
              if (!plan.patternRe.test(raw)) return undefined
            } catch {
              return undefined
            }
          }
          content[plan.propName] = raw
          continue
        }

        if (plan.kind === "number" || plan.kind === "integer") {
          if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined
          if (plan.kind === "integer" && !Number.isSafeInteger(raw)) return undefined
          if (plan.minimum !== undefined && raw < plan.minimum) return undefined
          if (plan.maximum !== undefined && raw > plan.maximum) return undefined
          content[plan.propName] = raw
          continue
        }

        if (plan.kind === "boolean") {
          if (typeof raw !== "boolean") return undefined
          content[plan.propName] = raw
          continue
        }

        if (plan.kind === "multiselect") {
          if (!Array.isArray(raw)) return undefined
          if (!plan.required && raw.length === 0 && plan.minItems !== undefined && plan.minItems > 0) {
            continue
          }
          const deduped: string[] = []
          const seen = new Set<string>()
          for (const item of raw) {
            if (typeof item !== "string" || !plan.optionValues.has(item)) return undefined
            if (seen.has(item)) continue
            seen.add(item)
            deduped.push(item)
          }
          if (plan.minItems !== undefined && deduped.length < plan.minItems) return undefined
          if (plan.maxItems !== undefined && deduped.length > plan.maxItems) return undefined
          content[plan.propName] = deduped
        }
      }

      return content
    },
  }
}

const ANSWER_PREFIX = "User has answered your questions: "
const ANSWER_SUFFIX = ". You can now continue with the user's answers in mind."
const UNANSWERED = "Unanswered"

function dequote(value: string): string {
  return value.replace(/\\"/g, '"').replace(/^"/, "").replace(/"$/, "")
}

/**
 * Matches the `"<question>"="` head of one answer. Falls back to matching the
 * dequoted label when the question text itself contains quotes.
 */
function matchHead(body: string, position: number, question: string): number | undefined {
  const strict = `"${question}"="`
  if (body.startsWith(strict, position)) return position + strict.length
  const marker = body.indexOf('="', position)
  if (marker < 0) return undefined
  if (dequote(body.slice(position, marker)) !== question) return undefined
  return marker + 2
}

/** Finds the `", "<next question>"="` separator, tolerating quotes in titles. */
function findSeparator(body: string, from: number, nextQuestion: string): number | undefined {
  const exact = body.indexOf(`", "${nextQuestion}"="`, from)
  if (exact >= 0) return exact
  let at = body.indexOf('", "', from)
  while (at >= 0) {
    const marker = body.indexOf('="', at + 3)
    if (marker < 0) return undefined
    if (dequote(body.slice(at + 3, marker)) === nextQuestion) return at
    at = body.indexOf('", "', at + 1)
  }
  return undefined
}

/**
 * Parses the model-facing text of OpenCode's `question` tool:
 * `User has answered your questions: "Q1"="a, b", "Q2"="c". You can now ...`.
 * Uses the known questions and option labels to split the joined answers.
 * Returns `undefined` per question when that question's answers cannot be read.
 */
export function parseQuestionToolAnswers(
  text: string,
  questions: readonly OpenCodeQuestion[],
): Array<string[] | undefined> | undefined {
  if (!text.startsWith(ANSWER_PREFIX) || !text.endsWith(ANSWER_SUFFIX)) return undefined
  const body = text.slice(ANSWER_PREFIX.length, text.length - ANSWER_SUFFIX.length)
  const answers: Array<string[] | undefined> = []
  let position = 0
  for (let i = 0; i < questions.length; i++) {
    const head = matchHead(body, position, questions[i].question)
    if (head === undefined) return undefined
    position = head
    let raw: string
    if (i + 1 < questions.length) {
      const end = findSeparator(body, position, questions[i + 1].question)
      if (end === undefined) return undefined
      raw = body.slice(position, end)
      position = end + 3
    } else {
      if (!body.endsWith('"') || body.length - 1 < position) return undefined
      raw = body.slice(position, body.length - 1)
    }
    answers.push(splitAnswer(raw, questions[i]))
  }
  return answers
}

function splitAnswer(raw: string, question: OpenCodeQuestion): string[] {
  const labels = new Set(question.options.map((o) => o.label))
  if (labels.has(raw)) return [raw]
  if (raw === UNANSWERED || !raw) return []
  if (!question.multiple) return [raw]

  // OpenCode joins multiple answers with ", ". Rebuild known labels greedily
  // (labels may contain ", " themselves) and keep the rest as typed text.
  const tokens = raw.split(", ")
  const result: string[] = []
  let typed: string[] = []
  for (let i = 0; i < tokens.length; ) {
    let matched = 0
    for (let j = tokens.length; j > i; j--) {
      if (labels.has(tokens.slice(i, j).join(", "))) {
        matched = j - i
        break
      }
    }
    if (matched === 0) {
      typed.push(tokens[i++])
      continue
    }
    if (typed.length > 0) result.push(typed.join(", "))
    typed = []
    result.push(tokens.slice(i, i + matched).join(", "))
    i += matched
  }
  if (typed.length > 0) result.push(typed.join(", "))
  return result
}
