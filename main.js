const { Modal, Notice, Plugin, Setting } = require("obsidian");

const DEFAULT_COLOR = "#3b82f6";
const RESULT_LIMIT = 60;

function makeColorGroup(paths, color) {
  const escapedPaths = [...paths].sort().map((path) =>
    path.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&").replace(/[\r\n\u2028\u2029]/g, (character) =>
      "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0")
    )
  );
  // The native search compiles regexes with the multiline flag.
  return {
    query: `match-case:path:/(?<![\\s\\S])(?:${escapedPaths.join("|")})(?![\\s\\S])/`,
    color: { a: 1, rgb: Number.parseInt(color.slice(1), 16) },
  };
}

function prioritizeGroup(groups, group) {
  // Obsidian gives the first matching color group priority.
  return [group, ...groups.filter(({ query }) => query !== group.query)];
}

class GraphNodeColors extends Plugin {
  onload() {
    this.addCommand({
      id: "color-global-graph-nodes",
      name: "全局图谱批量着色",
      callback: () => this.openPicker(),
    });
    this.addCommand({
      id: "color-local-graph-nodes",
      name: "当前局部图谱批量着色",
      checkCallback: (checking) => {
        const view = this.app.workspace.activeLeaf?.view;
        if (view?.getViewType() !== "localgraph") return false;
        if (!checking) this.openPicker(view);
        return true;
      },
    });
  }

  openPicker(localView) {
    if (this.saving) {
      new Notice("正在应用图谱颜色，请稍候。");
      return;
    }
    if (!this.getCoreGraph()) {
      new Notice("请先在「设置 → 核心插件」中启用关系图谱。");
      return;
    }
    this.picker?.close();
    this.picker = new NoteColorModal(this, localView);
    this.picker.open();
  }

  onunload() {
    this.picker?.close();
  }

  getCoreGraph() {
    return this.app.internalPlugins?.getEnabledPluginById?.("graph");
  }

  async applyColor(files, color, localView) {
    if (files.some((file) => this.app.vault.getAbstractFileByPath(file.path) !== file)) {
      throw new Error("所选笔记已被删除或替换，请重新打开窗口勾选笔记。");
    }

    const group = makeColorGroup(files.map(({ path }) => path), color);
    if (localView) {
      const isOpen = this.app.workspace.getLeavesOfType("localgraph").some(
        ({ view }) => view === localView
      );
      if (!isOpen) throw new Error("局部图谱已关闭，请重新打开后再着色。");

      const engine = localView.engine;
      if (typeof engine?.getOptions !== "function" || typeof engine.setOptions !== "function") {
        throw new Error("当前 Obsidian 版本的局部图谱接口不兼容。");
      }
      const groups = engine.getOptions().colorGroups;
      if (!Array.isArray(groups)) throw new Error("无法读取局部图谱的颜色组。");

      engine.setOptions({ colorGroups: prioritizeGroup(groups, group) });
      engine.requestUpdateSearch?.run?.();
      return;
    }

    const graph = this.getCoreGraph();
    if (!graph?.options || typeof graph.plugin?.saveData !== "function") {
      throw new Error("无法保存全局图谱配置，请确认关系图谱已启用且 Obsidian 版本兼容。");
    }

    const workspace = this.app.workspace;
    const leaves = workspace.getLeavesOfType("graph").filter((leaf) => !leaf.isDeferred);
    const engines = leaves.map(({ view }) => view.dataEngine);
    if (engines.some((engine) =>
      typeof engine?.getOptions !== "function" ||
      typeof engine.colorGroupOptions?.setColorQueries !== "function" ||
      typeof engine.requestUpdateSearch?.cancel !== "function" ||
      typeof engine.setQuery !== "function"
    )) {
      throw new Error("当前 Obsidian 版本的全局图谱接口不兼容。");
    }

    const activeIndex = leaves.indexOf(workspace.activeLeaf);
    const source = engines[activeIndex] ?? (engines.length === 1 ? engines[0] : null);
    const groups = source?.getOptions().colorGroups ?? graph.options.colorGroups ?? [];
    if (!Array.isArray(groups)) throw new Error("无法读取全局图谱的颜色组。");

    const colorGroups = prioritizeGroup(groups, group);
    const options = { ...graph.options, colorGroups };
    await graph.plugin.saveData(options);
    graph.options = options;

    // Refresh the native controls and search without asking each open pane to save its view options.
    for (const engine of engines) {
      const { search } = engine.getOptions();
      engine.requestUpdateSearch.cancel();
      engine.colorGroupOptions.setColorQueries(colorGroups);
      engine.setQuery(search ? [{ query: search, color: null }, ...colorGroups] : colorGroups);
    }
  }
}

