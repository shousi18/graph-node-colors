const { Modal, Notice, Plugin, Setting, WorkspaceLeaf } = require("obsidian");

const DEFAULT_COLOR = "#3b82f6";
const RESULT_LIMIT = 60;
// The native search compiles regexes with the multiline flag.
const EXACT_PATH_PREFIX = "match-case:path:/(?<![\\s\\S])(?:";
const EXACT_PATH_SUFFIX = ")(?![\\s\\S])/";

class NativeColorGroupsChanged extends Error {}

function makeColorGroup(paths, color) {
  const escapedPaths = [...paths].sort().map((path) =>
    path.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&").replace(/[\r\n\u2028\u2029]/g, (character) =>
      "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0")
    )
  );
  return {
    query: `${EXACT_PATH_PREFIX}${escapedPaths.join("|")}${EXACT_PATH_SUFFIX}`,
    color: { a: 1, rgb: Number.parseInt(color.slice(1), 16) },
  };
}

function readExactPaths(query) {
  if (typeof query !== "string" ||
    !query.startsWith(EXACT_PATH_PREFIX) || !query.endsWith(EXACT_PATH_SUFFIX)) return null;

  const encoded = query.slice(EXACT_PATH_PREFIX.length, -EXACT_PATH_SUFFIX.length);
  const parts = encoded.match(/(?:\\[\s\S]|[^\\|])+/g) ?? [];
  const paths = parts.map((part) => part.replace(
    /\\u(000a|000d|2028|2029)|\\([\s\S])/g,
    (_, code, character) => code ? String.fromCharCode(Number.parseInt(code, 16)) : character
  ));
  if (!paths.length || new Set(paths).size !== paths.length) return null;
  return makeColorGroup(paths, DEFAULT_COLOR).query === query ? paths : null;
}

function colorHex(group) {
  return "#" + (group.color?.rgb ?? 0).toString(16).padStart(6, "0");
}

function groupSignature(group) {
  return JSON.stringify([group.query, group.color?.a ?? 1, group.color?.rgb ?? 0]);
}

function groupsSignature(groups) {
  return JSON.stringify(groups.map(groupSignature));
}

function sortFiles(files) {
  return [...files].sort((left, right) =>
    left.basename.localeCompare(right.basename, "zh-CN") || left.path.localeCompare(right.path)
  );
}

function matchesPathSearch(path, words) {
  const searchablePath = path.toLowerCase();
  return words.every((word) => searchablePath.includes(word));
}

