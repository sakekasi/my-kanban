import { Notice, Platform, TFile } from "obsidian";
import type { Server } from "http";
import type BaseBoardPlugin from "../main";
import type { KanbanView } from "../kanban-view";
import { FeedbackStore } from "./store";
import { startMcpServer } from "./mcp-server";

/**
 * Feedback for Claude Code: the note-backed comment store, the MCP server that
 * serves it, and the boards that show it in their Claude column. Off unless
 * enabled in settings.
 */
export class PluginFeedback {
  readonly store: FeedbackStore;
  private server: Server | null = null;
  private serverPort: number | null = null;
  private views = new Set<KanbanView>();

  constructor(private plugin: BaseBoardPlugin) {
    this.store = new FeedbackStore(
      plugin.app,
      () => plugin.data_.feedback.folder,
    );
  }

  get enabled(): boolean {
    return this.plugin.data_.feedback.enabled;
  }

  get mcpUrl(): string {
    return `http://127.0.0.1:${this.plugin.data_.feedback.port}/mcp`;
  }

  onload(): void {
    const { app } = this.plugin;
    this.store.on("changed", () => this.rerenderViews());
    this.plugin.registerEvent(
      app.metadataCache.on("changed", (file) => void this.store.refresh(file)),
    );
    this.plugin.registerEvent(
      app.vault.on("delete", (file) => this.store.forget(file.path)),
    );
    this.plugin.registerEvent(
      app.vault.on("rename", (file, oldPath) => {
        this.store.forget(oldPath);
        if (file instanceof TFile) void this.store.refresh(file);
      }),
    );
    app.workspace.onLayoutReady(() => void this.sync());
  }

  register(view: KanbanView): void {
    this.views.add(view);
  }

  unregister(view: KanbanView): void {
    this.views.delete(view);
  }

  /** Brings the server and boards in line with the current settings. */
  async sync(): Promise<void> {
    this.rerenderViews();
    if (!this.enabled) {
      this.views.forEach((view) => view.feedbackOverlay.exit());
      await this.stopServer();
      return;
    }
    await this.store.reload();
    await this.startServer();
  }

  /** Feedback mode on the board in the active pane. */
  toggleActive(): void {
    if (!this.enabled) {
      new Notice("Turn on feedback in My Kanban settings first.");
      return;
    }
    const active = Array.from(this.views).find((view) => view.isActiveView());
    if (!active) {
      new Notice("Open a My Kanban board to leave feedback.");
      return;
    }
    active.feedbackOverlay.toggle();
  }

  async dispose(): Promise<void> {
    this.views.forEach((view) => view.feedbackOverlay.exit());
    await this.stopServer();
  }

  private rerenderViews(): void {
    this.views.forEach((view) => view.scheduleRender());
  }

  private async startServer(): Promise<void> {
    const port = this.plugin.data_.feedback.port;
    if (this.server && this.serverPort === port) return;
    await this.stopServer();
    if (!Platform.isDesktopApp) return;
    try {
      this.server = await startMcpServer(
        this.store,
        port,
        this.plugin.manifest.version,
      );
      this.serverPort = port;
    } catch (err) {
      console.error("My Kanban: feedback MCP server failed to start", err);
      new Notice(`My Kanban feedback server couldn't listen on port ${port}.`);
    }
  }

  private async stopServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.serverPort = null;
    if (!server) return;
    // Long-polling wait_for_comment calls would otherwise hold close() open.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
