import { App, Notice, Platform } from "obsidian";

// We use dataTransfer types to distinguish card vs column drags
const CARD_MIME = "application/x-kanban-card";
const COLUMN_MIME = "application/x-kanban-column";

/** Room around the card ghost for its tilt and shadow. */
const GHOST_PAD = 20;

// Touch: press and hold this long to pick something up. Obsidian's own swipe
// gestures give up after 200ms, so by then the finger is ours.
const HOLD_MS = 350;
/** Finger travel that turns a press into a scroll, or a hold into a drag. */
const MOVE_THRESHOLD = 8;

/** Where the pointer is; satisfied by DragEvent and built by hand for touch. */
interface DragPoint {
  clientX: number;
  clientY: number;
  target: EventTarget | null;
}

/** A finger on a card or column header, from touchstart until it lifts. */
interface TouchPress {
  id: number;
  el: HTMLElement;
  type: "card" | "column";
  startX: number;
  startY: number;
  x: number;
  y: number;
  timer: number;
  /** Set once held long enough to be picked up. */
  ghostEl: HTMLElement | null;
  moved: boolean;
}

export interface DragDropCallbacks {
  /** Card dropped (same or different column). orderedPaths = new card order in target column. */
  onCardDrop: (
    filePath: string,
    targetColumnName: string,
    orderedFilePaths: string[],
  ) => Promise<void>;
  /** Column header was dragged to a new position. */
  onColumnReorder: (orderedColumnNames: string[]) => void;
  /** Returns the set of currently selected card file paths. */
  getSelectedCards: () => Set<string>;
}

export class DragDropManager {
  private app: App;
  private callbacks: DragDropCallbacks;
  private boardEl: HTMLElement | null = null;
  private draggedEl: HTMLElement | null = null;
  private placeholderEl: HTMLElement | null = null;
  private dragType: "card" | "column" | null = null;
  /** Height of the dragged card, used to size the placeholder */
  private draggedCardHeight = 0;
  /** Other selected card elements dimmed during multi-drag */
  private multiDragEls: HTMLElement[] = [];
  /** Auto-scroll state */
  private autoScrollRAF: number | null = null;
  private autoScrollSpeed = 0; // horizontal (boardEl)
  private autoScrollVerticalSpeed = 0; // vertical (active cards container)
  private autoScrollVerticalEl: HTMLElement | null = null;
  private lastDragOverColumn: HTMLElement | null = null;
  private dropHighlightEl: HTMLElement | null = null;
  private dropHighlightBoardEl: HTMLElement | null = null;
  private dropHighlightRAF: number | null = null;
  private touch: TouchPress | null = null;
  private readonly clearDropHighlightOnPointerMove = (): void => {
    this.clearDropHighlight();
  };

  private boundHandlers: {
    dragStart: (e: DragEvent) => void;
    dragOver: (e: DragEvent) => void;
    dragEnd: (e: DragEvent) => void;
    drop: (e: DragEvent) => void;
    pointerDown: (e: PointerEvent) => void;
    touchStart: (e: TouchEvent) => void;
    touchMove: (e: TouchEvent) => void;
    touchEnd: (e: TouchEvent) => void;
    touchCancel: () => void;
  };

  constructor(app: App, callbacks: DragDropCallbacks) {
    this.app = app;
    this.callbacks = callbacks;

    this.boundHandlers = {
      dragStart: this.onDragStart.bind(this),
      dragOver: this.onDragOver.bind(this),
      dragEnd: this.onDragEnd.bind(this),
      drop: (e: DragEvent) => {
        e.preventDefault();
        void this.dropAt(e);
      },
      pointerDown: this.onPointerDown.bind(this),
      touchStart: this.onTouchStart.bind(this),
      touchMove: this.onTouchMove.bind(this),
      touchEnd: this.onTouchEnd.bind(this),
      touchCancel: this.cancelTouch.bind(this),
    };
  }

  initBoard(boardEl: HTMLElement): void {
    this.teardownBoard();
    this.boardEl = boardEl;
    if (this.dropHighlightEl) {
      boardEl.addClass("base-board-board--drop-settling");
      this.dropHighlightBoardEl = boardEl;
    }
    boardEl.addEventListener("dragstart", this.boundHandlers.dragStart);
    boardEl.addEventListener("dragover", this.boundHandlers.dragOver);
    boardEl.addEventListener("dragend", this.boundHandlers.dragEnd);
    boardEl.addEventListener("drop", this.boundHandlers.drop);
    if (Platform.isMobile) {
      const { pointerDown, touchStart, touchMove, touchEnd, touchCancel } =
        this.boundHandlers;
      boardEl.addEventListener("pointerdown", pointerDown);
      boardEl.addEventListener("touchstart", touchStart, { passive: true });
      // Registered up front and non-passive: iOS only lets a touchmove listener
      // block scrolling if it was there when the touch began.
      boardEl.addEventListener("touchmove", touchMove, { passive: false });
      boardEl.addEventListener("touchend", touchEnd, { passive: false });
      boardEl.addEventListener("touchcancel", touchCancel);
    }
  }