function searchWords(query) {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function indexedGroups(groups) {
  return groups.map((group, index) => {
    const paths = readExactPaths(group.query);
    return { group, index, paths, pathSet: paths && new Set(paths), members: [] };
  });
}

function canExcludeFromManualQuery(query) {
  if (typeof query !== "string") return null;
  // Keep the edit to literal path and file operators where wrapping preserves scope.
  const literal = /^(?:path|file):(?:"[^"\\\r\n\u2028\u2029]+"|[\p{L}\p{N}._][\p{L}\p{N}._/-]*)$/iu;
  if (literal.test(query)) return { base: query, paths: [] };
  const separator = ") -(";
  const boundary = query.indexOf(separator + EXACT_PATH_PREFIX);
  if (!query.startsWith("(") || !query.endsWith(")") || boundary < 0) return null;
  const base = query.slice(1, boundary);
  const paths = readExactPaths(query.slice(boundary + separator.length, -1));
  return paths && literal.test(base) ? { base, paths } : null;
}

function groupOperations(entry) {
  if (entry.paths) {
    return {
      type: "精确路径成员组",
      actions: "插件内编辑",
      description: "可改颜色、增减原始成员（含暂未生效的成员），也可移除单篇生效笔记。",
      editable: true,
      removable: true,
    };
  }

  const { query } = entry.group;
  const scope = entry.manualScope;
  let type = query ? "原生查询" : "空查询";
  if (scope) {
    type = /^file:/i.test(scope.base) ? "文件名查询" : "路径查询";
    if (scope.paths.length) type += " · 排除 " + scope.paths.length + " 个路径";
  } else if (typeof query === "string" && /^\s*\[[^[\]\r\n]+\]\s*$/.test(query)) {
    type = "属性查询";
  }
  const removable = Boolean(scope && entry.matcher);
  return {
    type,
    actions: removable ? "单篇移除 · 原生设置编辑" : "原生设置编辑",
    description: removable
      ? "移除单篇笔记会在查询中排除该完整路径。编辑整条查询请点击「定位原组」。"
      : "请点击「定位原组」在原生图谱设置中维护这条查询。",
    editable: false,
    removable,
  };
}

function removeExactMember(group, paths, path) {
  const remaining = paths.filter((member) => member !== path);
  return remaining.length ? { ...group, query: makeColorGroup(remaining, DEFAULT_COLOR).query } : null;
}

function newPaneChange(previous, current) {
  const native = groupsSignature(current.groups);
  return [...current.panes].some(([engine, pane]) => {
    const signature = groupsSignature(pane.colorGroups);
    const prior = previous.panes.get(engine);
    return signature !== native && (!prior || signature !== groupsSignature(prior.colorGroups));
  });
}

function isSameTarget(target, state) {
  const current = state.groups[target.index];
  if (!current || groupSignature(current) !== target.signature) return false;
  const ambiguous = target.ambiguous ||
    state.groups.filter((group) => groupSignature(group) === target.signature).length > 1;
  return !ambiguous || groupsSignature(state.groups) === target.groupsSignature;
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
    this.picker = localView ? new NoteColorModal(this, localView) : new GlobalColorModal(this);
    this.picker.open();
  }

  onunload() {
    this.picker?.close();
  }

  getCoreGraph() {
    return this.app.internalPlugins?.getEnabledPluginById?.("graph");
  }

  async applyLocalColor(files, color, localView) {
    if (files.some((file) => this.app.vault.getAbstractFileByPath(file.path) !== file)) {
      throw new Error("所选笔记已被删除或替换，请重新打开窗口勾选笔记。");
    }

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

    const group = makeColorGroup(files.map(({ path }) => path), color);
    engine.setOptions({ colorGroups: prioritizeGroup(groups, group) });
    engine.requestUpdateSearch?.run?.();
  }

  readGlobalGraph() {
    const graph = this.getCoreGraph();
    if (!graph?.options || typeof graph.plugin?.saveData !== "function") {
      throw new Error("无法读取全局图谱配置，请确认关系图谱已启用且 Obsidian 版本兼容。");
    }

    const options = graph.options;
    const nativeGroups = options.colorGroups ?? [];
    if (!Array.isArray(nativeGroups)) throw new Error("无法读取全局图谱的颜色组。");
    const groups = nativeGroups.map((group) => group.color
      ? { ...group, color: { ...group.color } }
      : { ...group });

    const panes = new Map();
    for (const leaf of this.app.workspace.getLeavesOfType("graph")) {
      if (leaf.isDeferred) continue;
      const engine = leaf.view.dataEngine;
      if (typeof engine?.getOptions !== "function" ||
        typeof engine.colorGroupOptions?.setColorQueries !== "function" ||
        typeof engine.requestUpdateSearch?.cancel !== "function" ||
        typeof engine.setQuery !== "function") {
        throw new Error("当前 Obsidian 版本的全局图谱接口不兼容。");
      }
      const paneOptions = engine.getOptions();
      if (!Array.isArray(paneOptions.colorGroups)) throw new Error("无法读取图谱窗格的颜色组。");
      panes.set(engine, paneOptions);
    }
    return { graph, options, groups, panes };
  }

  async getNativeSetQuery(state) {
    if (this.nativeSetQuery) return this.nativeSetQuery;
    const engine = state.panes.keys().next().value;
    if (engine) {
      this.nativeSetQuery = engine.setQuery;
      return this.nativeSetQuery;
    }

    // Use the registered factory on a detached leaf when no graph is open.
    const factory = this.app.viewRegistry?.getViewCreatorByType?.("graph");
    if (typeof factory !== "function" || typeof WorkspaceLeaf !== "function") return null;
    const view = factory(new WorkspaceLeaf(this.app));
    try {
      if (typeof view.dataEngine?.setQuery === "function") {
        this.nativeSetQuery = view.dataEngine.setQuery;
      }
    } finally {
      await view.onClose?.();
    }
    return this.nativeSetQuery;
  }

  compileNativeQuery(setQuery, query) {
    if (!setQuery) return null;
    const compiled = {};
    let matcher;
    // Capture the native parser's output before it schedules the graph's search.
    const receiver = {
      app: this.app,
      queue: null,
      set searchQueries(value) {
        matcher = value?.[0]?.query;
        throw compiled;
      },
      set fileFilter(_) { throw compiled; },
    };
    try {
      setQuery.call(receiver, [{ query, color: { a: 1, rgb: 0 } }]);
    } catch (error) {
      if (error !== compiled) return null;
    }
    if (typeof matcher?.match !== "function" || !matcher.requiredInputs ||
      Object.keys(matcher.requiredInputs).some((input) => input !== "content")) return null;
    return matcher;
  }

  async buildColorIndex(state, files = this.app.vault.getMarkdownFiles()) {
    const groups = indexedGroups(state.groups);
    const byPath = new Map();
    const uncolored = [];
    const unknown = [];
    const needsNative = groups.some((entry) => !entry.paths && entry.group.query);
    let setQuery;
    if (needsNative) {
      try {
        setQuery = await this.getNativeSetQuery(state);
      } catch {
        // Unavailable internal APIs leave only affected notes unverified.
      }
    }
    for (const entry of groups) {
      if (!entry.paths && entry.group.query) {
        entry.matcher = this.compileNativeQuery(setQuery, entry.group.query);
        entry.manualScope = canExcludeFromManualQuery(entry.group.query);
      }
    }

    const sorted = sortFiles(files);
    for (let start = 0; start < sorted.length; start += 32) {
      const batch = sorted.slice(start, start + 32);
      const results = await Promise.all(batch.map((file) => this.findEffectiveGroup(file, groups)));
      for (const result of results) {
        byPath.set(result.path, result);
        if (result.kind === "colored") result.entry.members.push(result);
        else if (result.kind === "uncolored") uncolored.push(result.file);
        else unknown.push(result);
      }
    }
    return { groups, byPath, uncolored, unknown };
  }

  async findEffectiveGroup(file, groups) {
    const path = file.path;
    const record = { file, path, mtime: file.stat?.mtime };
    let content;
    let cacheAvailable;
    for (const entry of groups) {
      if (entry.pathSet) {
        if (entry.pathSet.has(path)) return { ...record, kind: "colored", entry };
      } else if (entry.group.query && !/^ *$/.test(entry.group.query)) {
        try {
          const matcher = entry.matcher;
          if (!matcher) return { ...record, kind: "unknown", entry };
          if (!entry.manualScope) {
            cacheAvailable ??= Boolean(this.app.metadataCache.getFileCache(file));
            if (!cacheAvailable) return { ...record, kind: "unknown", entry };
          }
          if (matcher.requiredInputs.content && content === undefined) {
            content = await this.app.vault.cachedRead(file);
          }
          if (matcher.match(file, matcher.requiredInputs.content ? content : "")) {
            return { ...record, kind: "colored", entry };
          }
        } catch {
          return { ...record, kind: "unknown", entry };
        }
      }
    }
    return { ...record, kind: "uncolored" };
  }

  async excludeManualMember(state, entry, path) {
    const original = entry.manualScope;
    if (!original) throw new Error("请在原生图谱设置中修改此规则。");
    const exact = makeColorGroup([...new Set([...original.paths, path])], DEFAULT_COLOR).query;
    const query = "(" + original.base + ") -(" + exact + ")";
    const setQuery = await this.getNativeSetQuery(state);
    const before = this.compileNativeQuery(setQuery, entry.group.query);
    const after = this.compileNativeQuery(setQuery, query);
    if (!before || !after || before.requiredInputs.content || after.requiredInputs.content) {
      throw new Error("无法验证排除条件。请在原生图谱设置中修改此规则。");
    }
    let removed = false;
    for (const file of this.app.vault.getFiles()) {
      const wasMatched = Boolean(before.match(file, ""));
      const isMatched = Boolean(after.match(file, ""));
      if (file.path === path) removed = wasMatched && !isMatched;
      else if (wasMatched !== isMatched) {
        throw new Error("排除条件会影响其他文件。请在原生图谱设置中修改此规则。");
      }
    }
    if (!removed) throw new Error("无法验证所选笔记的排除条件。请在原生图谱设置中修改此规则。");
    return { ...entry.group, query };
  }

  async saveGlobalGroups(state, colorGroups) {
    const { graph, options, panes } = state;
    const nextOptions = { ...options, colorGroups };
    const refresh = (engine, search, groups) => {
      engine.requestUpdateSearch.cancel();
      engine.colorGroupOptions.setColorQueries(groups);
      engine.setQuery(search ? [{ query: search, color: null }, ...groups] : groups);
    };

    // Keep every open pane current before the asynchronous native save can yield.
    graph.options = nextOptions;
    try {
      for (const [engine, pane] of panes) refresh(engine, pane.search, colorGroups);
      await graph.plugin.saveData(nextOptions);
      const expected = groupsSignature(colorGroups);
      const stored = await graph.plugin.loadData?.();
      if (groupsSignature(graph.options.colorGroups ?? []) !== expected) {
        throw new NativeColorGroupsChanged("保存期间原生颜色组已变化。");
      }
      if (graph.plugin.loadData && (!Array.isArray(stored?.colorGroups) ||
        groupsSignature(stored.colorGroups) !== expected)) {
        throw new Error("未能验证写入原生图谱配置。");
      }
    } catch (error) {
      if (graph.options === nextOptions) {
        graph.options = options;
        for (const [engine, pane] of panes) {
          const current = engine.getOptions();
          if (groupsSignature(current.colorGroups) === groupsSignature(colorGroups)) {
            refresh(engine, current.search, pane.colorGroups);
          }
        }
      }
      throw error;
    }
  }
}

