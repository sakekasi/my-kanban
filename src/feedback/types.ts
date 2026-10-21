/**
 * A feedback comment left on a running board for Claude Code. Each one is a
 * note in the feedback folder (tagged #claude) so it shows up as a card in the
 * board's Claude column and moves Open → Doing → Done as Claude works on it.
 */
export type FeedbackStatus = "open" | "doing" | "done";

export const FEEDBACK_STATUSES: FeedbackStatus[] = ["open", "doing", "done"];

export interface FeedbackComment {
  id: string;
  /** Vault path of the note backing this comment. */
  path: string;
  createdAt: string;
  text: string;
  status: FeedbackStatus;
  /** Claude's one-line note when it moved the comment to done. */
  resolution?: string;
  anchor: FeedbackAnchor;
}

/** What was selected in the overlay. */
export type FeedbackAnchor = CardAnchor | ColumnAnchor | UiAnchor;

export interface CardAnchor {
  kind: "card";
  boardPath?: string;
  cardPath: string;
  label: string;
  screenBounds: Box;
}

export interface ColumnAnchor {
  kind: "column";
  boardPath?: string;
  column: string;
  label: string;
  screenBounds: Box;
}

export interface UiAnchor {
  kind: "ui";
  boardPath?: string;
  selector: string;
  label: string;
  screenBounds: Box;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The app as it was when the comment was made. Written once as snapshot.json. */
export interface FeedbackSnapshot {
  anchor: FeedbackAnchor;
  viewport: { width: number; height: number; devicePixelRatio: number };
  theme: "light" | "dark";
  pluginVersion: string;
  board?: { path?: string; viewName?: string; groupBy?: string | null };
  /** Frontmatter of the anchored card, when the anchor is a card. */
  cardFrontmatter?: Record<string, unknown>;
  dom: { selector: string; path: string[]; outerHtml: string };
  /** Pencil strokes in window coordinates, when the comment is a drawing. */
  strokes?: Stroke[];
}

/** One freehand pencil stroke: its points in window coordinates. */
export type Stroke = { x: number; y: number }[];

export interface FeedbackAttachments {
  regionPng?: Blob;
  fullPng?: Blob;
}