  /** True while a card or column is held or dragged with a finger. */
  get isTouchDragging(): boolean {
    return !!this.touch?.ghostEl;
  }

  destroy(): void {
    this.clearDropHighlight();
    this.teardownBoard();
  }

  private teardownBoard(): void {
    this.cancelTouch();
    if (!this.boardEl) return;
    this.boardEl.removeEventListener("dragstart", this.boundHandlers.dragStart);
    this.boardEl.removeEventListener("dragover", this.boundHandlers.dragOver);
    this.boardEl.removeEventListener("dragend", this.boundHandlers.dragEnd);
    this.boardEl.removeEventListener("drop", this.boundHandlers.drop);
    this.boardEl.removeEventListener(
      "pointerdown",
      this.boundHandlers.pointerDown,
    );
    this.boardEl.removeEventListener(
      "touchstart",
      this.boundHandlers.touchStart,
    );
    this.boardEl.removeEventListener("touchmove", this.boundHandlers.touchMove);
    this.boardEl.removeEventListener("touchend", this.boundHandlers.touchEnd);
    this.boardEl.removeEventListener(
      "touchcancel",
      this.boundHandlers.touchCancel,
    );
    this.boardEl.removeClass("base-board-board--drop-settling");
    if (this.dropHighlightBoardEl === this.boardEl) {
      this.dropHighlightBoardEl = null;
    }
    this.removePlaceholder();
    this.boardEl = null;
  }

  // ---------------------------------------------------------------------------
  //  Drag Start
  // ---------------------------------------------------------------------------

  private onDragStart(e: DragEvent): void {
    if (!e.dataTransfer) return;
    this.clearDropHighlight();

    // Check if dragging a column header
    const headerEl = (e.target as HTMLElement).closest(
      ".base-board-column-header",
    );
    if (headerEl) {
      // Don't initiate a column drag when the user clicks interactive children
      // (title span for renaming, count badge, delete button, etc.)
      const target = e.target as HTMLElement;
      const isInteractive = target.closest(
        ".base-board-column-title, .base-board-column-count, .base-board-column-delete, input, button",
      );
      if (isInteractive) return;

      const columnEl = headerEl.closest(".base-board-column");
      if (!(columnEl instanceof HTMLElement)) return;
      this.dragType = "column";
      this.draggedEl = columnEl;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData(COLUMN_MIME, columnEl.dataset.columnName ?? "");

      // Use the header itself as drag ghost — much smaller and cleaner than the full column
      const headerRect = (headerEl as HTMLElement).getBoundingClientRect();
      e.dataTransfer.setDragImage(
        headerEl,
        e.clientX - headerRect.left,
        e.clientY - headerRect.top,
      );

      window.requestAnimationFrame(() => this.liftColumn(columnEl));
      return;
    }

    // Otherwise check for card drag
    const cardEl = (e.target as HTMLElement).closest(".base-board-card");
    if (!(cardEl instanceof HTMLElement)) return;
    this.dragType = "card";
    this.draggedEl = cardEl;
    const cardRect = cardEl.getBoundingClientRect();
    this.draggedCardHeight = cardRect.height;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(CARD_MIME, cardEl.dataset.filePath ?? "");

    const ghostWrapper = this.createCardGhost(cardEl, cardRect);

    // Force layout so the browser paints the ghost before we capture it
    void ghostWrapper.getBoundingClientRect();

    e.dataTransfer.setDragImage(
      ghostWrapper,
      e.clientX - cardRect.left + GHOST_PAD,
      e.clientY - cardRect.top + GHOST_PAD,
    );

    // Clean up the ghost after the browser captures it, and dim cards
    window.requestAnimationFrame(() => {
      ghostWrapper.remove();
      this.liftCard(cardEl);
    });
  }

