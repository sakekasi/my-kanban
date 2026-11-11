import { setIcon, setTooltip } from "obsidian";
import type { KanbanView } from "../kanban-view";
import { CLAUDE_ORANGE, CLAUDE_TAG } from "../constants";
import { FeedbackComment, FeedbackStatus } from "./types";
import { addSketchyOutline, seedFromId } from "./sketchy";

const SECTION_LABELS: Record<FeedbackStatus, string> = {
  open: "Open",
  doing: "Doing",
  done: "Done",
};

/** Collapsed Open/Doing/Done sections, shared by every board until Obsidian restarts. */
const collapsedSections = new Set<FeedbackStatus>();

/**
 * The pinned Claude column at the end of a board: every feedback comment as a
 * #claude card, in Open → Doing → Done sections that Claude moves them through.
 * It lives outside the Bases query, so its cards can't be dragged into the board.
 */
export function renderClaudeColumn(
  view: KanbanView,
  boardEl: HTMLElement,
): void {
  const feedback = view.plugin.feedback;
  const boardPath = view.boardFilePath();
  const comments = feedback.store
    .list()
    .filter((c) => !c.anchor.boardPath || c.anchor.boardPath === boardPath);

  const columnEl = boardEl.createDiv({ cls: "my-kanban-claude-column" });
  addSketchyOutline(columnEl, seedFromId(boardPath ?? "claude-column"));
  const headerEl = columnEl.createDiv({ cls: "my-kanban-claude-header" });
  setIcon(headerEl.createSpan({ cls: "my-kanban-claude-icon" }), "lucide-sparkles");
  headerEl.createSpan({ cls: "my-kanban-claude-title", text: "Claude" });
  headerEl.createSpan({
    cls: "base-board-column-count",
    text: String(comments.filter((c) => c.status !== "done").length),
  });

  const cardsEl = columnEl.createDiv({ cls: "my-kanban-claude-cards" });
  (["open", "doing", "done"] as FeedbackStatus[]).forEach((status) => {
    const inSection = comments.filter((c) => c.status === status);
    const sectionEl = cardsEl.createDiv({
      cls: `my-kanban-claude-section is-${status}`,
    });
    const isCollapsed = collapsedSections.has(status);
    sectionEl.toggleClass("is-collapsed", isCollapsed);
    const titleEl = sectionEl.createDiv({
      cls: "my-kanban-claude-section-title",
    });
    setIcon(
      titleEl.createSpan({ cls: "my-kanban-claude-disclosure" }),
      isCollapsed ? "lucide-chevron-right" : "lucide-chevron-down",
    );
    titleEl.createSpan({
      text: `${SECTION_LABELS[status]} · ${inSection.length}`,
    });
    titleEl.addEventListener("click", () => {
      if (collapsedSections.has(status)) collapsedSections.delete(status);
      else collapsedSections.add(status);
      view.scheduleRender();
    });
    if (isCollapsed) return;
    // Newest done first; open and doing stay in the order they were left.
    const ordered = status === "done" ? [...inSection].reverse() : inSection;
    ordered.forEach((comment) => renderClaudeCard(view, sectionEl, comment));
  });
}

/** Feedback mode's toggle, at the start of the board's tag filter bar. */
export function renderFeedbackButton(
  view: KanbanView,
  barEl: HTMLElement,
): void {
  const commentBtn = createEl("button", {
    cls: "my-kanban-claude-comment-btn clickable-icon",
  });
  barEl.prepend(commentBtn);
  setIcon(commentBtn, "lucide-message-square-plus");
  setTooltip(commentBtn, "Comment on this board (feedback mode)");
  commentBtn.toggleClass("is-active", view.feedbackOverlay.active);
  // Keep focus where it is, so an open inline editor isn't blurred away.
  commentBtn.addEventListener("mousedown", (e) => e.preventDefault());
  commentBtn.addEventListener("click", () => {
    view.feedbackOverlay.toggle();
    commentBtn.toggleClass("is-active", view.feedbackOverlay.active);
  });
}

function renderClaudeCard(
  view: KanbanView,
  sectionEl: HTMLElement,
  comment: FeedbackComment,
): void {
  const cardEl = sectionEl.createDiv({
    cls: `my-kanban-claude-card is-${comment.status}`,
  });
  cardEl.dataset.feedbackId = comment.id;
  addSketchyOutline(cardEl, seedFromId(comment.id));

  const tagRow = cardEl.createDiv({ cls: "base-board-tag-container" });
  const tagEl = tagRow.createSpan({
    cls: "base-board-card-tag base-board-card-tag-light",
    text: CLAUDE_TAG,
  });
  tagEl.style.setProperty("--tag-color", CLAUDE_ORANGE);
  tagRow.createSpan({
    cls: "my-kanban-claude-anchor",
    text: comment.anchor.label,
  });

  cardEl.createDiv({ cls: "base-board-card-title", text: comment.text });
  if (comment.resolution) {
    cardEl.createDiv({
      cls: "my-kanban-claude-resolution",
      text: comment.resolution,
    });
  }

  cardEl.addEventListener("click", () => {
    void view.app.workspace.openLinkText(comment.path, "", "split");
  });
  cardEl.addEventListener("mouseenter", () => highlightAnchor(view, comment, true));
  cardEl.addEventListener("mouseleave", () => highlightAnchor(view, comment, false));
}

/** Outlines the card or column a comment points at while its Claude card is hovered. */
function highlightAnchor(
  view: KanbanView,
  comment: FeedbackComment,
  on: boolean,
): void {
  const anchor = comment.anchor;
  const selector =
    anchor.kind === "card"
      ? `.base-board-card[data-file-path="${CSS.escape(anchor.cardPath)}"]`
      : anchor.kind === "column"
        ? `.base-board-column[data-column-name="${CSS.escape(anchor.column)}"]`
        : null;
  if (!selector) return;
  view.containerEl
    .querySelector(selector)
    ?.toggleClass("my-kanban-feedback-target", on);
}
