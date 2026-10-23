/** What the panels render. Live state and the dev fixtures both produce this shape; nothing here depends on how it was made. */
export type Tier = 0 | 1 | 2 | 3

export interface TrayView {
  label: string
  status: string
}

export interface CommandView {
  placeholder: string
  /** Set while the active task asks the user a question: the next submit answers it instead of starting a task. */
  question?: string | null
  /** ADR-0013: set while a task is under way; the user may add a note to it instead of starting a new task. */
  steerTaskId?: string | null
}

export interface StepView {
  id: string
  title: string
  state: string
  /** A line of plain text under the step, such as the answer under "Finished". */
  detail?: string
}

export interface TaintSourceView {
  id: string
  source: string
  label: string
}

export interface ConfirmItem {
  nodeId: string
  capabilityId: string
  tier: Tier
  targets: string[]
  readback: string
  taintSources: TaintSourceView[]
  escalations: string[]
}

export interface GraphRow {
  nodeId: string
  capabilityId: string
  tier: Tier
  targets: string[]
  confirmation: 'auto' | 'notify' | 'confirm'
}

export interface ConfirmView {
  taskId: string
  title: string
  tier: Tier
  /** The whole plan, so the user sees every step and tier, not only the ones that ask. */
  graph: GraphRow[]
  /** Nodes waiting for an approval. */
  items: ConfirmItem[]
}

/** Mirrors the executor's HumanWaitEvent. */
export interface TakeoverView {
  taskId: string
  nodeId: string
  reason: 'otp' | 'captcha' | 'hardware_key' | 'login' | 'other'
  detail: string
  resumeLabel: string
  cancelLabel: string
}

export interface ShellView {
  tray: TrayView
  command: CommandView
  timeline: StepView[]
  confirm: ConfirmView | null
  takeover: TakeoverView | null
  /** A failed call, shown instead of swallowed. */
  notice?: string | null
}

/** The sheet approves with a click or a key press. `voice` is not representable here on purpose. */
export type SheetApproval = 'click' | 'key'

export interface ShellActions {
  /** `source` is where the text came from; dictation passes `voice`. The promise settles when the call returns. */
  submit(text: string, source?: 'text' | 'voice'): void | Promise<void>
  confirm(input: { taskId: string; nodeIds: string[]; taintIds: string[]; method: SheetApproval }): void
  reject(taskId: string): void
  resumeHuman(taskId: string, nodeId: string): void
  cancel(taskId: string): void
  /** ADR-0013: add a note to a running task; its next follow-up round plans with it. */
  steer?(taskId: string, text: string): void
  /** Write-only: the daemon stores the key in the OS credential store and never returns it. */
  setApiKey?(key: string): void
}
