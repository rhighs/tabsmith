import {
  buildObservedContent,
  type DialogPayload,
  formatDialogLine,
  formatSnapshot,
  type ObservationPayload,
  type SnapshotPayload,
  type ToolContentPart,
} from "./format.ts"
import { redactDialog, redactObservation, redactSecrets, redactSnapshot } from "./redact.ts"
import type {
  DialogActionInput,
  NavigateActionInput,
  ObserveMode,
  ScrollDirectionInput,
  ToolResult,
  ToolState,
  WaitForInput,
} from "./tools.ts"

export type BatchTargetInput =
  | string
  | {
      readonly ref?: string | undefined
      readonly selector?: string | undefined
      readonly text?: string | undefined
    }

export type BatchStepInput = {
  readonly kind:
    | "click"
    | "hover"
    | "type"
    | "key"
    | "waitFor"
    | "navigate"
    | "snapshot"
    | "scroll"
    | "eval"
  readonly target?: BatchTargetInput | undefined
  readonly ref?: string | undefined
  readonly selector?: string | undefined
  readonly text?: string | undefined
  readonly targetText?: string | undefined
  readonly value?: string | undefined
  readonly expression?: string | undefined
  readonly replace?: boolean | undefined
  readonly keystrokes?: boolean | undefined
  readonly click?: boolean | undefined
  readonly button?: "left" | "right" | "middle" | undefined
  readonly modifiers?: string | undefined
  readonly clickCount?: number | undefined
  readonly clipboard?: boolean | undefined
  readonly x?: number | undefined
  readonly y?: number | undefined
  readonly key?: string | undefined
  readonly repeat?: number | undefined
  readonly url?: string | undefined
  readonly action?: NavigateActionInput | undefined
  readonly direction?: ScrollDirectionInput | undefined
  readonly amount?: number | undefined
  readonly wheel?: boolean | undefined
  readonly intoView?: boolean | undefined
  readonly waitFor?: WaitForInput | undefined
  readonly state?: string | undefined
  readonly timeoutMs?: number | undefined
  readonly scope?: string | undefined
  readonly filter?: string | undefined
  readonly limit?: number | undefined
  readonly diff?: boolean | undefined
  readonly ax?: boolean | undefined
  readonly dialog?: DialogActionInput | undefined
  readonly dialogPrompt?: string | undefined
}

export type FillFieldInput = {
  readonly target?: BatchTargetInput | undefined
  readonly ref?: string | undefined
  readonly selector?: string | undefined
  readonly targetText?: string | undefined
  readonly value: string
  readonly replace?: boolean | undefined
}

type BatchStepResult = {
  readonly index: number
  readonly kind: string
  readonly ok: boolean
  readonly target?: string
  readonly value?: string
  readonly selectedLabel?: string
  readonly key?: string
  readonly url?: string
  readonly count?: number
  readonly scrollY?: number
  readonly error?: string
  readonly snapshot?: SnapshotPayload
}

type BatchResponse = {
  readonly tabId?: number
  readonly ok?: boolean
  readonly completed?: number
  readonly total?: number
  readonly failedIndex?: number
  readonly error?: string
  readonly dialog?: DialogPayload
  readonly steps?: readonly BatchStepResult[]
  readonly observation?: ObservationPayload
}

const MAX_BATCH_STEPS = 50

const DEFAULT_BATCH_TIMEOUT_MS = 30_000

const MAX_BATCH_TIMEOUT_MS = 60_000

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

const redactStep = (step: BatchStepResult): BatchStepResult => ({
  ...step,
  ...(step.target === undefined ? {} : { target: redactSecrets(step.target) }),
  ...(step.value === undefined ? {} : { value: redactSecrets(step.value) }),
  ...(step.selectedLabel === undefined ? {} : { selectedLabel: redactSecrets(step.selectedLabel) }),
  ...(step.url === undefined ? {} : { url: redactSecrets(step.url) }),
  ...(step.error === undefined ? {} : { error: redactSecrets(step.error) }),
  ...(step.snapshot === undefined ? {} : { snapshot: redactSnapshot(step.snapshot) }),
})

