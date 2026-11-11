import { Notice, TFile } from "obsidian";
import type { KanbanView } from "../kanban-view";
import { captureWindow, cropPng } from "./screenshot";
import type { FeedbackStore } from "./store";
import { Box, FeedbackAnchor, FeedbackSnapshot, Stroke } from "./types";

/** Drags shorter than this are clicks. */
const DRAG_THRESHOLD = 6;

const SVG_NS = "http://www.w3.org/2000/svg";
const PENCIL_COLOR = "#d97757";

type Tool = "select" | "pencil";

const HINTS: Record<Tool, string> = {
  select: "Click a card, column or control (or drag a box) to comment",
  pencil: "Draw on the board, then press Comment (or Enter)",
};

interface Target {
  anchor: FeedbackAnchor;
  element?: HTMLElement;
}

/**
 * Feedback mode for one board: hover highlights a card, column or any other
 * piece of UI; click it (or drag a box) to write a comment. Each comment
 * becomes a #claude card in the board's Claude column.
 */
export class FeedbackOverlay {
  private overlayEl: HTMLElement | null = null;
  private highlightEl: HTMLElement | null = null;
  private popoverEl: HTMLElement | null = null;
  private dragStart: { x: number; y: number } | null = null;
  private bannerEl: HTMLElement | null = null;
  /** Submits the open popover; ⌘↵ is handled at the window so Obsidian can't swallow it. */
  private sendPopover: (() => void) | null = null;
  private drawingEl: SVGSVGElement | null = null;
  private tool: Tool = "select";
  private strokes: Stroke[] = [];
  private activeStroke: { points: Stroke; line: SVGPolylineElement } | null =
    null;

  /** Focused board element on enter (e.g. a new-card textarea). */
  private restoreFocusEl: HTMLElement | null = null;

  constructor(
    private view: KanbanView,
    private store: FeedbackStore,
  ) {}

  get active(): boolean {
    return this.overlayEl !== null;
  }

  toggle(): void {
    if (this.active) this.exit();
    else this.enter();
  }

  enter(): void {
    if (this.active) return;
    const container = this.view.containerEl;
    const focused = document.activeElement;
    this.restoreFocusEl =
      focused instanceof HTMLElement && container.contains(focused)
        ? focused
        : null;
    container.addClass("my-kanban-feedback-host");
    const overlayEl = container.createDiv({ cls: "my-kanban-feedback-overlay" });
    const drawingEl = document.createElementNS(SVG_NS, "svg");
    drawingEl.addClass("my-kanban-feedback-drawing");
    overlayEl.appendChild(drawingEl);
    this.drawingEl = drawingEl;
    this.highlightEl = overlayEl.createDiv({
      cls: "my-kanban-feedback-highlight",
    });
    this.bannerEl = overlayEl.createDiv({ cls: "my-kanban-feedback-banner" });
    ["pointerdown", "pointerup", "pointermove"].forEach((type) =>
      this.bannerEl?.addEventListener(type, (e) => e.stopPropagation()),
    );
    this.overlayEl = overlayEl;
    this.tool = "select";
    this.strokes = [];
    this.renderBanner();

    overlayEl.addEventListener("pointermove", this.onPointerMove);
    overlayEl.addEventListener("pointerdown", this.onPointerDown);
    overlayEl.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("keydown", this.onKeyDown, true);
  }

  exit(): void {
    if (!this.overlayEl) return;
    // Render while still frozen so removing the old editor's textarea can't
    // fire a committing blur; the editor is re-opened with its text.
    this.view.flushDeferredRender();
    window.removeEventListener("keydown", this.onKeyDown, true);
    this.overlayEl.remove();
    this.overlayEl = null;
    this.highlightEl = null;
    this.popoverEl = null;
    this.sendPopover = null;
    this.bannerEl = null;
    this.drawingEl = null;
    this.strokes = [];
    this.activeStroke = null;
    this.view.containerEl.removeClass("my-kanban-feedback-host");
    const restore = this.restoreFocusEl;
    this.restoreFocusEl = null;
    if (restore?.isConnected) restore.focus();
  }

