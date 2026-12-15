import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import type { ChannelRouter } from '@/channels/router'
import type { AdapterId } from '@/channels/schema'

export type ChannelDisengageOrigin = {
  adapter: AdapterId
  workspace: string
  chat: string
  thread: string | null
}

export type CreateChannelDisengageToolOptions = {
  router: ChannelRouter
  origin: ChannelDisengageOrigin
}

export type ChannelDisengageDetails = {
  ok: boolean
  cleared: number
}

// `channel_disengage` drops the "we're mid-conversation" sticky credits for the
// current channel/thread. Stickiness force-engages the bot on a participant's
// follow-up even without an @mention, and every reply re-grants a fresh credit —
// so in a busy group the bot keeps answering turn after turn, even after a human
// or peer bot asks it to stop. Calling this returns the bot to strict
// mention/reply/dm engagement for this conversation (plus the engagement
// classifier's upgrades, when that is on) until someone addresses it again. Use it as a clean exit when you've been told to back off or when you
// notice you're stuck in a redundant back-and-forth.
export function createChannelDisengageTool({ router, origin }: CreateChannelDisengageToolOptions) {
  return defineTool({
    name: 'channel_disengage',
    label: 'Channel Disengage',
    description:
      'Drop auto-engagement here when asked to stop replying or to leave a redundant loop. Never for a pause in work. If acknowledging, call `channel_reply` with `continue_after_reply: true` first, then disengage. ' +
      'Sends nothing and affects only this conversation: follow-ups stop waking you automatically. A message that still wakes you here is yours to judge, mentioned or not. Use `skip_response` to stay silent this turn too.',
    parameters: Type.Object({}),

    async execute() {
      const result = router.clearSticky({
        adapter: origin.adapter,
        workspace: origin.workspace,
        chat: origin.chat,
        thread: origin.thread,
      })
      const details: ChannelDisengageDetails = { ok: true, cleared: result.cleared }
      const summary =
        result.cleared > 0
          ? `Disengaged from this conversation (${result.cleared} active engagement${result.cleared === 1 ? '' : 's'} dropped). Follow-ups here no longer wake you automatically.`
          : 'You were not auto-engaged in this conversation; nothing to drop. Follow-ups here already do not wake you automatically.'
      return {
        content: [{ type: 'text' as const, text: summary }],
        details,
      }
    },
  })
}
