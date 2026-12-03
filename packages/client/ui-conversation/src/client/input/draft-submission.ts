/** Browser-tab ownership for a draft whose prompt receipt has not arrived. */
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { InputSubmitMode } from '../contract/composer-submission.ts'
import type { DraftSnapshot } from '../contract/draft-editor.ts'
import type { DraftAttachmentId } from '../contract/input.ts'
import { parseStoredDraft } from '../draft.ts'

/** One composer admission, retired after a definitive outcome. */
export interface DraftSubmission {
  readonly requestId: SessionRequestId
  readonly text: string
  readonly mode: InputSubmitMode
  readonly retire: () => void
}

interface PendingDraft {
  readonly requestId: SessionRequestId
  readonly text: string
  readonly mode: InputSubmitMode
  readonly draft: DraftSnapshot
  readonly attachments: readonly DraftAttachmentId[]
}

export class DraftSubmissionState {
  private readonly key: string
  private pending: PendingDraft | undefined

  constructor(sessionId: SessionId) {
    this.key = `dsh.conversation.pending.${sessionId}`
    try {
      const raw = sessionStorage.getItem(this.key)
      if (raw === null) return
      const value: unknown = JSON.parse(raw)
      if (typeof value !== 'object' || value === null || !('requestId' in value) || !('draft' in value)) return
      if (typeof value.requestId !== 'string' || value.requestId === '' || !('text' in value) || typeof value.text !== 'string'
        || !('mode' in value) || (value.mode !== 'queue' && value.mode !== 'steer')) return
      const draft = parseStoredDraft(value.draft)
      if (draft !== undefined) this.pending = {
        requestId: value.requestId as SessionRequestId, text: value.text, mode: value.mode, draft, attachments: [],
      }
    } catch {
      // Storage can be disabled. The live shell still owns retries.
    }
  }

  get draft(): DraftSnapshot | undefined { return this.pending?.draft }

  update(draft: DraftSnapshot, attachments: readonly DraftAttachmentId[]): void {
    const pending = this.pending
    if (pending === undefined) return
    if (JSON.stringify(parseStoredDraft(draft)) !== JSON.stringify(parseStoredDraft(pending.draft))
      || attachments.length !== pending.attachments.length
      || attachments.some((id, offset) => id !== pending.attachments[offset])) this.retire(pending)
  }

  begin(draft: DraftSnapshot, attachments: readonly DraftAttachmentId[], text: string, mode: InputSubmitMode): DraftSubmission {
    this.update(draft, attachments)
    const pending = this.pending ?? {
      requestId: randomUUID() as SessionRequestId, draft, attachments: [...attachments], text, mode,
    }
    this.pending = pending
    if (attachments.length === 0) {
      try {
        sessionStorage.setItem(this.key, JSON.stringify(pending))
      } catch {
        // A live retry still uses the same identity.
      }
    }
    return { requestId: pending.requestId, text: pending.text, mode: pending.mode, retire: () => { this.retire(pending) } }
  }

  private retire(pending: PendingDraft): void {
    if (this.pending !== pending) return
    this.pending = undefined
    try {
      sessionStorage.removeItem(this.key)
    } catch {
      // Disabled storage has no record to retire.
    }
  }
}
