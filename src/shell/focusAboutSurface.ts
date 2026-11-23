/**
 * Focus surface: About object (v2).
 *
 * The classic AboutView as its own object: the circle click swaps the
 * static page into the focused column. The classic layer is display:none
 * under the shell (html.ui--focus), so the v1 Router route can never
 * render it visibly — the shell hosts it instead. Static content: no
 * seam views, no details, no settings panel (the gear action stays
 * hidden), no addon machinery.
 */

import type { FocusDomainSurface } from './focusDomains';

export const aboutSurface = async (): Promise<FocusDomainSurface> => {
  const { AboutView } = await import('../components/views/AboutView');
  const view = new AboutView();

  return {
    attach: slot => {
      slot.appendChild(view.getElement());
    },
    detach: () => view.getElement().remove(),
    view: {
      destroy(): void {
        view.destroy();
      },
    },
  };
};