  /** Tool switcher, hint and (with strokes drawn) the pencil's actions. */
  private renderBanner(): void {
    const banner = this.bannerEl;
    if (!banner) return;
    banner.empty();

    const tools = banner.createDiv({ cls: "my-kanban-feedback-tools" });
    const tool = (id: Tool, text: string) => {
      const button = tools.createEl("button", { text });
      button.toggleClass("is-active", this.tool === id);
      button.addEventListener("click", () => this.setTool(id));
    };
    tool("select", "Select");
    tool("pencil", "✎ Pencil");

    banner.createSpan({
      cls: "my-kanban-feedback-hint",
      text: `${HINTS[this.tool]} · Esc to ${this.strokes.length ? "clear" : "exit"}`,
    });
    if (this.tool !== "pencil" || this.strokes.length === 0) return;

    banner
      .createEl("button", { text: "Clear" })
      .addEventListener("click", () => this.clearStrokes());
    banner
      .createEl("button", { cls: "mod-cta", text: "Comment" })
      .addEventListener("click", () => this.commentOnDrawing());
  }

  private setTool(tool: Tool): void {
    if (this.tool === tool) return;
    this.closePopover();
    this.clearStrokes();
    this.tool = tool;
    this.overlayEl?.toggleClass("is-pencil", tool === "pencil");
    this.renderBanner();
  }

