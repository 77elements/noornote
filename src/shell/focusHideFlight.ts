/**
 * The v2 hide/unhide flights (2026-11-24) — pure eye candy on top of the
 * instant hide/unhide flows (docs/todos/hidden-objects.md). A fixed-
 * position clone rides between the grid and the ED-b while the real
 * flow runs untouched beside it (optimistic, no coupling):
 *
 * - Hide (eye click on the SV circle): the drawer opens first, the
 *   clone waits for the fresh compact chip, then flies FLIGHT_MS down
 *   to its slot — full circle until the final stretch, late morph into
 *   the flat chip shape, comet trail, squash-and-stretch landing.
 * - Unhide (Unhide click on a drawer chip): the mirror image — the
 *   clone rides UP to the re-rendered circle's grid slot and morphs
 *   back into the full circle on arrival.
 *
 * The freshly rendered target element stays invisible (PENDING_CLASS)
 * until the arrival frame — the flying ball IS the object en route —
 * then the real element takes the impact with the landing bounce,
 * driver-triggered in the same tick (flight and landing cannot drift
 * apart). Runs ONLY on the explicit single-object clicks — mass applies
 * (unhide-all, restore, FV flows) stay instant.
 *
 * Failure posture: every step degrades to the plain instant path, and
 * every hidden target carries a safety reveal on the clone's time
 * budget — the worst case is an invisible flight, never a stuck state.
 *
 * Reduced motion (`prefers-reduced-motion`) skips everything.
 */

const FLIGHT_MS = 1500; // flight duration (user spec: 1–2 s)
const MORPH_AT = 0.75; // stay in source shape until here, then morph
const SETTLE_CAP_MS = 900; // drawer slide (~250ms) + min-wait + frames
const TRAIL_EVERY_MS = 80; // one trail dot per tick along the arc
const TRAIL_FADE_MS = 600; // each dot lingers briefly, then fades out

const PENDING_CLASS = 'focus-fly-pending-v2'; // target invisible until handover
const LANDING_CLASS = 'focus-fly-landing-v2'; // the Flummi on arrival

/**
 * Hide: the circle's ride into the ED-b. Clone `circle` (still in the
 * grid at call time — the clone carries the look before the caller's
 * hideObject() removes the original), let `openDrawer` bring the ED-b
 * up, wait for the compact chip `getChip` resolves to settle, fly,
 * bounce, clean up. Returns whether the drawer had to open. Never
 * throws, never blocks the hide.
 */
export function flyHideToEdb(
  circle: HTMLElement,
  openDrawer: () => boolean,
  getChip: () => HTMLElement | null
): void {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const source = circle.getBoundingClientRect();
  if (!source.width || !source.height) return;

  const clone = makeClone(circle, source);
  const openDrawerHadToOpen = openDrawer();

  // If the drawer had to OPEN, its slide (~250ms) moves the chip — and in
  // the first frames after open() the transform has not visually started
  // yet, so naive two-identical-frames stability passes while the chip is
  // still at its pre-slide (off-screen) position: the flight would dive
  // below the viewport, invisible. The min-wait outlasts the slide, then
  // the stability check pins the settled rect.
  const minWait = openDrawerHadToOpen ? 380 : 0;

  settleAndFly(clone, source, getChip, minWait, () => {});
}

/**
 * Unhide: the chip's ride back up into the grid. Call BEFORE
 * unhideObject() tears the chip down — the clone carries the look. The
 * ball waits for the re-rendered circle `getCircle` resolves to settle
 * (the drawer is already open — no slide), then flies up and morphs
 * back into the full circle on arrival. Never throws, never blocks.
 */
export function flyUnhideToGrid(
  chip: HTMLElement,
  getCircle: () => HTMLElement | null
): void {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const source = chip.getBoundingClientRect();
  if (!source.width || !source.height) return;

  const clone = makeClone(chip, source);
  settleAndFly(clone, source, getCircle, 0, circle => {
    // The grid slot may sit below the fold or behind the 300px drawer —
    // clear both so the landing is watchable.
    circle.scrollIntoView({ block: 'nearest' });
    const r = circle.getBoundingClientRect();
    const clearBottom = window.innerHeight - 340;
    if (r.bottom > clearBottom) {
      window.scrollBy({ top: r.bottom - clearBottom });
    }
  });
}