  /** Cards that move along with `cardEl`: the whole selection if it is in it. */
  private getDragSelection(cardEl: HTMLElement): Set<string> | null {
    const selected = this.callbacks.getSelectedCards();
    return selected.size > 1 && selected.has(cardEl.dataset.filePath ?? "")
      ? selected
      : null;
  }

  /** Build the floating copy of the dragged card(s), off-screen on the body. */
  private createCardGhost(cardEl: HTMLElement, cardRect: DOMRect): HTMLElement {
    const dragCount = this.getDragSelection(cardEl)?.size ?? 1;
    const isMultiDrag = dragCount > 1;

    // Create the drag ghost on boardEl (avoids HierarchyRequestError that
    // hits when creating elements directly on the document), build its
    // content, then move it to the body so it renders correctly for capture.
    const ghostWrapper = this.boardEl!.createDiv();
    ghostWrapper.style.cssText = `
      position: fixed;
      top: -9999px;
      left: -9999px;
      padding: ${GHOST_PAD}px;
      pointer-events: none;
      z-index: 9999;
    `;

    if (isMultiDrag) {
      // Stacked cards effect: offset shadow cards behind the main card
      const stackContainer = ghostWrapper.createDiv();
      stackContainer.style.cssText = `
        position: relative;
        width: ${cardRect.width}px;
      `;

      // Read the computed background to use concrete values for the ghost
      const compStyles = getComputedStyle(cardEl);
      const cardBg = compStyles.backgroundColor || "#1e1e2e";
      const borderColor = compStyles.borderColor || "#383850";
      const accentColor =
        getComputedStyle(activeDocument.body).getPropertyValue(
          "--interactive-accent",
        ) || "#7c3aed";

      // Shadow layers (bottom-most first) — visible offset behind the main card
      const layerCount = Math.min(dragCount - 1, 2);
      for (let i = layerCount; i >= 1; i--) {
        const layer = stackContainer.createDiv();
        layer.style.cssText = `
          position: absolute;
          top: ${i * 6}px;
          left: ${i * 4}px;
          width: 100%;
          height: ${cardRect.height}px;
          background: ${cardBg};
          border: 1px solid ${borderColor};
          border-radius: 6px;
          opacity: ${0.6 - i * 0.15};
          box-shadow: 0 2px 6px rgba(0,0,0,0.1);
        `;
      }

      // Top card (the actual dragged card clone)
      const ghost = cardEl.cloneNode(true) as HTMLElement;
      ghost.style.cssText = `
        position: relative;
        width: ${cardRect.width}px;
        transform: rotate(2deg);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
        opacity: 0.95;
        border-radius: 6px;
        background: ${cardBg};
        border: 1px solid ${borderColor};
      `;
      ghost.classList.remove("base-board-card--selected");
      stackContainer.appendChild(ghost);

      // Count badge
      const badge = stackContainer.createDiv();
      badge.textContent = String(dragCount);
      badge.style.cssText = `
        position: absolute;
        top: -10px;
        right: -10px;
        min-width: 24px;
        height: 24px;
        line-height: 24px;
        text-align: center;
        font-size: 13px;
        font-weight: 700;
        color: #fff;
        background: ${accentColor};
        border-radius: 12px;
        padding: 0 6px;
        box-shadow: 0 2px 8px rgba(0,0,0,0.3);
        z-index: 1;
      `;
    } else {
      // Single card: tilted clone
      const ghost = cardEl.cloneNode(true) as HTMLElement;
      ghost.style.cssText = `
        width: ${cardRect.width}px;
        transform: rotate(3deg);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
        opacity: 0.85;
        border-radius: var(--radius-s, 6px);
      `;
      ghostWrapper.appendChild(ghost);
    }

    // Move the ghost from boardEl to the body so setDragImage can capture a
    // properly rendered bitmap (elements nested inside overflow containers
    // may not be painted when off-screen).
    ghostWrapper.remove();
    activeDocument.body.appendChild(ghostWrapper);
    return ghostWrapper;
  }

  /** Collapse the dragged column, leaving a placeholder in its spot. */
  private liftColumn(columnEl: HTMLElement): void {
    // Insert placeholder before hiding so layout doesn't shift
    this.placeholderEl = this.boardEl!.createDiv();
    this.placeholderEl.className = "base-board-column-placeholder";
    columnEl.parentElement?.insertBefore(this.placeholderEl, columnEl);
    columnEl.addClass("base-board-column--dragging");
    this.boardEl?.addClass("base-board-board--is-dragging");
  }

