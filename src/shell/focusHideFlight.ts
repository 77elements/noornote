/**
 * The SV hide flight (v2, 2026-11-24) — pure eye candy on top of the
 * instant hide (docs/todos/hidden-objects.md). A fixed-position clone
 * of the circle rides down into the ED-b while the real hide flow runs
 * untouched beside it (optimistic, no coupling): the drawer opens
 * first, the clone waits for the freshly rendered compact chip to
 * settle, then flies FLIGHT_MS along a lob arc — leaving a comet trail
 * of fading dots — staying a full circle until the final stretch, where
 * it morphs into the flat chip shape and hands over: on the arrival
 * frame the real chip takes the impact with a squash-and-stretch
 * bounce (driver-triggered, same tick — flight and landing cannot
 * drift apart). Runs ONLY on the explicit eye-click — mass applies
 * (unhide-all, restore, FV flows) stay instant.
 *
 * Failure posture: every step degrades to the plain instant hide —
 * the worst case is an invisible flight, never a broken hide.
 *
 * Reduced motion (`prefers-reduced-motion`) skips everything — the
 * hide behaves exactly as before the flight existed.
 */

const FLIGHT_MS = 1500; // flight duration (user spec: 1–2 s)
const MORPH_AT = 0.75; // stay a full circle until here, then morph to chip
const SETTLE_CAP_MS = 900; // drawer slide (~250ms) + min-wait + frames
const TRAIL_EVERY_MS = 80; // one trail dot per tick along the arc
const TRAIL_FADE_MS = 600; // each dot lingers briefly, then fades out

/** The fresh compact chip stays invisible until the ball hands over. */
const PENDING_CLASS = 'focus-content-compact--flight-pending-v2';

/**
 * Animate the hide: clone `circle` (still in the grid at call time —
 * the clone carries the look before the caller's hideObject() removes
 * the original), let `openDrawer` bring the ED-b up, wait for the
 * compact chip `getChip` resolves to settle, fly, bounce, clean up.
 * Never throws, never blocks the hide.
 */
export function flyHideToEdb(
  circle: HTMLElement,
  openDrawer: () => boolean,
  getChip: () => HTMLElement | null
): void {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const source = circle.getBoundingClientRect();
  if (!source.width || !source.height) return;

  const clone = circle.cloneNode(true) as HTMLElement;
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
  // Safety net: whatever happens below (panel never appears, tab closed
  // mid-flight, unmount), the clone never outlives its budget.
  setTimeout(() => clone.remove(), SETTLE_CAP_MS + FLIGHT_MS + 300);

  const openDrawerHadToOpen = openDrawer();

  // If the drawer had to OPEN, its slide (~250ms) moves the chip — and in
  // the first frames after open() the transform has not visually started
  // yet, so naive two-identical-frames stability passes while the chip is
  // still at its pre-slide (off-screen) position: the flight would dive
  // below the viewport, invisible. The min-wait outlasts the slide, then
  // the stability check pins the settled rect.
  const minWait = openDrawerHadToOpen ? 380 : 0;

  const t0 = performance.now();
  let lastTop = Number.NaN;
  let lastLeft = Number.NaN;
  const waitForChip = (): void => {
    const chip = getChip();
    const elapsed = performance.now() - t0;
    if (!chip || !chip.isConnected) {
      if (elapsed > SETTLE_CAP_MS) {
        clone.remove(); // gear settings panel owns the drawer — no flight
      } else {
        requestAnimationFrame(waitForChip);
      }
      return;
    }
    const r = chip.getBoundingClientRect();
    if (!r.width) {
      requestAnimationFrame(waitForChip);
      return;
    }
    // The chip must not sit visible in the drawer while the ball is en
    // route — hide it until the arrival handover (with a safety reveal
    // on the same budget as the clone, so it can never stay hidden).
    if (!chip.classList.contains(PENDING_CLASS)) {
      chip.classList.add(PENDING_CLASS);
      setTimeout(
        () => chip.classList.remove(PENDING_CLASS),
        SETTLE_CAP_MS + FLIGHT_MS + 300
      );
    }
    const settled = r.top === lastTop && r.left === lastLeft;
    lastTop = r.top;
    lastLeft = r.left;
    if (elapsed >= minWait && settled) {
      startFlight(clone, chip, source);
      return;
    }
    if (elapsed > SETTLE_CAP_MS) {
      startFlight(clone, chip, source); // degrade gracefully, never stall
      return;
    }
    requestAnimationFrame(waitForChip);
  };
  requestAnimationFrame(waitForChip);
}

/**
 * The flight: a lob arc to the chip's center — full circle for most of
 * the ride, late morph to the flat chip shape (MORPH_AT, non-uniform
 * scale), comet trail marking the path, bounce on the arrival frame.
 * The target is tracked LIVE per frame — the drawer slide / panel
 * scroll may still move the chip mid-flight, the ball chases it to
 * wherever it really is.
 */
function startFlight(
  clone: HTMLElement,
  chip: HTMLElement,
  source: DOMRect
): void {
  if (!clone.isConnected) return;
  const target = chip.getBoundingClientRect();
  if (!target.width) {
    chip.classList.remove(PENDING_CLASS);
    clone.remove();
    return;
  }
  // If the slot sits below the panel's visible area (long hidden grid),
  // bring it into view first — the landing must be watchable.
  chip.scrollIntoView({ block: 'nearest' });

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
    // LIVE target: wherever the chip really is this frame.
    const tr = chip.getBoundingClientRect();
    const tcx = tr.left + tr.width / 2;
    const tcy = tr.top + tr.height / 2;
    // Lob: lift peaks mid-flight (4p(1-p)), sized by the distance so
    // short hops stay proportionate.
    const lift =
      Math.min(200, Math.abs(tcy - sourceCy) * 0.3 + 60) * 4 * p * (1 - p);
    const cx = sourceCx + (tcx - sourceCx) * e;
    const cy = sourceCy + (tcy - sourceCy) * e - lift;
    // Morph ONLY in the final stretch (user spec): full circle for most
    // of the ride, then squash into the chip's proportions just before
    // arriving — smoothstep for a soft morph start.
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
      // Handover ON arrival, same tick: the clone vanishes and the real
      // chip takes the impact with the squash-and-stretch bounce — no
      // gap, no delayed Flummi.
      clone.style.transform = `translate(${tcx - sourceCx}px, ${tcy - sourceCy}px) scale(${sx}, ${sy})`;
      clone.remove();
      chip.classList.remove(PENDING_CLASS); // reveal on the arrival frame
      bounceChip(chip);
    }
  };
  requestAnimationFrame(drive);
}

/** The Flummi: squash-and-stretch with two decaying hops on the real chip. */
function bounceChip(chip: HTMLElement): void {
  if (!chip.isConnected) return;
  chip.classList.add('focus-content-compact--landing-v2');
  const done = (e: Event): void => {
    if (e.target !== chip) return;
    chip.classList.remove('focus-content-compact--landing-v2');
    chip.removeEventListener('animationend', done);
  };
  chip.addEventListener('animationend', done);
}