/** Fixed-position clone at `source`, geometry set inline (see SCSS). */
function makeClone(el: HTMLElement, source: DOMRect): HTMLElement {
  const clone = el.cloneNode(true) as HTMLElement;
  clone.classList.add('focus-fly-v2');
  clone.setAttribute('aria-hidden', 'true');
  clone
    .querySelectorAll('button')
    .forEach(b => ((b as HTMLButtonElement).disabled = true));
  clone.style.left = `${source.left}px`;
  clone.style.top = `${source.top}px`;
  clone.style.width = `${source.width}px`;
  clone.style.height = `${source.height}px`;
  document.body.appendChild(clone);
  // Safety net: whatever happens below (target never appears, drawer
  // closed mid-flight, unmount), the clone never outlives its budget.
  setTimeout(() => clone.remove(), SETTLE_CAP_MS + FLIGHT_MS + 300);
  return clone;
}

/**
 * Wait for the freshly rendered target to settle (drawer slide / grid
 * reflow), then fly. The target stays invisible (PENDING_CLASS) from
 * the frame it appears — with a safety reveal on the clone's budget,
 * so it can never stay hidden whatever stalls. Degrades gracefully at
 * SETTLE_CAP_MS — never stalls.
 */
function settleAndFly(
  clone: HTMLElement,
  source: DOMRect,
  getTarget: () => HTMLElement | null,
  minWait: number,
  onFound: (el: HTMLElement) => void
): void {
  const t0 = performance.now();
  let lastTop = Number.NaN;
  let lastLeft = Number.NaN;
  const step = (): void => {
    const target = getTarget();
    const elapsed = performance.now() - t0;
    if (!target || !target.isConnected) {
      if (elapsed > SETTLE_CAP_MS) {
        clone.remove(); // target never appeared — plain path already ran
      } else {
        requestAnimationFrame(step);
      }
      return;
    }
    const r = target.getBoundingClientRect();
    if (!r.width) {
      requestAnimationFrame(step);
      return;
    }
    if (!target.classList.contains(PENDING_CLASS)) {
      target.classList.add(PENDING_CLASS);
      setTimeout(
        () => target.classList.remove(PENDING_CLASS),
        SETTLE_CAP_MS + FLIGHT_MS + 300
      );
      onFound(target);
    }
    const settled = r.top === lastTop && r.left === lastLeft;
    lastTop = r.top;
    lastLeft = r.left;
    if (elapsed >= minWait && settled) {
      startFlight(clone, target, source);
      return;
    }
    if (elapsed > SETTLE_CAP_MS) {
      startFlight(clone, target, source); // degrade gracefully, never stall
      return;
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/**
 * The flight: a lob arc between source and target — full source shape
 * for most of the ride, late morph into the target's proportions
 * (MORPH_AT, non-uniform scale), comet trail marking the path, reveal
 * + bounce on the arrival frame. Works in both directions: the clone
 * always starts as the source's shape and grows/squashes into the
 * target's. The target is tracked LIVE per frame — the drawer slide /
 * grid reflow may still move it mid-flight, the ball chases it to
 * wherever it really is.
 */
function startFlight(
  clone: HTMLElement,
  target: HTMLElement,
  source: DOMRect
): void {
  if (!clone.isConnected) return;
  const first = target.getBoundingClientRect();
  if (!first.width) {
    target.classList.remove(PENDING_CLASS);
    clone.remove();
    return;
  }
  // If the slot sits below the panel's visible area (long hidden grid),
  // bring it into view first — the landing must be watchable.
  target.scrollIntoView({ block: 'nearest' });

  // The comet trail: one container catches every dot — one removal
  // sweeps them all. Dots sample the clone's live position (gBCR
  // reflects the running transform), each lingers, shrinks, fades.
  const trail = document.createElement('div');
  trail.className = 'focus-fly-trail-v2';
  document.body.appendChild(trail);
  const spawner = setInterval(() => {
    if (!clone.isConnected) return;
    const r = clone.getBoundingClientRect();
    const dot = document.createElement('div');
    dot.className = 'focus-fly-trail-dot-v2';
    const size = Math.max(10, Math.min(26, r.width * 0.22));
    dot.style.left = `${r.left + r.width / 2 - size / 2}px`;
    dot.style.top = `${r.top + r.height / 2 - size / 2}px`;
    dot.style.width = `${size}px`;
    dot.style.height = `${size}px`;
    trail.appendChild(dot);
    dot
      .animate(
        [
          { opacity: 0.55, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(0.3)' },
        ],
        { duration: TRAIL_FADE_MS, fill: 'forwards', easing: 'ease-out' }
      )
      .finished.then(() => dot.remove())
      .catch(() => dot.remove());
  }, TRAIL_EVERY_MS);
  const cleanupTrail = (): void => {
    clearInterval(spawner);
    trail.remove();
  };
  // The spawner must never outlive the flight by more than the last
  // dots' fade — independent of how the driver below ends.
  setTimeout(cleanupTrail, SETTLE_CAP_MS + FLIGHT_MS + TRAIL_FADE_MS + 300);

  const sourceCx = source.left + source.width / 2;
  const sourceCy = source.top + source.height / 2;
  const easeInOut = (p: number): number =>
    p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
  const t0 = performance.now();
  const drive = (): void => {
    if (!clone.isConnected) return;
    const p = Math.min(1, (performance.now() - t0) / FLIGHT_MS);
    const e = easeInOut(p);
    // LIVE target: wherever the real element really is this frame.
    const tr = target.getBoundingClientRect();
    const tcx = tr.left + tr.width / 2;
    const tcy = tr.top + tr.height / 2;
    // Lob: lift peaks mid-flight (4p(1-p)), sized by the distance so
    // short hops stay proportionate.
    const lift =
      Math.min(200, Math.abs(tcy - sourceCy) * 0.3 + 60) * 4 * p * (1 - p);
    const cx = sourceCx + (tcx - sourceCx) * e;
    const cy = sourceCy + (tcy - sourceCy) * e - lift;
    // Morph ONLY in the final stretch (user spec): the clone keeps its
    // source shape for most of the ride, then stretches into the
    // target's proportions just before arriving — smoothstep for a soft
    // morph start.
    const m = p <= MORPH_AT ? 0 : (p - MORPH_AT) / (1 - MORPH_AT);
    const mm = m * m * (3 - 2 * m);
    const sx = (source.width + (tr.width - source.width) * mm) / source.width;
    const sy =
      (source.height + (tr.height - source.height) * mm) / source.height;
    const rot = Math.sin(p * Math.PI) * -6; // gentle wobble, 0 at both ends
    clone.style.transform = `translate(${cx - sourceCx}px, ${cy - sourceCy}px) scale(${sx}, ${sy}) rotate(${rot}deg)`;
    if (p < 1) {
      requestAnimationFrame(drive);
    } else {
      // Handover ON arrival, same tick: the clone vanishes, the real
      // element is revealed and takes the impact with the landing
      // bounce — no gap, no delayed Flummi.
      clone.style.transform = `translate(${tcx - sourceCx}px, ${tcy - sourceCy}px) scale(${sx}, ${sy})`;
      clone.remove();
      target.classList.remove(PENDING_CLASS); // reveal on the arrival frame
      bounce(target);
    }
  };
  requestAnimationFrame(drive);
}

/** The Flummi: squash-and-stretch with two decaying hops on the real element. */
function bounce(el: HTMLElement): void {
  if (!el.isConnected) return;
  el.classList.add(LANDING_CLASS);
  const done = (e: Event): void => {
    if (e.target !== el) return;
    el.classList.remove(LANDING_CLASS);
    el.removeEventListener('animationend', done);
  };
  el.addEventListener('animationend', done);
}