class NoteColorModal extends Modal {
  constructor(plugin, localView) {
    super(plugin.app);
    this.plugin = plugin;
    this.localView = localView;
  }

  onOpen() {
    this.openNotePicker("当前局部图谱批量着色", "应用颜色");
  }

  openNotePicker(title, buttonText, paths = [], color = DEFAULT_COLOR, view = {}) {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle(title);
    this.createPickerHeader(contentEl);
    this.files = view.files ?? sortFiles(this.app.vault.getMarkdownFiles());
    const filesByPath = new Map(this.files.map((file) => [file.path, file]));
    this.describeMember = view.describeMember;
    // Keep the original paths stable even if a note moves during this edit.
    this.originalMembers = view.describeMember ? paths.map((path) => ({ path })) : null;
    this.selected = new Set(this.originalMembers ?? paths.map((path) =>
      filesByPath.get(path) ?? this.app.vault.getFileByPath(path) ?? { path }
    ));
    this.color = color;

    if (this.originalMembers) {
      contentEl.createEl("h4", { text: "本组成员" });
      this.memberList = contentEl.createDiv({ cls: "graph-node-colors-results" });
    }
    const searchSetting = new Setting(contentEl).setName(this.originalMembers ? "添加笔记" : "搜索笔记");
    if (this.originalMembers) {
      searchSetting.setDesc("仅显示未着色的笔记。");
    }
    searchSetting.addSearch((search) => {
      this.search = search;
      search.inputEl.setAttribute("aria-label", this.originalMembers ? "搜索可添加的笔记" : "搜索笔记");
      search.setPlaceholder("输入笔记名称或路径").setValue(view.query ?? "")
        .onChange(() => this.renderResults());
    });
    this.results = contentEl.createDiv({ cls: "graph-node-colors-results" });
    this.resultMessage = contentEl.createDiv({ cls: "setting-item-description" });

    this.selectionLabel = contentEl.createEl("h4");
    this.selection = contentEl.createDiv({ cls: "graph-node-colors-results" });

    new Setting(contentEl).setName("节点颜色").addColorPicker((picker) => {
      this.colorPicker = picker;
      picker.setValue(this.color).onChange((color) => {
        this.color = color;
        this.updateApplyButton();
      });
    });
    this.status = contentEl.createDiv({ cls: "graph-node-colors-status", attr: { role: "status" } });
    const actions = new Setting(contentEl);
    this.addFormActions(actions);
    actions.addButton((button) => {
      this.applyButton = button;
      button.setButtonText(buttonText).setCta().onClick(() => this.apply());
    });

    this.renderResults();
    this.renderSelection();
    this.search.inputEl.focus();
  }

