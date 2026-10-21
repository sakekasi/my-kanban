/**
 * Hand-drawn pencil outlines for the Claude column, ported from my-tldraw's
 * SketchyBadge: a jittery, slightly overshooting rough rectangle drawn twice.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

/** Deterministic PRNG so an outline keeps the same wobble across renders. */
function rng(seed: number): () => number {
  let s = seed * 9301 + 49297;
  return () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
}

/** Stable per-id seed so each outline wobbles differently but doesn't flicker. */
export function seedFromId(id: string): number {
  return Array.from(id).reduce(
    (h, ch) => (h * 31 + ch.charCodeAt(0)) % 100003,
    7,
  );
}

/** One rough rectangle: four wobbly edges whose ends overshoot the corners. */
function roughRect(
  seed: number,
  w: number,
  h: number,
  inset: number,
  jitter: number,
): string {
  const rand = rng(seed);
  const j = () => (rand() - 0.5) * jitter;
  const [l, t, r, b] = [inset, inset, w - inset, h - inset];
  const corners: [number, number][] = [
    [l, t],
    [r, t],
    [r, b],
    [l, b],
  ];
  return corners
    .map(([x1, y1], i) => {
      const [x2, y2] = corners[(i + 1) % 4];
      const [dx, dy] = [x2 - x1, y2 - y1];
      const len = Math.hypot(dx, dy) || 1;
      const [ux, uy] = [dx / len, dy / len];
      // Overshoot each end a little, and bow the middle off the straight line.
      const over = 2 + rand() * 3;
      const sx = x1 - ux * over + j();
      const sy = y1 - uy * over + j();
      const ex = x2 + ux * (over * 0.6) + j();
      const ey = y2 + uy * (over * 0.6) + j();
      const bow = (rand() - 0.5) * Math.min(4, len * 0.02 + jitter);
      const cx = (sx + ex) / 2 - uy * bow;
      const cy = (sy + ey) / 2 + ux * bow;
      const f = (n: number) => n.toFixed(1);
      return `M ${f(sx)} ${f(sy)} Q ${f(cx)} ${f(cy)} ${f(ex)} ${f(ey)}`;
    })
    .join(" ");
}

/**
 * Adds an absolutely positioned pencil outline to `el`, redrawn whenever it
 * resizes. `el` should be `position: relative`.
 */
export function addSketchyOutline(el: HTMLElement, seed: number): void {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.classList.add("my-kanban-sketchy-outline");
  svg.setAttribute("aria-hidden", "true");
  const strokes = [
    { cls: "my-kanban-sketchy-stroke", offset: 0, jitter: 2 },
    { cls: "my-kanban-sketchy-stroke is-second", offset: 17, jitter: 2.6 },
  ].map(({ cls, offset, jitter }) => {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("class", cls);
    svg.appendChild(path);
    return { path, offset, jitter };
  });
  el.prepend(svg);

  const draw = (w: number, h: number) => {
    if (w <= 0 || h <= 0) return;
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    strokes.forEach(({ path, offset, jitter }) =>
      path.setAttribute("d", roughRect(seed + offset, w, h, 3, jitter)),
    );
  };

  const observer = new ResizeObserver(() => {
    // Boards re-render by rebuilding the DOM, so drop observers of stale nodes.
    if (!el.isConnected) {
      observer.disconnect();
      return;
    }
    draw(el.offsetWidth, el.offsetHeight);
  });
  observer.observe(el);
}