class NoteColorModal extends Modal {
  constructor(plugin, localView) {
    super(plugin.app);
    this.plugin = plugin;
    this.localView = localView;
    this.selected = new Set();
    this.color = DEFAULT_COLOR;
  }

  onOpen() {
    const { contentEl } = this;
    this.setTitle(this.localView ? "当前局部图谱批量着色" : "全局图谱批量着色");
    this.files = this.app.vault.getMarkdownFiles().sort((left, right) =>
      left.basename.localeCompare(right.basename, "zh-CN") || left.path.localeCompare(right.path)
    );

    new Setting(contentEl).setName("搜索笔记").addSearch((search) => {
      this.search = search;
      search.inputEl.setAttribute("aria-label", "搜索笔记");
      search.setPlaceholder("输入笔记名称或路径").onChange(() => this.renderResults());
    });
    this.results = contentEl.createDiv({ cls: "graph-node-colors-results" });
    this.resultMessage = contentEl.createDiv({ cls: "setting-item-description" });

    this.selectionLabel = contentEl.createEl("h4");
    this.selection = contentEl.createDiv({ cls: "graph-node-colors-results" });

    new Setting(contentEl).setName("节点颜色").addColorPicker((picker) => {
      this.colorPicker = picker;
      picker.setValue(this.color).onChange((color) => { this.color = color; });
    });
    this.status = contentEl.createDiv({ cls: "graph-node-colors-status", attr: { role: "status" } });
    new Setting(contentEl).addButton((button) => {
      this.applyButton = button;
      button.setButtonText("应用颜色").setCta().onClick(() => this.apply());
    });

    this.renderResults();
    this.renderSelection();
    this.search.inputEl.focus();
  }

  onClose() {
    this.contentEl.empty();
    if (this.plugin.picker === this) this.plugin.picker = null;
  }

  renderResults() {
    const words = this.search.getValue().trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = this.files.filter(({ path }) => {
      const searchablePath = path.toLowerCase();
      return words.every((word) => searchablePath.includes(word));
    });

    this.results.empty();
    this.checkboxes = new Map();
    for (const file of matches.slice(0, RESULT_LIMIT)) {
      const row = this.results.createEl("label", { cls: "graph-node-colors-row" });
      const checkbox = row.createEl("input", { type: "checkbox" });
      checkbox.checked = this.selected.has(file);
      checkbox.disabled = Boolean(this.saving);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) this.selected.add(file);
        else this.selected.delete(file);
        this.renderSelection();
      });
      this.checkboxes.set(file, checkbox);
      row.createSpan({ text: file.path });
    }

    this.resultMessage.setText(matches.length > RESULT_LIMIT
      ? `共 ${matches.length} 篇，显示前 ${RESULT_LIMIT} 篇。可继续缩小搜索范围。`
      : matches.length ? `找到 ${matches.length} 篇笔记` : "没有匹配的笔记");
  }

  renderSelection() {
    this.selectionLabel.setText(`已选 ${this.selected.size} 篇笔记`);
    this.selection.empty();
    for (const file of this.selected) {
      const row = this.selection.createDiv({ cls: "graph-node-colors-row" });
      row.createSpan({ text: file.path });
      const remove = row.createEl("button", {
        text: "移除",
        attr: { "aria-label": `移除 ${file.path}` },
      });
      remove.disabled = Boolean(this.saving);
      remove.addEventListener("click", () => {
        this.selected.delete(file);
        const checkbox = this.checkboxes.get(file);
        if (checkbox) checkbox.checked = false;
        this.renderSelection();
        this.search.inputEl.focus();
      });
    }
    this.applyButton.setDisabled(Boolean(this.saving) || !this.selected.size);
  }

  async apply() {
    if (this.plugin.saving || !this.selected.size) return;
    this.saving = true;
    this.plugin.saving = true;
    this.search.setDisabled(true);
    this.colorPicker.setDisabled(true);
    this.status.setText("");
    for (const checkbox of this.checkboxes.values()) checkbox.disabled = true;
    this.renderSelection();

    const files = [...this.selected];
    try {
      await this.plugin.applyColor(files, this.color, this.localView);
      new Notice(`已为 ${files.length} 个${this.localView ? "局部" : "全局"}图谱节点设置颜色。`);
      if (this.plugin.picker === this) this.close();
    } catch (error) {
      if (this.plugin.picker !== this) return;
      this.saving = false;
      this.search.setDisabled(false);
      this.colorPicker.setDisabled(false);
      for (const checkbox of this.checkboxes.values()) checkbox.disabled = false;
      this.renderSelection();
      this.status.setText(`应用失败。${error?.message ?? error}`);
    } finally {
      this.plugin.saving = false;
    }
  }
}

module.exports = GraphNodeColors;
