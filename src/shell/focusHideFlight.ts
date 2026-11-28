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
 * - Unhide all (drawer head link): the swarm — every chip clones before
 *   the grid tears down and all balls rise simultaneously to their
 *   slots, same engine, one start frame, lockstep easing.
 *
 * The freshly rendered target element stays invisible (PENDING_CLASS)
 * until the arrival frame — the flying ball IS the object en route —
 * then the real element takes the impact with the landing bounce,
 * driver-triggered in the same tick (flight and landing cannot drift
 * apart). Runs ONLY on the explicit single-object clicks and the
 * unhide-all link — other mass applies (restore, FV flows) stay instant.
 *
 * Failure posture: every step degrades to the plain instant path, and
 * every hidden target carries a safety reveal on the clone's time
 * budget — the worst case is an invisible flight, never a stuck state.
 *
 * Reduced motion (`prefers-reduced-motion`) skips everything, as does
 * the user's "Object animations" switch (SV, default on) in the OFF
 * position — same instant paths.
 */

import { isObjectAnimationsEnabled } from '../helpers/objectAnimationsSetting';

const FLIGHT_MS = 1500; // flight duration (user spec: 1–2 s)
const MORPH_AT = 0.75; // stay in source shape until here, then morph
const SETTLE_CAP_MS = 900; // drawer slide (~250ms) + min-wait + frames
const TRAIL_EVERY_MS = 80; // one trail dot per tick along the arc
const TRAIL_FADE_MS = 600; // each dot lingers briefly, then fades out
const DOT_CAP = 40; // live-dot budget — big swarms thin their trails out

const PENDING_CLASS = 'focus-fly-pending-v2'; // target invisible until handover
const LANDING_CLASS = 'focus-fly-landing-v2'; // the Flummi on arrival
const LANDING_MS = 650; // bounce base duration (matches the SCSS keyframes)
const BOUNCE_TEMPERATURE = 0.15; // ±15% bounce tempo — one circle springs
// back faster, another takes a tick longer
const JITTER = 0.04; // ±4% flight-time spread in the swarm — birds take
// off together but don't all land on the branch at the same instant
const START_SPREAD_MS = 150; // launch ripple: the flock leaves in quick
// succession, so arrivals (and their bounces) stagger up to ~200 ms

/** A flight in waiting: the cloned source and its captured geometry. */
interface PendingFlight {
  clone: HTMLElement;
  source: DOMRect;
  durationMs: number;
  startDelayMs: number;
}

/**
 * Shared instant-path gate for every flight entry: reduced motion OR the
 * user's "Object animations" switch (SV, default on) in the OFF position
 * skips the eye candy — the real hide/unhide flow runs untouched beside
 * it (same degrade as every failure).
 */
function shouldSkipFlight(): boolean {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return true;
  }
  return !isObjectAnimationsEnabled();
}

/**
 * Hide: the circle's ride into the ED-b. Clone `circle` (still in the
 * grid at call time — the clone carries the look before the caller's
 * hideObject() removes the original), let `openDrawer` bring the ED-b
 * up, wait for the compact chip `getChip` resolves to settle, fly,
 * bounce, clean up. Never throws, never blocks the hide.
 */
export function flyHideToEdb(
  circle: HTMLElement,
  openDrawer: () => boolean,
  getChip: () => HTMLElement | null,
  onLanded?: () => void
): void {
  flyCirclesToEdb([circle], openDrawer, () => getChip(), onLanded);
}

/**
 * Batch hide — the workspace switch's ride (focusObjectSets → stage):
 * every circle leaving the view clones (rect captured BEFORE the caller's
 * store update hides the originals), the drawer opens once for the whole
 * batch, then all balls descend in the same frame — swarm desync
 * (launch ripple + jitter) when more than one flies. `getChips` resolves
 * each circle's fresh compact chip aligned to the `circles` order.
 * Instant paths (reduced motion, nothing clonable) still fire onLanded.
 */