  private clearStrokes(): void {
    this.strokes = [];
    this.activeStroke = null;
    this.drawingEl?.empty();
    this.renderBanner();
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && this.sendPopover) {
      e.preventDefault();
      e.stopPropagation();
      this.sendPopover();
      return;
    }
    const drawing = this.tool === "pencil" && this.strokes.length > 0;
    if (e.key === "Enter" && drawing && !this.popoverEl) {
      e.preventDefault();
      e.stopPropagation();
      this.commentOnDrawing();
      return;
    }
    if (e.key !== "Escape") return;
    e.stopPropagation();
    if (this.popoverEl) this.closePopover();
    else if (drawing) this.clearStrokes();
    else this.exit();
  };

  private onPointerMove = (e: PointerEvent) => {
    if (this.popoverEl) return;
    if (this.tool === "pencil") {
      this.extendStroke(e);
      return;
    }
    if (this.dragStart) {
      this.showBox(boxFromPoints(this.dragStart, e));
      return;
    }
    const target = this.targetAt(e.clientX, e.clientY);
    if (!target) {
      this.highlightEl?.removeClass("is-visible");
      return;
    }
    this.showBox(target.anchor.screenBounds, target.anchor.label);
  };

  private onPointerDown = (e: PointerEvent) => {
    if (this.popoverEl || e.button !== 0) return;
    if (this.tool === "pencil") {
      this.startStroke(e);
      return;
    }
    this.dragStart = { x: e.clientX, y: e.clientY };
  };

  private onPointerUp = (e: PointerEvent) => {
    if (this.tool === "pencil") {
      this.endStroke();
      return;
    }
    const start = this.dragStart;
    this.dragStart = null;
    if (!start || this.popoverEl) return;
    const box = boxFromPoints(start, e);
    const isDrag = box.w > DRAG_THRESHOLD || box.h > DRAG_THRESHOLD;
    const target = isDrag
      ? this.regionTarget(box)
      : this.targetAt(e.clientX, e.clientY);
    if (!target) return;
    this.showBox(target.anchor.screenBounds, target.anchor.label);
    this.openPopover(target);
  };

  private startStroke(e: PointerEvent): void {
    const svg = this.drawingEl;
    if (!svg) return;
    this.overlayEl?.setPointerCapture(e.pointerId);
    const line = document.createElementNS(SVG_NS, "polyline");
    line.setAttribute("stroke", PENCIL_COLOR);
    svg.appendChild(line);
    this.activeStroke = { points: [], line };
    this.extendStroke(e);
  }

  private extendStroke(e: PointerEvent): void {
    const stroke = this.activeStroke;
    const host = this.overlayEl;
    if (!stroke || !host) return;
    stroke.points.push({ x: e.clientX, y: e.clientY });
    const origin = host.getBoundingClientRect();
    stroke.line.setAttribute(
      "points",
      stroke.points
        .map((p) => `${p.x - origin.left},${p.y - origin.top}`)
        .join(" "),
    );
  }

  private endStroke(): void {
    const stroke = this.activeStroke;
    this.activeStroke = null;
    if (!stroke) return;
    this.strokes.push(stroke.points);
    this.renderBanner();
  }

  private commentOnDrawing(): void {
    if (this.strokes.length === 0 || this.popoverEl) return;
    const box = strokesBounds(this.strokes);
    this.showBox(box, "drawing");
    this.openPopover({
      anchor: {
        kind: "ui",
        boardPath: this.view.boardFilePath(),
        selector: "",
        label: `drawing (${this.strokes.length} stroke${this.strokes.length === 1 ? "" : "s"})`,
        screenBounds: box,
      },
    });
  }

  /** The card, column or UI element under a point, ignoring the overlay itself. */
  private targetAt(x: number, y: number): Target | undefined {
    const element = document
      .elementsFromPoint(x, y)
      .find(
        (el): el is HTMLElement =>
          el instanceof HTMLElement &&
          !this.overlayEl?.contains(el) &&
          this.view.containerEl.contains(el),
      );
    if (!element) return undefined;
    const boardPath = this.view.boardFilePath();

    const card = element.closest<HTMLElement>(".base-board-card");
    if (card?.dataset.filePath) {
      const title =
        card.querySelector(".base-board-card-title")?.textContent ?? "";
      return {
        element: card,
        anchor: {
          kind: "card",
          boardPath,
          cardPath: card.dataset.filePath,
          label: `card “${title.trim() || card.dataset.filePath}”`,
          screenBounds: boundsOf(card),
        },
      };
    }

    const column = element.closest<HTMLElement>(".base-board-column");
    const header = element.closest<HTMLElement>(".base-board-column-header");
    if (column?.dataset.columnName) {
      const picked = header ?? column;
      return {
        element: picked,
        anchor: {
          kind: "column",
          boardPath,
          column: column.dataset.columnName,
          label: `${header ? "column header" : "column"} “${column.dataset.columnName}”`,
          screenBounds: boundsOf(picked),
        },
      };
    }

    const selector = selectorFor(element);
    return {
      element,
      anchor: {
        kind: "ui",
        boardPath,
        selector,
        label: selector,
        screenBounds: boundsOf(element),
      },
    };
  }

  private regionTarget(box: Box): Target {
    return {
      anchor: {
        kind: "ui",
        boardPath: this.view.boardFilePath(),
        selector: "",
        label: `region ${Math.round(box.w)}×${Math.round(box.h)}`,
        screenBounds: box,
      },
    };
  }

  private showBox(box: Box, label?: string): void {
    const el = this.highlightEl;
    const host = this.overlayEl;
    if (!el || !host) return;
    const origin = host.getBoundingClientRect();
    el.style.left = `${box.x - origin.left}px`;
    el.style.top = `${box.y - origin.top}px`;
    el.style.width = `${box.w}px`;
    el.style.height = `${box.h}px`;
    el.dataset.label = label ?? "";
    el.addClass("is-visible");
  }

  private openPopover(target: Target): void {
    const host = this.overlayEl;
    if (!host) return;
    const origin = host.getBoundingClientRect();
    const box = target.anchor.screenBounds;
    const popover = host.createDiv({ cls: "my-kanban-feedback-popover" });
    popover.addEventListener("pointerdown", (e) => e.stopPropagation());
    popover.addEventListener("pointerup", (e) => e.stopPropagation());
    popover.addEventListener("pointermove", (e) => e.stopPropagation());

    const left = Math.min(
      Math.max(8, box.x - origin.left),
      Math.max(8, origin.width - 320),
    );
    const below = box.y - origin.top + box.h + 8;
    popover.style.left = `${left}px`;
    popover.style.top = `${Math.min(below, Math.max(8, origin.height - 180))}px`;

    popover.createDiv({
      cls: "my-kanban-feedback-popover-anchor",
      text: target.anchor.label,
    });
    const input = popover.createEl("textarea", {
      attr: { placeholder: "What should change?", rows: "4" },
    });
    const actions = popover.createDiv({
      cls: "my-kanban-feedback-popover-actions",
    });
    actions
      .createEl("button", { text: "Cancel" })
      .addEventListener("click", () => this.closePopover());
    const submit = actions.createEl("button", {
      cls: "mod-cta",
      text: "Comment ⌘↵",
    });
    const send = () => void this.submit(target, input.value);
    submit.addEventListener("click", send);

    this.popoverEl = popover;
    this.sendPopover = send;
    window.setTimeout(() => input.focus(), 0);
  }

  private closePopover(): void {
    this.popoverEl?.remove();
    this.popoverEl = null;
    this.sendPopover = null;
    this.highlightEl?.removeClass("is-visible");
  }

  private async submit(target: Target, text: string): Promise<void> {
    if (!text.trim()) return;
    this.closePopover();

    // Hide the overlay so the screenshot shows the board as it really looks;
    // pencil strokes stay visible since they are part of the comment.
    this.overlayEl?.addClass("is-capturing");
    await nextFrame();
    const fullPng = await captureWindow();
    this.overlayEl?.removeClass("is-capturing");
    const regionPng = fullPng
      ? await cropPng(fullPng, target.anchor.screenBounds)
      : undefined;

    try {
      await this.store.create(text, target.anchor, this.snapshot(target), {
        fullPng,
        regionPng,
      });
      new Notice("Comment added to the Claude column");
      if (this.strokes.length) this.clearStrokes();
    } catch (err) {
      console.error("My Kanban: failed to save feedback", err);
      new Notice("Couldn't save the comment; see the console.");
    }
  }

  private snapshot(target: Target): FeedbackSnapshot {
    const anchor = target.anchor;
    const element = target.element;
    const cardFile =
      anchor.kind === "card"
        ? this.view.app.vault.getAbstractFileByPath(anchor.cardPath)
        : null;
    const cardFrontmatter =
      cardFile instanceof TFile
        ? (this.view.app.metadataCache.getFileCache(cardFile)?.frontmatter as
            | Record<string, unknown>
            | undefined)
        : undefined;
    return {
      anchor,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
      },
      theme: document.body.hasClass("theme-dark") ? "dark" : "light",
      pluginVersion: this.view.plugin.manifest.version,
      board: {
        path: anchor.boardPath,
        viewName: this.view.config?.name,
        groupBy: this.view.getGroupByProperty(),
      },
      cardFrontmatter,
      dom: {
        selector: element ? selectorFor(element) : "",
        path: element ? ancestorPath(element) : [],
        outerHtml: element ? element.outerHTML.slice(0, 4000) : "",
      },
      strokes: this.strokes.length
        ? this.strokes.map((stroke) =>
            stroke.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) })),
          )
        : undefined,
    };
  }
}