  /** Collapse the dragged card, leaving a placeholder in its spot. */
  private liftCard(cardEl: HTMLElement): void {
    this.placeholderEl = this.boardEl!.createDiv();
    this.placeholderEl.className = "base-board-card-placeholder";
    this.placeholderEl.style.height = `${this.draggedCardHeight}px`;
    cardEl.parentElement?.insertBefore(this.placeholderEl, cardEl);
    cardEl.addClass("base-board-card--dragging");
    this.boardEl?.addClass("base-board-board--is-dragging");

    // Dim all other selected cards during multi-drag
    const selection = this.getDragSelection(cardEl);
    if (selection && this.boardEl) {
      this.multiDragEls = Array.from(
        this.boardEl.querySelectorAll<HTMLElement>(".base-board-card"),
      ).filter(
        (el) => el !== cardEl && selection.has(el.dataset.filePath ?? ""),
      );
      for (const el of this.multiDragEls) {
        el.addClass("base-board-card--drag-ghost");
      }
    }
  }

  // ---------------------------------------------------------------------------
  //  Touch: hold to pick up, then drag
  // ---------------------------------------------------------------------------

  // Native drag and drop is unreliable under a finger (iOS runs its own lift
  // gesture, Android WebViews vary), so on mobile nothing is draggable and
  // these handlers drive the same placeholder and drop code from touch events.
  // An iPad trackpad or mouse still gets the native drag.
  private onPointerDown(e: PointerEvent): void {
    (e.target as HTMLElement)
      .closest(".base-board-card, .base-board-column-header")
      ?.setAttribute("draggable", String(e.pointerType === "mouse"));
  }

  private onTouchStart(e: TouchEvent): void {
    if (this.touch || e.touches.length > 1) {
      this.cancelTouch();
      return;
    }
    const target = e.target as HTMLElement;
    if (
      target.closest(
        "input, textarea, button, a, [role=button], .base-board-card-done-btn, .base-board-card-edit-btn, .base-board-column-add-card, .base-board-column-menu-btn",
      )
    ) {
      return;
    }
    const cardEl = target.closest<HTMLElement>(".base-board-card");
    const el =
      cardEl ??
      target
        .closest(".base-board-column-header")
        ?.closest<HTMLElement>(".base-board-column");
    if (!el) return;

    const { identifier, clientX, clientY } = e.touches[0];
    this.touch = {
      id: identifier,
      el,
      type: cardEl ? "card" : "column",
      startX: clientX,
      startY: clientY,
      x: clientX,
      y: clientY,
      timer: window.setTimeout(() => this.pickUp(), HOLD_MS),
      ghostEl: null,
      moved: false,
    };
  }

  /** The finger held still long enough: float the card or column under it. */
  private pickUp(): void {
    const touch = this.touch;
    if (!touch || !this.boardEl || !touch.el.isConnected) return;
    this.clearDropHighlight();
    const { el, type } = touch;
    this.dragType = type;
    this.draggedEl = el;

    if (type === "card") {
      const rect = el.getBoundingClientRect();
      this.draggedCardHeight = rect.height;
      touch.ghostEl = this.createCardGhost(el, rect);
      this.placeGhost(touch.ghostEl, rect);
      this.liftCard(el);
    } else {
      const headerEl = el.querySelector<HTMLElement>(
        ".base-board-column-header",
      )!;
      const rect = headerEl.getBoundingClientRect();
      const ghostEl = activeDocument.body.createDiv({
        cls: "base-board-column-ghost",
      });
      ghostEl.style.width = `${rect.width}px`;
      ghostEl.style.height = `${rect.height}px`;
      ghostEl.classList.toggle(
        "base-board-column--collapsed",
        el.hasClass("base-board-column--collapsed"),
      );
      ghostEl.appendChild(headerEl.cloneNode(true));
      touch.ghostEl = ghostEl;
      this.placeGhost(ghostEl, rect);
      this.liftColumn(el);
    }
    navigator.vibrate?.(10);
  }

  private placeGhost(ghostEl: HTMLElement, rect: DOMRect): void {
    const pad = parseFloat(getComputedStyle(ghostEl).paddingLeft) || 0;
    ghostEl.style.left = `${rect.left - pad}px`;
    ghostEl.style.top = `${rect.top - pad}px`;
  }

