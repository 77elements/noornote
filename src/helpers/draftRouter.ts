/**
 * Reopen a draft in the appropriate composer, prefilled with its content.
 * Reply drafts open the reply composer (flat view in v2, ReplyModal in
 * v1); note drafts open the note composer (flat view in v2, modal in v1).
 */

import type { NoteDraft } from '../services/NoteDraftService';
import { openNoteComposer, openReplyComposer } from './composerHandoff';

export function openDraftInComposer(draft: NoteDraft): void {
  if (draft.type === 'reply' && draft.parentEventId) {
    openReplyComposer(draft.parentEventId, undefined, draft.content);
  } else {
    openNoteComposer({ initialContent: draft.content });
  }
}