const formatBatchResult = (raw: BatchResponse, reveal: boolean): ToolResult => {
  const redactedObservation = reveal ? raw.observation : redactObservation(raw.observation)
  const redactedDialog = reveal ? raw.dialog : redactDialog(raw.dialog)
  const result: BatchResponse = reveal
    ? raw
    : {
        ...raw,
        ...(raw.error === undefined ? {} : { error: redactSecrets(raw.error) }),
        ...(raw.steps === undefined ? {} : { steps: raw.steps.map(redactStep) }),
        ...(redactedDialog === undefined ? {} : { dialog: redactedDialog }),
        ...(redactedObservation === undefined ? {} : { observation: redactedObservation }),
      }

  const lines: string[] = []
  const completed = result.completed ?? 0
  const total = result.total ?? result.steps?.length ?? 0
  if (result.ok) {
    lines.push(`Batch completed ${completed}/${total} step(s) on tab [${result.tabId ?? "?"}]`)
  } else {
    lines.push(
      `Batch failed at step ${result.failedIndex ?? completed}/${total} on tab [${result.tabId ?? "?"}]: ${result.error ?? "unknown error"}`,
    )
  }
  for (const step of result.steps ?? []) {
    const status = step.ok ? "ok" : "FAIL"
    const detail = step.error
      ? step.error
      : step.selectedLabel !== undefined
        ? `selected=${JSON.stringify(step.selectedLabel)}`
        : step.value !== undefined
          ? `value=${JSON.stringify(step.value)}`
          : step.key !== undefined
            ? step.key
            : step.url !== undefined
              ? step.url
              : step.target !== undefined
                ? step.target
                : step.count !== undefined
                  ? `${step.count} element(s)`
                  : step.scrollY !== undefined
                    ? `scrollY=${step.scrollY}`
                    : ""
    lines.push(`  [${step.index}] ${step.kind} ${status}${detail ? `: ${detail}` : ""}`)
    if (step.kind === "snapshot" && step.snapshot) {
      lines.push(formatSnapshot(step.snapshot))
    }
  }
  if (result.dialog) {
    lines.push(formatDialogLine(result.dialog))
  }

  const content: ToolContentPart[] = buildObservedContent(lines.join("\n"), result.observation)
  return {
    content,
    metadata: {
      result,
      ...(result.ok === false ? { error: result.error ?? "batch failed" } : {}),
    },
  }
}

export const batch = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly steps: readonly BatchStepInput[]
    readonly observe?: ObserveMode | undefined
    readonly dialog?: DialogActionInput | undefined
    readonly dialogPrompt?: string | undefined
    readonly timeoutMs?: number | undefined
    readonly reveal?: boolean | undefined
  },
): Promise<ToolResult> => {
  if (input.steps.length === 0) {
    return {
      content: [{ type: "text", text: "Cannot run batch: steps cannot be empty." }],
      metadata: { error: "steps cannot be empty" },
    }
  }
  if (input.steps.length > MAX_BATCH_STEPS) {
    const message = `batch step count ${input.steps.length} exceeds limit of ${MAX_BATCH_STEPS}`
    return {
      content: [{ type: "text", text: `Cannot run batch: ${message}` }],
      metadata: { error: message },
    }
  }
  const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS, MAX_BATCH_TIMEOUT_MS)
  try {
    const raw = await state.channel.request<BatchResponse>(
      "page.batch",
      {
        ...input,
        ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
        timeoutMs,
      },
      timeoutMs + 10_000,
    )
    return formatBatchResult(raw, input.reveal === true)
  } catch (error) {
    const message = describe(error)
    return {
      content: [{ type: "text", text: `Cannot run batch: ${message}` }],
      metadata: { error: message },
    }
  }
}

export const fill = async (
  state: ToolState,
  input: {
    readonly tabId?: number | undefined
    readonly fields: readonly FillFieldInput[]
    readonly submit?: boolean | BatchTargetInput | undefined
    readonly observe?: ObserveMode | undefined
    readonly dialog?: DialogActionInput | undefined
    readonly dialogPrompt?: string | undefined
    readonly timeoutMs?: number | undefined
    readonly reveal?: boolean | undefined
  },
): Promise<ToolResult> => {
  if (input.fields.length === 0) {
    return {
      content: [{ type: "text", text: "Cannot fill form: fields cannot be empty." }],
      metadata: { error: "fields cannot be empty" },
    }
  }
  const stepCount = input.fields.length + (input.submit ? 1 : 0)
  if (stepCount > MAX_BATCH_STEPS) {
    const message = `fill step count ${stepCount} exceeds limit of ${MAX_BATCH_STEPS}`
    return {
      content: [{ type: "text", text: `Cannot fill form: ${message}` }],
      metadata: { error: message },
    }
  }
  const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS, MAX_BATCH_TIMEOUT_MS)
  try {
    const raw = await state.channel.request<BatchResponse>(
      "page.fill",
      {
        ...input,
        ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
        timeoutMs,
      },
      timeoutMs + 10_000,
    )
    return formatBatchResult(raw, input.reveal === true)
  } catch (error) {
    const message = describe(error)
    return {
      content: [{ type: "text", text: `Cannot fill form: ${message}` }],
      metadata: { error: message },
    }
  }
}