  private onTouchMove(e: TouchEvent): void {
    const touch = this.touch;
    if (!touch) return;
    const finger = Array.from(e.changedTouches).find(
      (t) => t.identifier === touch.id,
    );
    if (touch.ghostEl) e.preventDefault(); // we have it; don't scroll
    if (!finger) return;
    touch.x = finger.clientX;
    touch.y = finger.clientY;
    const dx = touch.x - touch.startX;
    const dy = touch.y - touch.startY;

    if (!touch.moved && Math.hypot(dx, dy) < MOVE_THRESHOLD) return;
    if (!touch.ghostEl) {
      this.cancelTouch(); // moved before the hold: it's a scroll or swipe
      return;
    }
    touch.moved = true;
    touch.ghostEl.style.transform = `translate(${dx}px, ${dy}px)`;
    this.dragOverAt(this.touchPoint(touch));
  }

  private onTouchEnd(e: TouchEvent): void {
    const touch = this.touch;
    if (
      !touch ||
      !Array.from(e.changedTouches).some((t) => t.identifier === touch.id)
    ) {
      return;
    }
    if (!touch.ghostEl) {
      this.cancelTouch(); // an ordinary tap; the click event follows
      return;
    }
    e.preventDefault(); // no click, so the note doesn't open

    if (touch.moved) {
      const point = this.touchPoint(touch);
      this.releaseTouch();
      void this.dropAt(point);
      this.onDragEnd();
      return;
    }

    // Held and let go in place: open the same menu as the card's or column's
    // menu button.
    this.cancelTouch();
    touch.el
      .querySelector(
        touch.type === "card"
          ? ".base-board-card-edit-btn"
          : ".base-board-column-menu-btn",
      )
      ?.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          clientX: touch.x,
          clientY: touch.y,
        }),
      );
  }

  /** Forget the finger and put back anything it picked up. */
  private cancelTouch(): void {
    if (!this.touch) return;
    const pickedUp = !!this.touch.ghostEl;
    this.releaseTouch();
    if (pickedUp) this.onDragEnd();
  }

  private releaseTouch(): void {
    if (!this.touch) return;
    window.clearTimeout(this.touch.timer);
    this.touch.ghostEl?.remove();
    this.touch = null;
  }

  /**
   * Touch events always target the element first touched, so look up what is
   * under the finger. Short columns leave empty board below them; count that
   * space as part of the column above it.
   */
  private touchPoint({ x, y }: TouchPress): DragPoint {
    const under = activeDocument.elementFromPoint(x, y);
    const columnEl = under?.closest(".base-board-column")
      ? null
      : Array.from(
          this.boardEl?.querySelectorAll(".base-board-column") ?? [],
        ).find((el) => {
          const rect = el.getBoundingClientRect();
          return x >= rect.left && x <= rect.right;
        });
    return {
      clientX: x,
      clientY: y,
      target: columnEl ?? under ?? this.boardEl,
    };
  }

  // ---------------------------------------------------------------------------
  //  Drag Over
  // ---------------------------------------------------------------------------

  private onDragOver(e: DragEvent): void {
    e.preventDefault();
    if (!e.dataTransfer) return;
    e.dataTransfer.dropEffect = "move";
    this.dragOverAt(e);
  }

  private dragOverAt(e: DragPoint): void {
    this.updateAutoScroll(e.clientX, e.clientY, e.target as HTMLElement);

    if (this.dragType === "column") {
      this.handleColumnDragOver(e);
    } else if (this.dragType === "card") {
      this.handleCardDragOver(e);
    }
  }

  private handleCardDragOver(e: DragPoint): void {
    // Find the cards container we're hovering over
    const closestCardsContainer = (e.target as HTMLElement).closest(
      ".base-board-cards",
    );
    let cardsContainer =
      closestCardsContainer instanceof HTMLElement
        ? closestCardsContainer
        : null;

    if (!cardsContainer) {
      const columnEl = (e.target as HTMLElement).closest(".base-board-column");
      if (columnEl instanceof HTMLElement) {
        const qc = columnEl.querySelector(".base-board-cards");
        if (qc instanceof HTMLElement) {
          cardsContainer = qc;
        }
      }
    }

    // Update column drag-over highlight
    const hoveredColumn = cardsContainer?.closest(
      ".base-board-column",
    ) as HTMLElement | null;

    if (this.boardEl) {
      const nextColumn =
        hoveredColumn instanceof HTMLElement ? hoveredColumn : null;
      if (nextColumn !== this.lastDragOverColumn) {
        this.lastDragOverColumn?.classList.remove(
          "base-board-column--drag-over",
          "base-board-column--drag-expanded",
        );
        if (nextColumn) {
          nextColumn.classList.add("base-board-column--drag-over");
          // Expand a collapsed column so it can receive the drop.
          if (nextColumn.classList.contains("base-board-column--collapsed")) {
            nextColumn.classList.add("base-board-column--drag-expanded");
          }
        }
        this.lastDragOverColumn = nextColumn;
      }
    }

    if (!cardsContainer) {
      this.removePlaceholder();
      return;
    }

    if (!this.placeholderEl) {
      this.placeholderEl = this.boardEl!.createDiv();
      this.placeholderEl.className = "base-board-card-placeholder";
      this.placeholderEl.style.height = `${this.draggedCardHeight}px`;
    }

    const afterElement = this.getDragAfterElement(
      cardsContainer,
      ".base-board-card:not(.base-board-card--dragging)",
      e.clientY,
      "vertical",
    );

    const desiredParent = cardsContainer;
    const desiredNext = afterElement;
    if (
      this.placeholderEl.parentElement === desiredParent &&
      this.placeholderEl.nextElementSibling === desiredNext
    ) {
      return;
    }

    if (afterElement) {
      cardsContainer.insertBefore(this.placeholderEl, afterElement);
    } else {
      cardsContainer.appendChild(this.placeholderEl);
    }
  }

  private handleColumnDragOver(e: DragPoint): void {
    if (!this.boardEl) return;

    if (!this.placeholderEl) {
      this.placeholderEl = this.boardEl.createDiv();
      this.placeholderEl.className = "base-board-column-placeholder";
    }

    const afterElement = this.getDragAfterElement(
      this.boardEl,
      ".base-board-column:not(.base-board-column--dragging)",
      e.clientX,
      "horizontal",
    );

    // Skip DOM mutation if placeholder is already in the right spot
    const desiredNext =
      afterElement ??
      this.boardEl.querySelector(".base-board-add-column-btn") ??
      null;
    if (
      this.placeholderEl.nextElementSibling === desiredNext &&
      this.placeholderEl.parentElement === this.boardEl
    ) {
      return;
    }

    if (afterElement) {
      this.boardEl.insertBefore(this.placeholderEl, afterElement);
    } else {
      const addBtn = this.boardEl.querySelector(".base-board-add-column-btn");
      if (addBtn) {
        this.boardEl.insertBefore(this.placeholderEl, addBtn);
      } else {
        this.boardEl.appendChild(this.placeholderEl);
      }
    }
  }

  // ---------------------------------------------------------------------------
  //  Drag End
  // ---------------------------------------------------------------------------

  private updateAutoScroll(
    clientX: number,
    clientY: number,
    target: HTMLElement,
  ): void {
    const H_ZONE = Platform.isPhone ? 48 : 80;
    const V_ZONE = 60;
    const MAX_SPEED = 12;

    // Horizontal: scroll the board left/right
    if (this.boardEl) {
      const rect = this.boardEl.getBoundingClientRect();
      const relX = clientX - rect.left;
      if (relX < H_ZONE) {
        this.autoScrollSpeed = -MAX_SPEED * (1 - relX / H_ZONE);
      } else if (relX > rect.width - H_ZONE) {
        this.autoScrollSpeed = MAX_SPEED * (1 - (rect.width - relX) / H_ZONE);
      } else {
        this.autoScrollSpeed = 0;
      }
    }

    // Vertical: scroll the hovered column's cards container up/down
    const cardsEl = target.closest<HTMLElement>(".base-board-cards");
    if (cardsEl) {
      const rect = cardsEl.getBoundingClientRect();
      const relY = clientY - rect.top;
      if (relY < V_ZONE) {
        this.autoScrollVerticalSpeed = -MAX_SPEED * (1 - relY / V_ZONE);
        this.autoScrollVerticalEl = cardsEl;
      } else if (relY > rect.height - V_ZONE) {
        this.autoScrollVerticalSpeed =
          MAX_SPEED * (1 - (rect.height - relY) / V_ZONE);
        this.autoScrollVerticalEl = cardsEl;
      } else {
        this.autoScrollVerticalSpeed = 0;
        this.autoScrollVerticalEl = null;
      }
    } else {
      this.autoScrollVerticalSpeed = 0;
      this.autoScrollVerticalEl = null;
    }

    const needsScroll =
      this.autoScrollSpeed !== 0 || this.autoScrollVerticalSpeed !== 0;
    if (needsScroll && this.autoScrollRAF === null) {
      const tick = () => {
        if (this.autoScrollSpeed === 0 && this.autoScrollVerticalSpeed === 0) {
          this.autoScrollRAF = null;
          return;
        }
        if (this.boardEl && this.autoScrollSpeed !== 0) {
          this.boardEl.scrollLeft += this.autoScrollSpeed;
        }
        if (this.autoScrollVerticalEl && this.autoScrollVerticalSpeed !== 0) {
          this.autoScrollVerticalEl.scrollTop += this.autoScrollVerticalSpeed;
        }
        // A native drag keeps firing dragover while still; a finger doesn't.
        if (this.touch?.moved) this.dragOverAt(this.touchPoint(this.touch));
        this.autoScrollRAF = window.requestAnimationFrame(tick);
      };
      this.autoScrollRAF = window.requestAnimationFrame(tick);
    } else if (!needsScroll && this.autoScrollRAF !== null) {
      cancelAnimationFrame(this.autoScrollRAF);
      this.autoScrollRAF = null;
    }
  }

  private onDragEnd(): void {
    this.boardEl?.removeClass("base-board-board--is-dragging");

    // Stop any in-progress auto-scroll
    if (this.autoScrollRAF !== null) {
      cancelAnimationFrame(this.autoScrollRAF);
      this.autoScrollRAF = null;
    }
    this.autoScrollSpeed = 0;
    this.autoScrollVerticalSpeed = 0;
    this.autoScrollVerticalEl = null;

    // Restore multi-drag ghost cards
    for (const el of this.multiDragEls) {
      el.removeClass("base-board-card--drag-ghost");
    }
    this.multiDragEls = [];

    if (this.draggedEl) {
      this.draggedEl.removeClass("base-board-card--dragging");
      this.draggedEl.removeClass("base-board-column--dragging");
    }
    this.removePlaceholder();
    this.draggedEl = null;
    if (this.boardEl) {
      this.boardEl
        .querySelectorAll(
          ".base-board-column--drag-over, .base-board-column--drag-expanded",
        )
        .forEach((col) =>
          col.classList.remove(
            "base-board-column--drag-over",
            "base-board-column--drag-expanded",
          ),
        );
    }
    this.lastDragOverColumn = null;
    this.dragType = null;
  }

  // ---------------------------------------------------------------------------
  //  Drop
  // ---------------------------------------------------------------------------

  private async dropAt(e: DragPoint): Promise<void> {
    if (this.dragType === "column") {
      this.handleColumnDrop();
      this.onDragEnd();
    } else if (this.dragType === "card") {
      await this.handleCardDrop(e);
    }
  }

  private handleColumnDrop(): void {
    if (!this.boardEl) return;
    const draggedColumnName = this.draggedEl?.dataset.columnName;
    if (!draggedColumnName) return;

    // Collect column names in DOM order (placeholder marks the new position)
    const orderedNames: string[] = [];
    for (const child of Array.from(this.boardEl.children)) {
      if (child === this.placeholderEl) {
        orderedNames.push(draggedColumnName);
      } else if (
        child.classList.contains("base-board-column") &&
        !child.classList.contains("base-board-column--dragging")
      ) {
        const name = (child as HTMLElement).dataset.columnName;
        if (name && name !== draggedColumnName) {
          orderedNames.push(name);
        }
      }
    }

    if (!orderedNames.includes(draggedColumnName)) {
      orderedNames.push(draggedColumnName);
    }

    this.callbacks.onColumnReorder(orderedNames);
  }

  private async handleCardDrop(e: DragPoint): Promise<void> {
    const filePath = this.draggedEl?.dataset.filePath;
    if (!filePath) return;

    const columnEl = (e.target as HTMLElement).closest(".base-board-column");
    if (!(columnEl instanceof HTMLElement)) return;

    const targetColumnName = columnEl.dataset.columnName;
    if (!targetColumnName) return;

    const cardsContainer = columnEl.querySelector(".base-board-cards");

    // Build ordered file paths from DOM
    const orderedPaths: string[] = [];
    if (cardsContainer) {
      for (const child of Array.from(cardsContainer.children)) {
        if (child === this.placeholderEl) {
          orderedPaths.push(filePath);
        } else if (
          child.classList.contains("base-board-card") &&
          !child.classList.contains("base-board-card--dragging")
        ) {
          const path = (child as HTMLElement).dataset.filePath;
          if (path && path !== filePath) {
            orderedPaths.push(path);
          }
        }
      }
      if (!orderedPaths.includes(filePath)) {
        orderedPaths.push(filePath);
      }
    }

    const droppedEl = this.draggedEl;
    const placeholderEl = this.placeholderEl;
    const additionalDroppedEls = Array.from(this.callbacks.getSelectedCards())
      .filter((path) => path !== filePath && !orderedPaths.includes(path))
      .map((path) =>
        Array.from(
          this.boardEl?.querySelectorAll<HTMLElement>(".base-board-card") ?? [],
        ).find((el) => el.dataset.filePath === path),
      )
      .filter((el): el is HTMLElement => el instanceof HTMLElement);
    const movedElements = droppedEl
      ? [droppedEl, ...additionalDroppedEls]
      : additionalDroppedEls;
    const originalPositions = movedElements.map((el) => ({
      element: el,
      parent: el.parentElement,
      nextSibling: el.nextElementSibling,
      columnName: el.dataset.columnName,
    }));

    // Commit the user's visual intent before the first asynchronous write.
    // replaceChild moves the existing node, preserving its identity and subtree.
    if (droppedEl && placeholderEl?.parentElement) {
      placeholderEl.parentElement.replaceChild(droppedEl, placeholderEl);
      this.placeholderEl = null;
      droppedEl.dataset.columnName = targetColumnName;
      droppedEl.removeClass("base-board-card--dragging");
      this.showDropHighlight(droppedEl);

      const insertionPoint = droppedEl.nextSibling;
      for (const additionalEl of additionalDroppedEls) {
        droppedEl.parentElement?.insertBefore(additionalEl, insertionPoint);
        additionalEl.dataset.columnName = targetColumnName;
        additionalEl.removeClass("base-board-card--drag-ghost");
      }
    }
    this.onDragEnd();

    try {
      await this.callbacks.onCardDrop(filePath, targetColumnName, orderedPaths);
    } catch (error) {
      this.clearDropHighlight();
      for (const position of originalPositions.reverse()) {
        if (position.parent) {
          const nextSibling =
            position.nextSibling?.parentElement === position.parent
              ? position.nextSibling
              : null;
          position.parent.insertBefore(position.element, nextSibling);
          if (position.columnName) {
            position.element.dataset.columnName = position.columnName;
          }
        }
      }
      new Notice(`Could not move card: ${String(error)}`);
    }
  }

  // ---------------------------------------------------------------------------
  //  Utilities
  // ---------------------------------------------------------------------------

  /**
   * Find the child in `container` matching `selector` that the dragged
   * element should be inserted *before*.
   */
  private getDragAfterElement(
    container: HTMLElement,
    selector: string,
    cursorPos: number,
    axis: "vertical" | "horizontal",
  ): HTMLElement | null {
    const els = Array.from(container.querySelectorAll<HTMLElement>(selector));

    let closest: HTMLElement | null = null;
    let closestOffset = Number.NEGATIVE_INFINITY;

    for (const child of els) {
      const box = child.getBoundingClientRect();
      const offset =
        axis === "vertical"
          ? cursorPos - box.top - box.height / 2
          : cursorPos - box.left - box.width / 2;
      if (offset < 0 && offset > closestOffset) {
        closestOffset = offset;
        closest = child;
      }
    }

    return closest;
  }

  private removePlaceholder(): void {
    if (this.placeholderEl) {
      this.placeholderEl.remove();
      this.placeholderEl = null;
    }
  }

  private showDropHighlight(cardEl: HTMLElement): void {
    this.clearDropHighlight();
    this.dropHighlightEl = cardEl;
    this.dropHighlightBoardEl = this.boardEl;
    cardEl.addClass("base-board-card--just-dropped");
    this.boardEl?.addClass("base-board-board--drop-settling");

    // Attach on the next frame so a terminal event from the native drag does
    // not immediately clear the state. The first real pointer move hands the
    // highlight back to the browser's normal :hover calculation.
    this.dropHighlightRAF = window.requestAnimationFrame(() => {
      this.dropHighlightRAF = null;
      activeDocument.addEventListener(
        "pointermove",
        this.clearDropHighlightOnPointerMove,
        { once: true, capture: true },
      );
    });
  }

  private clearDropHighlight(): void {
    if (this.dropHighlightRAF !== null) {
      window.cancelAnimationFrame(this.dropHighlightRAF);
      this.dropHighlightRAF = null;
    }
    activeDocument.removeEventListener(
      "pointermove",
      this.clearDropHighlightOnPointerMove,
      true,
    );
    this.dropHighlightEl?.removeClass("base-board-card--just-dropped");
    this.dropHighlightBoardEl?.removeClass("base-board-board--drop-settling");
    this.dropHighlightEl = null;
    this.dropHighlightBoardEl = null;
  }
}