export function flyCirclesToEdb(
  circles: HTMLElement[],
  openDrawer: () => boolean,
  getChips: (index: number) => HTMLElement | null,
  onLanded?: () => void
): void {
  if (shouldSkipFlight()) {
    onLanded?.();
    return;
  }
  const flights: Array<{ flight: PendingFlight; circleIndex: number }> = [];
  circles.forEach((el, circleIndex) => {
    const source = el.getBoundingClientRect();
    if (!source.width || !source.height) return;
    const swarm = circles.length > 1;
    const durationMs = swarm
      ? FLIGHT_MS * (1 - JITTER + Math.random() * 2 * JITTER)
      : FLIGHT_MS;
    const startDelayMs = swarm ? Math.random() * START_SPREAD_MS : 0;
    flights.push({
      flight: {
        clone: makeClone(el, source),
        source,
        durationMs,
        startDelayMs,
      },
      circleIndex,
    });
  });
  if (flights.length === 0) {
    onLanded?.();
    return;
  }
  // If the drawer had to OPEN, its slide (~250ms) moves the chips — the
  // min-wait outlasts the slide before the stability check pins the
  // settled rects (see flyToTargets).
  const openDrawerHadToOpen = openDrawer();
  const minWait = openDrawerHadToOpen ? 380 : 0;
  flyToTargets(
    flights.map(f => f.flight),
    () => flights.map(f => getChips(f.circleIndex) ?? null),
    minWait,
    false,
    onLanded
  );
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
  getCircle: () => HTMLElement | null,
  onLanded?: () => void
): void {
  flyChipsToGrid([{ el: chip }], () => [getCircle()], true, onLanded);
}

/**
 * Unhide all: the swarm. Call BEFORE the store update tears the chips
 * down — every chip clones with its rect captured, then all balls rise
 * simultaneously (one start frame, lockstep easing) to their
 * re-rendered circles. `getCircles` resolves the targets aligned to the
 * `chips` order. Never throws, never blocks the unhide.
 */
export function flyChipsToGrid(
  chips: Array<{ el: HTMLElement }>,
  getCircles: () => Array<HTMLElement | null>,
  clearSlots: boolean,
  onLanded?: () => void
): void {
  if (shouldSkipFlight()) {
    onLanded?.();
    return;
  }
  // Clone every chip synchronously — after the caller's store update the
  // originals are gone, the clones carry the look.
  const flights: Array<{ flight: PendingFlight; chipIndex: number }> = [];
  chips.forEach(({ el }, chipIndex) => {
    const source = el.getBoundingClientRect();
    if (!source.width || !source.height) return;
    // Swarm: each ball gets a small random flight-time deviation plus a
    // random launch ripple — the flock leaves in quick succession, so
    // arrivals (and bounces) stagger. Single flights stay exact (nothing
    // to desync from).
    const swarm = chips.length > 1;
    const durationMs = swarm
      ? FLIGHT_MS * (1 - JITTER + Math.random() * 2 * JITTER)
      : FLIGHT_MS;
    const startDelayMs = swarm ? Math.random() * START_SPREAD_MS : 0;
    flights.push({
      flight: {
        clone: makeClone(el, source),
        source,
        durationMs,
        startDelayMs,
      },
      chipIndex,
    });
  });
  if (flights.length === 0) {
    onLanded?.();
    return;
  }
  flyToTargets(
    flights.map(f => f.flight),
    () => {
      const all = getCircles();
      return flights.map(f => all[f.chipIndex] ?? null);
    },
    0,
    // Single flight: clear the slot (below fold / behind the 300px
    // drawer) so the landing is watchable. The swarm scatters across the
    // whole grid — its slots cannot all be cleared, so no scrolling.
    clearSlots && flights.length === 1,
    onLanded
  );
}

/**
 * Shared engine: wait for the freshly rendered targets to settle (drawer
 * slide / grid reflow), then start every flight in the SAME frame — the
 * swarm rises in lockstep. Targets stay invisible (PENDING_CLASS) from
 * the frame they appear — with a safety reveal on the clone's budget, so
 * they can never stay hidden whatever stalls. Degrades gracefully at
 * SETTLE_CAP_MS: ready targets fly, missing ones are swept. Never stalls.
 */