function boundsOf(el: HTMLElement): Box {
  const { x, y, width, height } = el.getBoundingClientRect();
  return { x, y, w: width, h: height };
}

function boxFromPoints(
  a: { x: number; y: number },
  b: { clientX: number; clientY: number },
): Box {
  return {
    x: Math.min(a.x, b.clientX),
    y: Math.min(a.y, b.clientY),
    w: Math.abs(b.clientX - a.x),
    h: Math.abs(b.clientY - a.y),
  };
}

/** Bounding box of all strokes, padded so the crop shows their ends. */
function strokesBounds(strokes: Stroke[]): Box {
  const pad = 8;
  const points = strokes.flat();
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs) - pad;
  const y = Math.min(...ys) - pad;
  return {
    x,
    y,
    w: Math.max(...xs) + pad - x,
    h: Math.max(...ys) + pad - y,
  };
}

function describe(el: Element): string {
  const classes = Array.from(el.classList)
    .filter((c) => !c.startsWith("is-") && !c.startsWith("my-kanban-feedback"))
    .slice(0, 3)
    .map((c) => `.${c}`)
    .join("");
  return `${el.tagName.toLowerCase()}${classes}`;
}

/** A readable selector: the element plus its nearest board-classed ancestor. */
function selectorFor(el: HTMLElement): string {
  const own = describe(el);
  const parent = el.parentElement?.closest("[class*='base-board-']");
  if (!parent || parent === el) return own;
  return `${describe(parent)} ${own}`;
}

function ancestorPath(el: HTMLElement): string[] {
  const path: string[] = [];
  let current: Element | null = el;
  while (current && current !== document.body && path.length < 12) {
    path.push(describe(current));
    current = current.parentElement;
  }
  return path;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}