  createPickerHeader() {}

  addFormActions() {}

  onClose() {
    this.contentEl.empty();
    if (this.plugin.picker === this) this.plugin.picker = null;
  }

  renderResults() {
    const words = searchWords(this.search.getValue());
    const matches = this.files.filter(({ path }) => matchesPathSearch(path, words));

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
    let selected = [...this.selected];
    if (this.originalMembers) {
      this.renderOriginalMembers();
      const original = new Set(this.originalMembers);
      selected = selected.filter((file) => !original.has(file));
    }
    this.selectionLabel.setText(
      (this.originalMembers ? "待添加 " : "已选 ") + selected.length + " 篇笔记"
    );
    this.selection.empty();
    for (const file of selected) {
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
    this.updateApplyButton();
  }

  renderOriginalMembers() {
    this.memberList.empty();
    for (const member of this.originalMembers) {
      const retained = this.selected.has(member);
      const row = this.memberList.createDiv({ cls: "graph-node-colors-row" });
      const text = row.createSpan({ text: member.path });
      const detail = retained ? this.describeMember(member.path) : "待移除";
      if (detail) text.createEl("small", { text: detail, cls: "graph-node-colors-member-detail" });
      const action = retained ? "移除" : "撤销移除";
      const button = row.createEl("button", {
        text: action,
        attr: { "aria-label": action + " " + member.path },
      });
      button.disabled = Boolean(this.saving);
      button.addEventListener("click", () => {
        if (retained) this.selected.delete(member);
        else this.selected.add(member);
        this.renderSelection();
        this.search.inputEl.focus();
      });
    }
  }

  updateApplyButton() {
    this.applyButton.setDisabled(Boolean(this.saving) || !this.selected.size);
  }

  apply() {
    const files = [...this.selected];
    return this.saveForm(
      () => this.plugin.applyLocalColor(files, this.color, this.localView),
      () => {
        new Notice("已为 " + files.length + " 个局部图谱节点设置颜色。");
        this.close();
      }
    );
  }

  async saveForm(save, onSaved) {
    if (this.plugin.saving || !this.selected.size) return;
    this.saving = true;
    this.plugin.saving = true;
    this.status.setText("");
    this.setFormDisabled(true);

    try {
      await save();
      if (this.plugin.picker === this) onSaved();
    } catch (error) {
      if (this.plugin.picker !== this) return;
      this.saving = false;
      this.setFormDisabled(false);
      this.status.setText("保存失败。" + (error?.message ?? error));
    } finally {
      this.saving = false;
      this.plugin.saving = false;
    }
  }

  setFormDisabled(disabled) {
    this.search.setDisabled(disabled);
    this.colorPicker.setDisabled(disabled);
    this.cancelButton?.setDisabled(disabled);
    for (const checkbox of this.checkboxes.values()) checkbox.disabled = disabled;
    this.renderSelection();
  }
}

function showColor(container, group) {
  const color = colorHex(group);
  const swatch = container.createSpan({
    cls: "graph-node-colors-swatch",
    attr: { "aria-hidden": "true" },
  });
  swatch.style.setProperty("--graph-node-colors-swatch", color);
  container.createSpan({ text: color, cls: "graph-node-colors-hex" });
}

class GlobalColorModal extends NoteColorModal {
  constructor(plugin) {
    super(plugin);
    this.mode = "uncolored";
    this.draft = { paths: [], color: DEFAULT_COLOR, query: "" };
    this.coloredQuery = "";
    this.expanded = new Set();
  }

