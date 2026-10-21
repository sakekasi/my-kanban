import { App, Events, FileSystemAdapter, TFile, normalizePath } from "obsidian";
import { CLAUDE_TAG } from "../constants";
import {
  FEEDBACK_STATUSES,
  FeedbackAnchor,
  FeedbackAttachments,
  FeedbackComment,
  FeedbackSnapshot,
  FeedbackStatus,
} from "./types";

export const ATTACHMENT_FILES = {
  regionPng: "region.png",
  fullPng: "full.png",
  snapshot: "snapshot.json",
} as const;

const STATUS_KEY = "claude-status";
const ID_KEY = "claude-id";
const CREATED_KEY = "claude-created";
const ANCHOR_KEY = "claude-anchor";
/** Everything after this line in a note is generated (screenshot, resolution). */
const BODY_END = "<!-- claude-feedback -->";
const RESOLUTION_HEADING = "## Claude";

/**
 * Feedback comments as notes in one vault folder. Keeps an in-memory index,
 * refreshed from vault events, and fires "changed" whenever it moves.
 */
export class FeedbackStore extends Events {
  private comments = new Map<string, FeedbackComment>();
  private waiters: Array<(comment: FeedbackComment) => void> = [];

  constructor(
    private app: App,
    private getFolder: () => string,
  ) {
    super();
  }

  get folder(): string {
    return normalizePath(this.getFolder());
  }

  isFeedbackPath(path: string): boolean {
    return path.startsWith(this.folder + "/") && path.endsWith(".md");
  }

  /** Rebuilds the index from the notes on disk. */
  async reload(): Promise<void> {
    const files = this.app.vault
      .getMarkdownFiles()
      .filter((file) => this.isFeedbackPath(file.path));
    const parsed = await Promise.all(files.map((file) => this.parse(file)));
    this.comments = new Map(
      parsed
        .filter((c): c is FeedbackComment => c !== undefined)
        .map((c) => [c.id, c] as [string, FeedbackComment]),
    );
    this.trigger("changed");
  }

  /** Re-reads one note after a vault event. */
  async refresh(file: TFile): Promise<void> {
    if (!this.isFeedbackPath(file.path)) return;
    const comment = await this.parse(file);
    if (!comment) return;
    this.comments.set(comment.id, comment);
    this.trigger("changed");
  }

  forget(path: string): void {
    const match = this.list().find((c) => c.path === path);
    if (!match) return;
    this.comments.delete(match.id);
    this.trigger("changed");
  }

