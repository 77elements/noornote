/**
 * Focus surface: Messages/DMs (v2).
 *
 * A FocusListDetailSurface wired to the messages domain: the cached list
 * is the classic MessagesView; clicking a conversation swaps the classic
 * ConversationView INSIDE the column — the classic SCC tab system does
 * not exist in the shell. The URL follows along (/messages ↔
 * /messages/:pubkey) without touching the Router's view mounting.
 */

import type { FocusDomainSurface } from './focusDomains';
import { FocusListDetailSurface } from './focusListDetailSurface';

export const messagesSurface = async (): Promise<FocusDomainSurface> => {
  const surface = new FocusListDetailSurface({
    navViewType: 'messages',
    listRoute: '/messages',
    detailRoute: pubkey => `/messages/${pubkey}`,
    createList: async () => {
      const { MessagesView } = await import('../components/views/MessagesView');
      return new MessagesView({
        onOpenConversation: pubkey => void surface.openDetail(pubkey),
      });
    },
    createDetail: async pubkey => {
      const { ConversationView } = await import(
        '../components/views/ConversationView'
      );
      return new ConversationView(pubkey, { onExit: () => surface.back() });
    },
    // The flat DM composer (New Message → /messages/new-message):
    // a param-less second detail in the same column; send/cancel return
    // to the conversation list via the surface's back action.
    secondary: {
      navViewType: 'new-message',
      route: '/messages/new-message',
      createDetail: async () => {
        const { NewMessageView } = await import(
          '../components/views/NewMessageView'
        );
        return new NewMessageView({ onClose: () => surface.back() });
      },
    },
  });
  return surface.asSurface();
};