  onOpen() {
    this.setTitle("全局图谱批量着色");
    this.status = this.contentEl.createDiv({ attr: { role: "status" } });
    void this.refreshIndex();
  }

  rememberDraft() {
    if (this.mode !== "uncolored" || !this.search) return;
    this.draft = {
      paths: [...this.selected].map(({ path }) => path),
      color: this.color,
      query: this.search.getValue(),
    };
  }

  async refreshIndex(message = "", mode = this.mode) {
    if (this.indexing) return;
    this.rememberDraft();
    this.indexing = true;
    this.status.setText("正在核对全局图谱颜色…");
    try {
      let state = this.plugin.readGlobalGraph();
      let index = await this.plugin.buildColorIndex(state);
      let latest = this.plugin.readGlobalGraph();
      if (groupsSignature(state.groups) !== groupsSignature(latest.groups)) {
        state = latest;
        index = await this.plugin.buildColorIndex(state);
        latest = this.plugin.readGlobalGraph();
      }
      if (groupsSignature(state.groups) !== groupsSignature(latest.groups) ||
        newPaneChange(state, latest)) {
        throw new Error("原生颜色组正在变化，请刷新后重试。");
      }
      if (this.plugin.picker !== this) return;
      this.state = latest;
      this.index = index;
      this.draft.paths = this.draft.paths.filter((path) =>
        index.byPath.get(path)?.kind === "uncolored"
      );
      const retainEdit = mode === "edit" && isSameTarget(this.target, latest);
      this.mode = mode === "edit" && !retainEdit ? "colored" : mode;
      const feedback = typeof message === "function" ? message(index, latest) : message;
      if (retainEdit) this.refreshEditCandidates();
      else this.renderPage();
      this.status.setText(feedback);
    } catch (error) {
      if (this.plugin.picker !== this) return;
      this.status.setText(error.message);
      if (!this.index) {
        const retry = this.contentEl.createEl("button", { text: "重新读取" });
        retry.addEventListener("click", () => {
          retry.remove();
          void this.refreshIndex();
        });
      }
    } finally {
      this.indexing = false;
    }
  }

  switchPage(mode) {
    if (this.saving || this.indexing || mode === this.mode) return;
    this.rememberDraft();
    this.mode = mode;
    this.renderPage();
  }

  renderPage() {
    if (this.mode === "uncolored") {
      const { paths, color, query } = this.draft;
      this.openNotePicker("全局图谱批量着色", "新建颜色组", paths, color, {
        files: this.index.uncolored, query,
      });
    } else {
      this.showColored();
    }
  }

  createPickerHeader(container) {
    if (this.mode === "uncolored") this.showNavigation(container);
  }

  showNavigation(container) {
    const tabs = container.createDiv({ cls: "graph-node-colors-tabs" });
    const { byPath, uncolored, unknown } = this.index;
    const counts = { uncolored: uncolored.length, colored: byPath.size - uncolored.length - unknown.length };
    for (const [mode, label] of [["uncolored", "未着色"], ["colored", "已着色"]]) {
      const active = this.mode === mode;
      const button = tabs.createEl("button", {
        text: label + "（" + counts[mode] + "）",
        cls: active ? "mod-cta" : "",
        attr: { "aria-pressed": String(active) },
      });
      button.addEventListener("click", () => this.switchPage(mode));
    }
    const refresh = tabs.createEl("button", { text: "刷新" });
    refresh.addEventListener("click", () => {
      if (!this.saving) void this.refreshIndex();
    });

    if (unknown.length) {
      const details = container.createEl("details", { cls: "graph-node-colors-unverified" });
      details.createEl("summary", {
        text: unknown.length + " 篇笔记的规则暂无法核实，已跳过选色。",
      });
      const list = details.createEl("ul", { cls: "graph-node-colors-members" });
      for (const { path, entry } of unknown.slice(0, RESULT_LIMIT)) {
        list.createEl("li", { text: path + "（第 " + (entry.index + 1) + " 组）" });
      }
      if (unknown.length > RESULT_LIMIT) details.createDiv({ text: "仅显示前 " + RESULT_LIMIT + " 篇。" });
    }
  }