function flyToTargets(
  flights: Array<PendingFlight>,
  getTargets: () => Array<HTMLElement | null>,
  minWait: number,
  clearSlots: boolean,
  onLanded?: () => void
): void {
  // Close-after-swarm: the last ball lands max(startDelay + duration)
  // after the launch frame; +150 ms lets the first bounce beat begin.
  const landSpanMs = flights.length
    ? Math.max(...flights.map(f => f.startDelayMs + f.durationMs))
    : 0;
  const scheduleClose = (extraMs: number): void => {
    if (onLanded) setTimeout(onLanded, extraMs);
  };
  const t0 = performance.now();
  let lastSig = '';
  const step = (): void => {
    const targets = getTargets();
    const elapsed = performance.now() - t0;
    const ready = (i: number): boolean => {
      const t = targets[i];
      return !!t && t.isConnected && t.getBoundingClientRect().width > 0;
    };
    if (!flights.every((_, i) => ready(i))) {
      if (elapsed > SETTLE_CAP_MS) {
        // Degrade: fly whatever materialized, sweep the rest.
        const flying: ActiveBall[] = [];
        flights.forEach((f, i) => {
          if (ready(i))
            flying.push(
              makeBall(
                f.clone,
                targets[i]!,
                f.source,
                f.durationMs,
                f.startDelayMs
              )
            );
          else f.clone.remove();
        });
        startFlights(flying, false);
        scheduleClose(landSpanMs + 150);
        return;
      }
      requestAnimationFrame(step);
      return;
    }
    // Hide every target until its ball arrives, then settle on the
    // combined signature (two identical frames across all targets).
    let sig = '';
    targets.forEach(t => {
      if (!t!.classList.contains(PENDING_CLASS)) {
        t!.classList.add(PENDING_CLASS);
        setTimeout(
          () => t!.classList.remove(PENDING_CLASS),
          SETTLE_CAP_MS + FLIGHT_MS + 300
        );
      }
      if (clearSlots) clearSlot(t!);
      const r = t!.getBoundingClientRect();
      sig += `${Math.round(r.top)},${Math.round(r.left)};`;
    });
    const settled = sig === lastSig;
    lastSig = sig;
    if ((elapsed >= minWait && settled) || elapsed > SETTLE_CAP_MS) {
      startFlights(
        flights.map((f, i) =>
          makeBall(f.clone, targets[i]!, f.source, f.durationMs, f.startDelayMs)
        ),
        false
      );
      scheduleClose(landSpanMs + 150);
      return;
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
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

/** Bring a landing slot into the visible area above the open drawer. */
function clearSlot(target: HTMLElement): void {
  target.scrollIntoView({ block: 'nearest' });
  const r = target.getBoundingClientRect();
  const clearBottom = window.innerHeight - 340;
  if (r.bottom > clearBottom) {
    window.scrollBy({ top: r.bottom - clearBottom });
  }
}

/** One ball in flight: the clone, its captured geometry, the launch
 * frame and the cached arc position the shared trail spawner reads
 * (zero layout reads). */
interface ActiveBall {
  clone: HTMLElement;
  target: HTMLElement;
  source: DOMRect;
  durationMs: number;
  /** Launch frame: performance.now() + the swarm's start ripple. */
  t0: number;
  done: boolean;
  /** Source center (flight origin) + cached live arc center/width. */
  scx: number;
  scy: number;
  cx: number;
  cy: number;
  w: number;
}

/** Bundle a pending flight into an ActiveBall — the t0 stamps the ONE
 * shared launch frame (the swarm rises in lockstep, ripple included). */
function makeBall(
  clone: HTMLElement,
  target: HTMLElement,
  source: DOMRect,
  durationMs: number,
  startDelayMs: number
): ActiveBall {
  const cx = source.left + source.width / 2;
  const cy = source.top + source.height / 2;
  return {
    clone,
    target,
    source,
    durationMs,
    t0: performance.now() + startDelayMs,
    done: false,
    scx: cx,
    scy: cy,
    cx,
    cy,
    w: source.width,
  };
}

/**
 * The flight engine — ONE rAF driver for the whole swarm (was: one loop
 * per ball; N interleaved read/write loops thrashed the layout engine
 * and phones dropped frames). Batch order per frame: read every active
 * target's rect FIRST, then write every clone's transform — no
 * read-after-write thrashing between the balls. The lob/morph/wobble
 * math, the live-target chase and the swarm desync (jitter, launch
 * ripple, bounce temperature) are unchanged — only who computes the
 * frames moved.
 * One shared trail container + one spawner for the whole swarm: dots
 * spawn from the driver's cached positions (no gBCR), the rate adapts
 * to the ball count and DOT_CAP bounds the paint budget.
 */
function startFlights(balls: ActiveBall[], scrollTargets: boolean): void {
  if (balls.length === 0) return;
  if (scrollTargets) {
    // Slots below the panel's visible area (long hidden grid) come into
    // view first — the landing must be watchable.
    balls.forEach(b => b.target.scrollIntoView({ block: 'nearest' }));
  }
  const trail = document.createElement('div');
  trail.className = 'focus-fly-trail-v2';
  document.body.appendChild(trail);
  const spawnEvery = TRAIL_EVERY_MS * (balls.length > 4 ? 2 : 1);
  let dots = 0;
  const spawner = setInterval(() => {
    const now = performance.now();
    for (const b of balls) {
      if (b.done || now < b.t0 || dots >= DOT_CAP) continue;
      // Big swarms thin their trails out (half rate per ball).
      if (balls.length > 4 && Math.random() > 0.5) continue;
      const size = Math.max(10, Math.min(26, b.w * 0.22));
      const dot = document.createElement('div');
      dot.className = 'focus-fly-trail-dot-v2';
      dot.style.left = `${b.cx - size / 2}px`;
      dot.style.top = `${b.cy - size / 2}px`;
      dot.style.width = `${size}px`;
      dot.style.height = `${size}px`;
      trail.appendChild(dot);
      dots++;
      dot
        .animate(
          [
            { opacity: 0.55, transform: 'scale(1)' },
            { opacity: 0, transform: 'scale(0.3)' },
          ],
          { duration: TRAIL_FADE_MS, fill: 'forwards', easing: 'ease-out' }
        )
        .finished.then(() => {
          dot.remove();
          dots--;
        })
        .catch(() => {
          dot.remove();
          dots--;
        });
    }
  }, spawnEvery);
  // The spawner must never outlive the flights by more than the last
  // dots' fade — independent of how the driver below ends.
  setTimeout(
    () => {
      clearInterval(spawner);
      trail.remove();
    },
    SETTLE_CAP_MS + FLIGHT_MS + TRAIL_FADE_MS + 300
  );

  const easeInOut = (p: number): number =>
    p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
  const drive = (): void => {
    const now = performance.now();
    // READ phase: the LIVE target rects (drawer slide / grid reflow may
    // still move them mid-flight — the ball chases wherever the real
    // element really is).
    const rects = balls.map(b =>
      b.done ? null : b.target.getBoundingClientRect()
    );
    // WRITE phase: transforms + arrival handovers.
    let pending = false;
    balls.forEach((b, i) => {
      if (b.done) return;
      if (!b.clone.isConnected) {
        b.done = true;
        return;
      }
      const tr = rects[i]!;
      if (!tr.width) {
        // Target never materialized: safety reveal + sweep the ball.
        b.target.classList.remove(PENDING_CLASS);
        b.clone.remove();
        b.done = true;
        return;
      }
      const p = Math.min(1, Math.max(0, (now - b.t0) / b.durationMs));
      if (p <= 0) {
        pending = true; // still waiting in the launch ripple
        return;
      }
      const e = easeInOut(p);
      // Lob: lift peaks mid-flight (4p(1-p)), sized by the distance so
      // short hops stay proportionate.
      const lift =
        Math.min(200, Math.abs(tr.top + tr.height / 2 - b.scy) * 0.3 + 60) *
        4 *
        p *
        (1 - p);
      const cx = b.scx + (tr.left + tr.width / 2 - b.scx) * e;
      const cy = b.scy + (tr.top + tr.height / 2 - b.scy) * e - lift;
      // Morph ONLY in the final stretch (user spec): the clone keeps its
      // source shape for most of the ride, then stretches into the
      // target's proportions just before arriving — smoothstep for a
      // soft morph start.
      const m = p <= MORPH_AT ? 0 : (p - MORPH_AT) / (1 - MORPH_AT);
      const mm = m * m * (3 - 2 * m);
      const sx =
        (b.source.width + (tr.width - b.source.width) * mm) / b.source.width;
      const sy =
        (b.source.height + (tr.height - b.source.height) * mm) /
        b.source.height;
      const rot = Math.sin(p * Math.PI) * -6; // gentle wobble, 0 at ends
      b.clone.style.transform = `translate(${cx - b.scx}px, ${cy - b.scy}px) scale(${sx}, ${sy}) rotate(${rot}deg)`;
      b.cx = cx;
      b.cy = cy;
      b.w = b.source.width * sx;
      if (p < 1) {
        pending = true;
        return;
      }
      // Handover ON arrival, same tick: the clone vanishes, the real
      // element is revealed and takes the impact with the landing
      // bounce — no gap, no delayed Flummi.
      b.clone.style.transform = `translate(${tr.left + tr.width / 2 - b.scx}px, ${tr.top + tr.height / 2 - b.scy}px) scale(${sx}, ${sy})`;
      b.clone.remove();
      b.target.classList.remove(PENDING_CLASS); // reveal on arrival frame
      bounce(b.target);
      b.done = true;
    });
    if (pending) requestAnimationFrame(drive);
  };
  requestAnimationFrame(drive);
}

/** The Flummi: squash-and-stretch with two decaying hops on the real
 * element — each landing at its own tempo (inline duration overrides
 * the class default, cleared on animationend so nothing lingers). */
function bounce(el: HTMLElement): void {
  if (!el.isConnected) return;
  el.style.animationDuration = `${Math.round(
    LANDING_MS *
      (1 - BOUNCE_TEMPERATURE + Math.random() * 2 * BOUNCE_TEMPERATURE)
  )}ms`;
  el.classList.add(LANDING_CLASS);
  const done = (e: Event): void => {
    if (e.target !== el) return;
    el.classList.remove(LANDING_CLASS);
    el.style.removeProperty('animation-duration');
    el.removeEventListener('animationend', done);
  };
  el.addEventListener('animationend', done);
}
