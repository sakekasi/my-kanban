import { App, PluginSettingTab, Setting } from "obsidian";
import type BaseBoardPlugin from "./main";

export class MyKanbanSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: BaseBoardPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const feedback = this.plugin.data_.feedback;
    containerEl.empty();

    new Setting(containerEl).setName("Feedback for Claude Code").setHeading();

    new Setting(containerEl)
      .setName("Enable feedback")
      .setDesc(
        "Adds a Claude column to every board and a feedback mode for commenting on cards, columns and controls.",
      )
      .addToggle((toggle) =>
        toggle.setValue(feedback.enabled).onChange(async (value) => {
          feedback.enabled = value;
          await this.save();
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("Feedback folder")
      .setDesc("Where the #claude feedback notes and their screenshots are saved.")
      .addText((text) =>
        text.setValue(feedback.folder).onChange(async (value) => {
          feedback.folder = value.trim() || "claude-feedback";
          await this.save();
        }),
      );

    new Setting(containerEl)
      .setName("MCP server port")
      .setDesc(`Claude Code connects to ${this.plugin.feedback.mcpUrl}`)
      .addText((text) =>
        text.setValue(String(feedback.port)).onChange(async (value) => {
          const port = Number(value);
          if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
          feedback.port = port;
          await this.save();
        }),
      );

    if (!feedback.enabled) return;
    new Setting(containerEl)
      .setName("Connect Claude Code")
      .setDesc(
        `claude mcp add --transport http kanban-feedback ${this.plugin.feedback.mcpUrl}`,
      )
      .addButton((button) =>
        button.setButtonText("Copy command").onClick(() => {
          void navigator.clipboard.writeText(
            `claude mcp add --transport http kanban-feedback ${this.plugin.feedback.mcpUrl}`,
          );
        }),
      );
  }

  private async save(): Promise<void> {
    await this.plugin.savePluginData();
    await this.plugin.feedback.sync();
  }
}