  showColored() {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("全局图谱批量着色");
    this.showNavigation(contentEl);
    new Setting(contentEl).setName("搜索已着色笔记").addSearch((search) => {
      search.inputEl.setAttribute("aria-label", "搜索已着色笔记");
      search.setPlaceholder("输入笔记名称或路径").setValue(this.coloredQuery).onChange((query) => {
        this.coloredQuery = query;
        this.renderColoredGroups();
      });
    });
    this.coloredList = contentEl.createDiv({ cls: "graph-node-colors-groups" });
    this.status = contentEl.createDiv({ cls: "graph-node-colors-status", attr: { role: "status" } });
    this.renderColoredGroups();
  }

  renderColoredGroups() {
    const words = searchWords(this.coloredQuery);
    this.coloredList.empty();
    let matches = 0;
    for (const entry of this.index.groups) {
      const members = entry.members.filter(({ path }) => matchesPathSearch(path, words));
      if (words.length && !members.length) continue;
      matches += members.length;
      this.renderColoredGroup(entry, members);
    }
    if (words.length || !this.index.groups.length) {
      const line = matches ? "找到 " + matches + " 篇已着色笔记。" : "没有匹配的已着色笔记。";
      this.coloredList.createDiv({ text: line, cls: "setting-item-description" });
    }
  }

  renderColoredGroup(entry, members) {
    const { index, group, paths } = entry;
    const target = this.targetFor(index, paths);
    const operations = groupOperations(entry);
    const details = this.coloredList.createEl("details", { cls: "graph-node-colors-group" });
    details.open = Boolean(this.coloredQuery) || this.expanded.has(index);
    const summary = details.createEl("summary");
    const heading = summary.createSpan({ cls: "graph-node-colors-group-summary" });
    heading.createSpan({ text: "第 " + (index + 1) + " 组 · " + members.length + " 篇生效" });
    showColor(heading, group);
    heading.createSpan({ text: operations.type, cls: "graph-node-colors-rule-type" });
    heading.createSpan({ text: operations.actions, cls: "graph-node-colors-rule-actions" });
    const body = details.createDiv();
    const renderBody = () => {
      if (!body.childElementCount) this.renderGroupMembers(body, target, entry, members, operations);
    };
    details.addEventListener("toggle", () => {
      if (details.open) {
        this.expanded.add(index);
        renderBody();
      } else {
        this.expanded.delete(index);
      }
    });
    if (details.open) renderBody();
  }

  renderGroupMembers(body, target, entry, members, operations) {
    const { index, group, paths } = entry;
    const actions = body.createDiv({ cls: "graph-node-colors-group-actions" });
    const locate = actions.createEl("button", { text: "定位原组" });
    locate.addEventListener("click", () => {
      if (!this.saving && !this.indexing) void this.locateNativeGroup(target);
    });
    body.createDiv({ text: operations.description, cls: "setting-item-description" });
    if (operations.editable) {
      const edit = actions.createEl("button", {
        text: "编辑",
        attr: { "aria-label": "编辑第 " + (index + 1) + " 组" },
      });
      edit.addEventListener("click", () => {
        if (!this.saving && !this.indexing) this.openEdit(target);
      });
      for (const path of paths) {
        if (!this.app.vault.getFileByPath(path)) {
          const row = body.createDiv({ cls: "graph-node-colors-row" });
          row.createSpan({ text: path + "（路径失效）" });
        }
      }
    } else {
      body.createEl("code", { text: group.query || "（空查询）" });
    }
    for (const { path, file } of members.slice(0, RESULT_LIMIT)) {
      const row = body.createDiv({ cls: "graph-node-colors-row" });
      row.createSpan({ text: path });
      if (operations.removable) {
        const remove = row.createEl("button", {
          text: "从此组移除",
          attr: { "aria-label": "从第 " + (index + 1) + " 组移除 " + path },
        });
        remove.addEventListener("click", () => void this.removeMember(target, path, file));
      }
    }
    if (members.length > RESULT_LIMIT) {
      body.createDiv({
        text: "显示前 " + RESULT_LIMIT + " 篇，可缩小搜索范围。",
        cls: "setting-item-description",
      });
    }
  }

  targetFor(index, paths) {
    const { groups } = this.state;
    const signature = groupSignature(groups[index]);
    return {
      index, paths, signature,
      ambiguous: groups.filter((group) => groupSignature(group) === signature).length > 1,
      groupsSignature: groupsSignature(groups),
    };
  }

