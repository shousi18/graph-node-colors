# Graph Node Colors

在 Obsidian 里搜索并勾选多篇笔记，为它们创建一个共享颜色的原生图谱颜色组。搜索可以随时切换，已经勾选的笔记会留在「已选」列表。

Graph Node Colors lets you assign one color to multiple notes and manage existing color groups in Obsidian’s global graph. The picker uses a Simplified Chinese interface.

## Installation

1. Use Obsidian Desktop 1.13.7 or later and enable the Graph view core plugin.
2. Open **Settings → Community plugins → Browse**, search for **Graph Node Colors**, and select **Install** and then **Enable**.
3. For manual installation, download `main.js`, `manifest.json`, and `styles.css` from the [latest GitHub release](https://github.com/shousi18/graph-node-colors/releases/latest). Place them in `<Vault>/.obsidian/plugins/graph-node-colors/`, restart Obsidian, and enable the plugin under **Community plugins**.

## Usage

- Run **全局图谱批量着色** (batch color the global graph). In **未着色** (Uncolored), search for and select notes by their full vault paths, choose a color, and click **新建颜色组** (Create color group). Selections persist while you change the search.
- Open **已着色** (Colored) to see each note under its first matching native color group. Expand a group to see its available actions. You can edit exact-path groups, remove individual notes where the rule supports it, or locate the rule in the native graph settings.
- When editing an exact-path group, existing paths remain visible, including missing or shadowed paths. The picker offers only currently uncolored notes as additions.
- To color notes in a local graph, focus that graph pane and run **当前局部图谱批量着色** (batch color the current local graph).

The plugin runs locally without an account or network access. It reads note paths and the content needed to evaluate Obsidian’s native graph queries and stores global color groups in the vault’s native graph settings.

## 安装

1. 确认使用 Obsidian 桌面版 1.13.7 或更新版本，并启用「关系图谱」核心插件。
2. 在「设置 → 第三方插件 → 浏览」中搜索「Graph Node Colors」，安装并启用。
3. 手动安装时，从 [GitHub 最新版本](https://github.com/shousi18/graph-node-colors/releases/latest) 下载 `main.js`、`manifest.json` 和 `styles.css`，放入 `<Vault>/.obsidian/plugins/graph-node-colors/`，重启 Obsidian 后启用插件。

## 给两篇笔记设置同一个颜色

1. 打开命令面板，运行「全局图谱批量着色」，进入默认的「未着色」页。
2. 搜索 `项目计划`，勾选示例笔记 `项目/项目计划.md`。
3. 搜索 `会议纪要`，勾选示例笔记 `项目/会议纪要.md`。
4. 使用默认蓝色 `#3b82f6`，点击「新建颜色组」。在全局关系图谱里查看结果。

如果你在使用局部图谱，先选中该图谱窗格，再运行「当前局部图谱批量着色」。局部颜色组随该窗格的设置保存，节点是否可见仍取决于图谱的连接深度和筛选条件。

「已着色」页按原生颜色组展示每篇笔记实际使用的颜色。展开颜色组可以定位原规则、编辑精确路径组，或从生效组移除单篇笔记。若还有另一条规则命中，笔记会转到下一条生效组。解除所有匹配规则后，笔记回到「未着色」，可以分配新颜色。

颜色组列表显示规则类型和可用操作。编辑精确路径组时，「本组成员」保留全部原始路径，包括由更高优先级规则着色的成员和失效路径。「添加笔记」只列出未着色的笔记。若新增笔记在编辑期间已被着色，保存会停下并刷新候选。

Obsidian 使用从上往下第一个匹配的颜色组。插件通过原生查询计算整库笔记的颜色，暂无法核实的笔记会显示提示并跳过选色。简单的手工路径和文件名规则支持经验证的单笔记排除，其他手工规则可通过「定位原组」到图谱设置维护。局部图谱仍优先应用这次的着色选择。

插件使用 Obsidian 原生图谱的内部接口，版本升级后可能需要适配。全局颜色组写入 Vault 的原生图谱配置，停用插件后仍可使用。

插件在本地运行。它会读取当前 Vault 的笔记名称、路径和评估原生查询所需的内容，并更新对应图谱的颜色组配置。

## 开发

源码可直接加载，无需构建。运行 `node --check main.js` 检查 JavaScript 语法。

## 许可证

[MIT](./LICENSE)
