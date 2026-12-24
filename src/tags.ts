import { KanbanView } from "./kanban-view";
import {
  CLAUDE_ORANGE,
  CLAUDE_TAG,
  CONFIG_KEY_TAG_COLORS,
  NO_VALUE_COLUMN,
} from "./constants";
import {
  App,
  Modal,
  Platform,
  TFile,
  setIcon,
  setTooltip,
  Setting,
} from "obsidian";
import { TagEditModal } from "./tag-edit-modal";
import { relativeLuminance } from "./color-utils";

const TAG_MIME = "application/x-base-board-tag";

export class Tags {
  private view: KanbanView;
  public activeFilters: Set<string> = new Set();
  private tagDropTarget: HTMLElement | null = null;

  constructor(view: KanbanView) {
    this.view = view;
  }

  public getColors(): Record<string, string> {
    const raw = this.view.config?.get(CONFIG_KEY_TAG_COLORS);
    return raw && typeof raw === "object"
      ? (raw as Record<string, string>)
      : {};
  }

  public getDeterministicColor(tag: string): string {
    const DEFAULT_COLORS = [
      "#f87168", // Red
      "#fbbc04", // Orange
      "#fcc934", // Yellow
      "#34a853", // Green
      "#4285f4", // Blue
      "#a142f4", // Purple
      "#f442a1", // Pink
      "#20c997", // Teal
      "#fd7e14", // Orange
      "#6f42c1", // Indigo
    ];
    let hash = 0;
    for (let i = 0; i < tag.length; i++) {
      hash = tag.charCodeAt(i) + ((hash << 5) - hash);
    }
    return (
      DEFAULT_COLORS[Math.abs(hash) % DEFAULT_COLORS.length] ||
      DEFAULT_COLORS[0]
    );
  }

  public getColorForTag(tag: string): string {
    if (tag === CLAUDE_TAG) return CLAUDE_ORANGE;
    const customColors = this.getColors();
    return customColors[tag] || this.getDeterministicColor(tag);
  }

  public setColor(tag: string, color: string): void {
    const colors = this.getColors();
    if (color) {
      colors[tag] = color;
    } else {
      delete colors[tag];
    }
    this.view.config?.set(CONFIG_KEY_TAG_COLORS, colors);
    this.view.scheduleRender();
  }