  async locateNativeGroup(target) {
    try {
      const state = this.plugin.readGlobalGraph();
      if (!isSameTarget(target, state)) {
        await this.refreshIndex("原生颜色组已变化，列表已刷新。");
        return;
      }
      const workspace = this.app.workspace;
      let leaf = workspace.getLeavesOfType("graph").find((candidate) => {
        const group = state.panes.get(candidate.view.dataEngine)?.colorGroups[target.index];
        return group && groupSignature(group) === target.signature;
      });
      if (!leaf) {
        leaf = workspace.getLeaf("tab");
        await leaf.setViewState({ type: "graph", active: true });
      }
      await workspace.revealLeaf(leaf);
      const engine = leaf.view.dataEngine;
      const group = engine?.getOptions().colorGroups[target.index];
      const nativeGroup = engine?.colorGroupOptions?.groups?.[target.index];
      if (group && groupSignature(group) === target.signature && nativeGroup?.query?.inputEl) {
        engine.controlsEl?.removeClass("is-close");
        engine.colorGroupOptions.setCollapsed?.(false, true);
        nativeGroup.query.inputEl.scrollIntoView({ block: "nearest" });
        this.close();
        nativeGroup.query.inputEl.focus();
      } else {
        this.close();
        new Notice("请在原生图谱设置的颜色组中查看第 " + (target.index + 1) + " 组。");
      }
    } catch (error) {
      this.status.setText(error.message);
    }
  }

  openEdit(target) {
    this.mode = "edit";
    this.target = target;
    const grouped = this.state.groups[target.index];
    this.openNotePicker(
      "编辑第 " + (target.index + 1) + " 个全局颜色组",
      "保存修改", target.paths, colorHex(grouped), {
        files: this.editCandidates(),
        describeMember: (path) => this.describeOriginalMember(path),
      }
    );
  }

  describeOriginalMember(path) {
    if (!this.app.vault.getFileByPath(path)) return "路径失效";
    const current = this.index.byPath.get(path);
    if (current?.kind === "colored" && current.entry.index !== this.target.index) {
      return "当前由第 " + (current.entry.index + 1) + " 组着色";
    }
    if (current?.kind === "unknown") return "当前颜色暂无法核实";
    return "";
  }

  editCandidates() {
    const original = new Set(this.target.paths);
    return this.index.uncolored.filter(({ path }) => !original.has(path));
  }

  refreshEditCandidates() {
    this.files = this.editCandidates();
    const keep = new Set([...this.originalMembers, ...this.files]);
    this.selected = new Set([...this.selected].filter((file) => keep.has(file)));
    this.renderResults();
    this.renderSelection();
  }

  addFormActions(actions) {
    if (this.mode === "edit") {
      actions.addButton((button) => {
        this.cancelButton = button;
        button.setButtonText("取消").onClick(() => this.switchPage("colored"));
      });
    } else {
      this.cancelButton = null;
    }
  }

  selectedPaths() {
    return [...new Set([...this.selected].map(({ path }) => path))];
  }

  changedMessage(index, paths, fallback) {
    const changed = paths.filter((path) => index.byPath.get(path)?.kind !== "uncolored");
    return changed.length ? "这些笔记的状态已变化，已取消选择：" + changed.join("、") : fallback;
  }

  async prepareChange(files, onChanged) {
    const before = this.plugin.readGlobalGraph();
    if (newPaneChange(this.state, before)) {
      await this.refreshAfterPaneChange(this.state, onChanged);
      return null;
    }
    const checked = await this.plugin.buildColorIndex(before, files);
    const after = this.plugin.readGlobalGraph();
    if (newPaneChange(before, after)) {
      await this.refreshAfterPaneChange(before, onChanged);
      return null;
    }
    if (groupsSignature(before.groups) !== groupsSignature(after.groups)) {
      await this.refreshIndex(onChanged);
      return null;
    }
    return { state: after, index: checked };
  }

  async refreshAfterPaneChange(baseline, onChanged) {
    // Native graph controls debounce updating the shared color groups.
    for (let attempt = 0; attempt < 25; attempt++) {
      if (!newPaneChange(baseline, this.plugin.readGlobalGraph())) {
        await this.refreshIndex(onChanged);
        return;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 40));
    }
    this.status.setText("另一图谱窗格的颜色组仍在同步。请稍后重试。");
  }

  noteUnchanged(record) {
    return record && this.app.vault.getFileByPath(record.path) === record.file &&
      record.file.stat?.mtime === record.mtime;
  }