  list(status?: FeedbackStatus): FeedbackComment[] {
    return Array.from(this.comments.values())
      .filter((c) => !status || c.status === status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): FeedbackComment | undefined {
    return this.comments.get(id);
  }

  async create(
    text: string,
    anchor: FeedbackAnchor,
    snapshot: FeedbackSnapshot,
    attachments: FeedbackAttachments,
  ): Promise<FeedbackComment> {
    const createdAt = new Date().toISOString();
    const id = newId(createdAt);
    const dir = this.attachmentDir(id);
    await this.ensureFolder(dir);

    const adapter = this.app.vault.adapter;
    await adapter.write(
      `${dir}/${ATTACHMENT_FILES.snapshot}`,
      JSON.stringify(snapshot, null, 2),
    );
    const writes = [
      [ATTACHMENT_FILES.regionPng, attachments.regionPng],
      [ATTACHMENT_FILES.fullPng, attachments.fullPng],
    ] as const;
    await Promise.all(
      writes
        .filter(([, blob]) => blob)
        .map(async ([name, blob]) =>
          adapter.writeBinary(`${dir}/${name}`, await blob!.arrayBuffer()),
        ),
    );

    const screenshots = [
      attachments.regionPng && `![[${dir}/${ATTACHMENT_FILES.regionPng}]]`,
      attachments.fullPng && `![[${dir}/${ATTACHMENT_FILES.fullPng}]]`,
    ]
      .filter((embed) => embed)
      .join("\n\n");
    const content = [
      "---",
      "tags:",
      `  - ${CLAUDE_TAG}`,
      `${STATUS_KEY}: open`,
      `${ID_KEY}: ${id}`,
      `${CREATED_KEY}: ${createdAt}`,
      `${ANCHOR_KEY}: '${JSON.stringify(anchor).replace(/'/g, "''")}'`,
      "---",
      text.trim(),
      "",
      BODY_END,
      `Anchor: ${anchor.label}`,
      "",
      screenshots,
      "",
    ].join("\n");

    const path = normalizePath(`${this.folder}/${noteName(text, id)}.md`);
    const file = await this.app.vault.create(path, content);
    const comment: FeedbackComment = {
      id,
      path: file.path,
      createdAt,
      text: text.trim(),
      status: "open",
      anchor,
    };
    this.comments.set(id, comment);
    this.trigger("changed");
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((resolve) => resolve(comment));
    return comment;
  }

  /** Moves a comment between Open, Doing and Done; a note is appended under "## Claude". */
  async setStatus(
    id: string,
    status: FeedbackStatus,
    note?: string,
  ): Promise<FeedbackComment | undefined> {
    const comment = this.comments.get(id);
    if (!comment) return undefined;
    const file = this.app.vault.getAbstractFileByPath(comment.path);
    if (!(file instanceof TFile)) return undefined;

    await this.app.fileManager.processFrontMatter(
      file,
      (fm: Record<string, unknown>) => {
        fm[STATUS_KEY] = status;
      },
    );
    if (note) {
      await this.app.vault.process(file, (data) => {
        const heading = data.includes(RESOLUTION_HEADING)
          ? ""
          : `\n${RESOLUTION_HEADING}\n`;
        return `${data.replace(/\s+$/, "")}\n${heading}- ${status}: ${note}\n`;
      });
    }
    const updated = { ...comment, status, resolution: note ?? comment.resolution };
    this.comments.set(id, updated);
    this.trigger("changed");
    return updated;
  }

  /** Resolves with the next comment created, or undefined on timeout/abort. */
  waitForNext(
    ms: number,
    signal?: AbortSignal,
  ): Promise<FeedbackComment | undefined> {
    return new Promise((resolve) => {
      const done = (comment?: FeedbackComment) => {
        window.clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve(comment);
      };
      const timer = window.setTimeout(() => done(), ms);
      signal?.addEventListener("abort", () => done());
      this.waiters.push(done);
    });
  }

  attachmentDir(id: string): string {
    return normalizePath(`${this.folder}/attachments/${id}`);
  }

  /** Absolute path on disk, for handing large attachments to Claude Code. */
  absolutePath(vaultPath: string): string | undefined {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return undefined;
    return adapter.getFullPath(vaultPath);
  }

  async readAttachment(
    id: string,
    name: string,
  ): Promise<Uint8Array | undefined> {
    const path = `${this.attachmentDir(id)}/${name}`;
    if (!(await this.app.vault.adapter.exists(path))) return undefined;
    return new Uint8Array(await this.app.vault.adapter.readBinary(path));
  }

  private async parse(file: TFile): Promise<FeedbackComment | undefined> {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const id = fm?.[ID_KEY] as unknown;
    if (typeof id !== "string") return undefined;
    const rawStatus = fm?.[STATUS_KEY] as unknown;
    const status = FEEDBACK_STATUSES.find((s) => s === rawStatus) ?? "open";

    const data = await this.app.vault.cachedRead(file);
    const body = data.replace(/^---\n[\s\S]*?\n---\n?/, "");
    const [text, generated = ""] = body.split(BODY_END);
    const resolution = generated.split(RESOLUTION_HEADING)[1]?.trim();

    return {
      id,
      path: file.path,
      createdAt: String(fm?.[CREATED_KEY] ?? file.stat.ctime),
      text: text.trim(),
      status,
      resolution: resolution || undefined,
      anchor: parseAnchor(fm?.[ANCHOR_KEY]),
    };
  }

  private async ensureFolder(path: string): Promise<void> {
    const parts = path.split("/");
    const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    for (const prefix of prefixes) {
      if (!(await this.app.vault.adapter.exists(prefix))) {
        await this.app.vault.createFolder(prefix);
      }
    }
  }
}

function parseAnchor(raw: unknown): FeedbackAnchor {
  const fallback: FeedbackAnchor = {
    kind: "ui",
    selector: "",
    label: "unknown",
    screenBounds: { x: 0, y: 0, w: 0, h: 0 },
  };
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as FeedbackAnchor;
  } catch {
    return fallback;
  }
}

function newId(createdAt: string): string {
  const stamp = createdAt.replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `fb-${stamp}-${Math.random().toString(16).slice(2, 6)}`;
}

/** A short, filesystem-safe title from the comment's first words. */
function noteName(text: string, id: string): string {
  const words = text
    .replace(/[\\/:*?"<>|#^[\]]/g, "")
    .split(/\s+/)
    .filter((w) => w)
    .slice(0, 8)
    .join(" ");
  return words ? `${words} (${id.slice(-4)})` : id;
}