  public extractTagsFromFile(file: TFile): string[] {
    const cache = this.view.app.metadataCache.getFileCache(file);
    const tags = (cache?.frontmatter?.tags ??
      cache?.frontmatter?.tag) as unknown;
    let fileTags: string[] = [];
    if (Array.isArray(tags)) {
      fileTags = tags.filter((t): t is string => typeof t === "string");
    } else if (typeof tags === "string") {
      fileTags = tags
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t);
    }
    // Strip '#' prefix — Obsidian's MetadataCache sometimes normalises
    // frontmatter tags with a leading '#' (e.g. "#my-tag" instead of "my-tag").
    return fileTags.map((t) => (t.startsWith("#") ? t.slice(1) : t));
  }

  public promptEditTags(file: TFile): void {
    const currentTags = this.extractTagsFromFile(file);
    new TagEditModal(this.view.app, currentTags, this, (newTags: string[]) => {
      void this.view.app.fileManager.processFrontMatter(
        file,
        (fm: Record<string, unknown>) => {
          if (newTags.length === 0) {
            delete fm.tags;
            delete fm.tag;
          } else {
            fm.tags = newTags;
          }
        },
      );
    }).open();
  }

  public async addTagToFile(file: TFile, tag: string): Promise<void> {
    const currentTags = this.extractTagsFromFile(file);
    if (currentTags.includes(tag)) return;
    await this.view.app.fileManager.processFrontMatter(
      file,
      (fm: Record<string, unknown>) => {
        delete fm.tag;
        fm.tags = [...currentTags, tag];
      },
    );
  }

  // Pill drags carry TAG_MIME, which DragDropManager ignores (its dragType
  // stays null), so tag drops never move cards. Registered once per container.
  private initTagDrop(container: HTMLElement): void {
    if (this.tagDropTarget === container) return;
    this.tagDropTarget = container;

    // A card, or a column header (which sets the column's tag).
    const cardUnder = (e: DragEvent): HTMLElement | null => {
      if (!e.dataTransfer?.types.includes(TAG_MIME)) return null;
      const target = e.target as HTMLElement;
      const el =
        target.closest(".base-board-card") ??
        target.closest(".base-board-column-header");
      return el instanceof HTMLElement ? el : null;
    };
    const clearHighlight = () =>
      container
        .querySelectorAll(".base-board-card--tag-drop")
        .forEach((el) => el.classList.remove("base-board-card--tag-drop"));

    container.addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types.includes(TAG_MIME)) return;
      const cardEl = cardUnder(e);
      if (cardEl?.hasClass("base-board-card--tag-drop")) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        return;
      }
      clearHighlight();
      if (!cardEl) {
        e.dataTransfer.dropEffect = "none";
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      cardEl.addClass("base-board-card--tag-drop");
    });
    container.addEventListener("dragleave", (e) => {
      if (e.relatedTarget instanceof Node && container.contains(e.relatedTarget))
        return;
      clearHighlight();
    });
    container.addEventListener("dragend", clearHighlight);
    container.addEventListener("drop", (e) => {
      const cardEl = cardUnder(e);
      clearHighlight();
      if (!cardEl) return;
      e.preventDefault();
      const tag = e.dataTransfer?.getData(TAG_MIME);
      if (!tag) return;
      if (cardEl.hasClass("base-board-column-header")) {
        const columnName = cardEl.closest<HTMLElement>(".base-board-column")
          ?.dataset.columnName;
        if (!columnName || columnName === NO_VALUE_COLUMN) return;
        this.view.setColumnTag(columnName, tag);
        return;
      }
      const path = cardEl.dataset.filePath;
      if (!path) return;
      const file = this.view.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) return;
      void this.addTagToFile(file, tag);
    });
  }

  public renderFilterBar(container: HTMLElement): HTMLElement | null {
    const allTags = new Set<string>();

    for (const group of this.view.currentGroups) {
      for (const entry of group.entries) {
        if (entry.file instanceof TFile) {
          const fileTags = this.extractTagsFromFile(entry.file);
          fileTags.forEach((t) => allTags.add(t));
        }
      }
    }

    // Insert before the board
    const boardEl = container.querySelector(".base-board-board");
    if (!boardEl) return null;

    const barEl = container.createDiv({ cls: "base-board-filter-bar" });
    container.insertBefore(barEl, boardEl);
    this.initTagDrop(container);

    // Feedback mode's button lives in this bar, so keep it even with no tags.
    if (allTags.size === 0 && this.activeFilters.size === 0) {
      if (this.view.plugin.feedback.enabled) return barEl;
      barEl.remove();
      return null;
    }

    const titleEl = barEl.createSpan({
      cls: "base-board-filter-title",
      text: "Filters:",
    });
    setIcon(titleEl, "lucide-filter");

    const tagsArray = Array.from(allTags).sort();

    // Also include any active filters that might not be in the current cards
    for (const activeTag of this.activeFilters) {
      if (!allTags.has(activeTag)) tagsArray.push(activeTag);
    }

    for (const tag of tagsArray) {
      const pill = barEl.createSpan({ cls: "base-board-filter-pill" });
      pill.textContent = tag;
      pill.draggable = !Platform.isMobile;
      pill.addEventListener("dragstart", (e) => {
        if (!e.dataTransfer) return;
        e.dataTransfer.effectAllowed = "copy";
        e.dataTransfer.setData(TAG_MIME, tag);
        e.dataTransfer.setData("text/plain", `#${tag}`);
      });

      const tagColor = this.getColorForTag(tag);
      if (tagColor) {
        pill.style.setProperty("--tag-color", tagColor);
        if (relativeLuminance(tagColor) === "dark") {
          pill.addClass("base-board-filter-pill-light");
        } else {
          pill.addClass("base-board-filter-pill-dark");
        }
      }

      if (this.activeFilters.has(tag)) {
        pill.addClass("is-active");
      }

      setTooltip(
        pill,
        "Click to filter · Drag onto a card to add, or a column header to tag the column · Right-click to change color",
        { delay: 0 },
      );

      pill.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        new ColorPickerModal(this.view.app, tag, tagColor, (color) =>
          this.setColor(tag, color),
        ).open();
      });

      pill.addEventListener("click", () => {
        if (this.activeFilters.has(tag)) {
          this.activeFilters.delete(tag);
        } else {
          this.activeFilters.add(tag);
        }
        this.view.scheduleRender();
      });
    }

    if (this.activeFilters.size > 0) {
      const clearBtn = barEl.createSpan({
        cls: "base-board-filter-clear",
        text: "Clear",
      });
      clearBtn.addEventListener("click", () => {
        this.activeFilters.clear();
        this.view.scheduleRender();
      });
    }
    return barEl;
  }
}

// ---------------------------------------------------------------------------
//  Color picker modal — uses Obsidian Modal for proper focus/Escape handling
// ---------------------------------------------------------------------------

export class ColorPickerModal extends Modal {
  private tag: string;
  private currentColor: string;
  private onChange: (color: string) => void;

  constructor(
    app: App,
    tag: string,
    currentColor: string,
    onChange: (color: string) => void,
  ) {
    super(app);
    this.tag = tag;
    this.currentColor = currentColor;
    this.onChange = onChange;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: `Color for "${this.tag}"` });

    new Setting(contentEl).setName("Tag color").addColorPicker((color) => {
      color.setValue(this.currentColor);
      color.onChange((value) => {
        this.currentColor = value;
        this.onChange(value);
      });
    });

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText("Reset to default").onClick(() => {
          this.onChange("");
          this.close();
        });
        btn.buttonEl.classList.add("mod-warning");
      })
      .addButton((btn) => {
        btn
          .setButtonText("Done")
          .setCta()
          .onClick(() => this.close());
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class ColumnTagModal extends Modal {
  private tag: string;
  private onSubmit: (tag: string | null) => void;

  constructor(app: App, tag: string, onSubmit: (tag: string | null) => void) {
    super(app);
    this.tag = tag;
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Column tag" });
    contentEl.createEl("p", {
      text: "Cards moved into or created in this column get this tag. It stays when they move out.",
      cls: "setting-item-description",
    });

    new Setting(contentEl).setName("Tag").addText((text) => {
      text.setValue(this.tag).setPlaceholder("e.g. urgent");
      text.onChange((value) => (this.tag = value.trim().replace(/^#/, "")));
      text.inputEl.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        this.submit(this.tag || null);
      });
    });

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText("Remove").onClick(() => this.submit(null));
        btn.buttonEl.classList.add("mod-warning");
      })
      .addButton((btn) =>
        btn
          .setButtonText("Save")
          .setCta()
          .onClick(() => this.submit(this.tag || null)),
      );
  }

  private submit(tag: string | null): void {
    this.onSubmit(tag);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