  async runMutation(action, onChanged) {
    if (this.plugin.saving || this.indexing) return;
    this.saving = true;
    this.plugin.saving = true;
    const controls = [...this.contentEl.querySelectorAll("button,input")].filter((item) => !item.disabled);
    for (const control of controls) control.disabled = true;
    this.status.setText("");
    try {
      await action();
    } catch (error) {
      if (this.plugin.picker === this) {
        if (error instanceof NativeColorGroupsChanged) {
          await this.refreshIndex(onChanged ?? error.message);
        } else {
          this.status.setText("保存未完成。" + (error?.message ?? error));
        }
      }
    } finally {
      this.saving = false;
      this.plugin.saving = false;
      for (const control of controls) control.disabled = false;
      if (this.plugin.picker === this && this.mode !== "colored") this.setFormDisabled(false);
    }
  }

  apply() {
    if (!this.selected.size) return;
    if (this.mode === "edit") return this.saveEdit();
    const paths = this.selectedPaths();
    const onChanged = (index) =>
      this.changedMessage(index, paths, "笔记或颜色组刚刚变化，已刷新，请核对后重试。");
    return this.runMutation(() => this.createGroup(paths, onChanged), onChanged);
  }

  async createGroup(paths, refreshMessage) {
    const checked = await this.prepareChange([...this.selected], refreshMessage);
    if (!checked) return;
    const { state, index } = checked;
    const valid = paths.every((path) => {
      const entry = index.byPath.get(path);
      return entry?.kind === "uncolored" && this.noteUnchanged(entry);
    });
    if (!valid) {
      await this.refreshIndex(refreshMessage);
      return;
    }
    await this.plugin.saveGlobalGroups(state, [...state.groups, makeColorGroup(paths, this.color)]);
    this.selected.clear();
    await this.refreshIndex("已新建全局颜色组。");
  }

  saveEdit() {
    const target = this.target;
    const paths = this.selectedPaths();
    const original = new Set(target.paths);
    const additions = [...this.selected].filter(({ path }) => !original.has(path))
      .map((file) => ({ file, path: file.path }));
    const ineligible = (index) => additions.filter(({ file, path }) => {
      const current = index.byPath.get(path);
      return current?.kind !== "uncolored" || current.file !== file || !this.noteUnchanged(current);
    });
    const onChanged = (index, state) => {
      const rejected = ineligible(index);
      for (const { file } of rejected) this.selected.delete(file);
      if (!isSameTarget(target, state)) return "原颜色组已变化，请重新打开要编辑的组。";
      if (rejected.length) {
        return "以下新增笔记已着色或已变化，取消了勾选：" +
          rejected.map(({ path }) => path).join("、");
      }
      return "原生颜色组或笔记已变化，候选已刷新。请核对后重试。";
    };

    return this.runMutation(async () => {
      const checked = await this.prepareChange(additions.map(({ file }) => file), onChanged);
      if (!checked) return;
      const { state, index } = checked;
      if (!isSameTarget(target, state) || ineligible(index).length) {
        await this.refreshIndex(onChanged);
        return;
      }
      const group = makeColorGroup(paths, this.color);
      const groups = [...state.groups];
      const old = groups[target.index];
      groups[target.index] = {
        ...old, query: group.query, color: { ...old.color, rgb: group.color.rgb },
      };
      await this.plugin.saveGlobalGroups(state, groups);
      await this.refreshIndex("已更新全局颜色组。", "colored");
    }, onChanged);
  }

  removeMember(target, path, file) {
    const changed = path + " 的生效颜色组已变化，请核对刷新后的列表。";
    return this.runMutation(async () => {
      const checked = await this.prepareChange([file], changed);
      if (!checked) return;
      const { state, index } = checked;
      const entry = index.byPath.get(path);
      if (!this.noteUnchanged(entry) || entry.kind !== "colored" ||
        entry.entry.index !== target.index || !isSameTarget(target, state)) {
        await this.refreshIndex(changed);
        return;
      }
      const group = entry.entry;
      const replacement = group.paths
        ? removeExactMember(group.group, group.paths, path)
        : await this.plugin.excludeManualMember(state, group, path);
      const latest = this.plugin.readGlobalGraph();
      if (groupsSignature(state.groups) !== groupsSignature(latest.groups) ||
        newPaneChange(state, latest) || !this.noteUnchanged(entry)) {
        await this.refreshIndex(changed);
        return;
      }
      const groups = [...latest.groups];
      groups.splice(target.index, 1, ...(replacement ? [replacement] : []));
      await this.plugin.saveGlobalGroups(latest, groups);
      await this.refreshIndex((updated) => {
        const result = updated.byPath.get(path);
        if (result?.kind === "colored") {
          this.expanded.add(result.entry.index);
          return path + " 已从原组移除，仍由第 " + (result.entry.index + 1) +
            " 组着色（" + colorHex(result.entry.group) + "）。";
        }
        return path + (result?.kind === "uncolored"
          ? " 已移至未着色。"
          : " 已从原组移除，其余规则暂无法核实。");
      });
    }, changed);
  }
}

module.exports = GraphNodeColors;
