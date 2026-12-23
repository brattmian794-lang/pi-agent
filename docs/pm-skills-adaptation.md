# PM Skills commands 适配说明

本文记录 `phuryn/pm-skills` 的 commands 在 pi-agent 中的落地方式、使用入口、维护约束和调研依据。

## 为什么不是直接安装上游插件

上游仓库以 Claude Code 插件的形式分发 commands、skills 和 agents。pi-agent 只使用 Pi Agent runtime，不能加载 Claude Code 插件，也不应为了一个工作流包重新引入 Claude Agent SDK 或 Claude 专属配置。

Pi 原生支持可移植的 Agent Skills：启动时只向模型展示技能的 `name`、`description` 和路径，命中后再读取完整说明；`/skill:<name>` 可以显式调用技能。因此本适配把上游 commands **编译为自包含的 Pi Skills**，复用 pi-agent 已有的工作区技能发现、授权、启用/停用和显式调用链路，不新增另一套命令运行时。

## 交付物

| 路径 | 职责 |
| --- | --- |
| `scripts/pm-skills/upstream/` | 固定版本的上游源码，用于可复现构建与漂移检查 |
| `scripts/pm-skills/build.ts` | 解析 commands、收集传递引用的 skills、改写参数占位符并生成技能包 |
| `scripts/pm-skills/build.test.ts` | 编译器正常路径与边界测试，以及固定上游的产物约束 |
| `apps/electron/resources/pm-skills/` | 生成的自包含技能、manifest、许可证与来源声明 |
| `apps/electron/src/main/lib/pm-skills-pack.ts` | 读取资源、检测安装状态、安装/更新/冲突保护与 IPC 入口 |
| `apps/electron/src/renderer/components/agent-skills/PmSkillsPackDialog.tsx` | Skills 页面中的“PM 工作流”分组、批量安装/更新与本地修改提示 |

打包时通过 `extraResources` 将技能包放到应用资源目录的 `pm-skills` 下；它不会自动写入用户工作区，也不会默认同步到 `default-skills`。

## 上游范围与映射

- 固定来源：`phuryn/pm-skills` `v2.3.0`，提交 `9af7bfd0bc47fdad43c2eaa7a43cd13918e7aaef`，MIT License。
- 有效 commands：37 个，映射为技能名 `pm-wf-<command-name>`，分组为“PM 工作流”。
- 跳过：`pm-ai-shipping` 下 5 个仅剩迁移提示的占位 commands。
- 引用闭包：37 个工作流共内嵌 75 次参考技能，包含递归引用；同名参考技能在单个工作流中只展开一次。
- 版本号：生成技能 frontmatter 的 `version: "2.3.0"` 表示上游技能包版本，不随桌面应用版本递增。

各领域工作流数量：

| 领域 | 数量 |
| --- | --- |
| `pm-data-analytics` | 3 |
| `pm-execution` | 11 |
| `pm-go-to-market` | 3 |
| `pm-market-research` | 3 |
| `pm-marketing-growth` | 2 |
| `pm-product-discovery` | 5 |
| `pm-product-strategy` | 5 |
| `pm-toolkit` | 5 |

## 关键适配决策

### 1. 每个 command 生成一个自包含技能

生成文件包含上游命令正文，以及它直接或间接引用到的参考技能正文。模型执行工作流时不需要再发现或调用上游 Claude 插件里的其他 skill，也不依赖上游仓库的目录布局。

每个生成的 `SKILL.md` 带有 `disable-model-invocation: true`。这些工作流通常需要用户提供产品、团队、数据或原始材料，不能仅凭一句自动猜测触发；显式 `/skill:pm-wf-...` 调用仍然有效，因为 pi-agent 的显式技能注入读取全部已授权技能，包括关闭模型自动调用的技能。这样既避免 37 个长流程污染每轮系统提示，也把选择工作流的决定留给用户。

### 2. 在编译期改写参数占位符

Pi 的 Skills 与 prompt templates 的参数机制不同：调用 `/skill:name args` 时，`args` 作为用户请求追加给模型，Pi 不会像 prompt template 那样替换 `$ARGUMENTS`、`$PRODUCT` 或 `$1`。直接把上游正文放进技能会让模型看到字面占位符。

编译器将上游命令和所有内嵌参考技能中的 `$ARGUMENTS` 改写为自然语言描述 `the user-supplied subject or context`；遇到 `Use $ARGUMENTS to pass:` 时改写为“在调用技能后的请求中提供以下信息”。`$PRODUCT`、`$JOB_POSTING` 等大写命名占位符改写为 `the user-supplied product value`、`the user-supplied job posting value` 等对应输入描述。含占位符的工作流会在开头加入调用约定：这些内容指用户调用技能后附带的任务主题、背景、资料或对应命名参数；若未提供且无法从上下文确定，先询问缺少的信息，不要让用户填写模板变量。普通美元金额（如 `$15M`）和位置参数（如 `$1`）不受影响。

### 3. 用户显式选择安装，更新不覆盖本地修改

- 技能包随应用分发，但用户需在 Skills 页面点击安装后才写入当前工作区。
- 包管理的副本通过 `.pm-skills.json` 标记和 `SKILL.md` 内容摘要识别。更新前同时核对标记、目录类型、目录文件清单和内容摘要。
- 用户修改过 `SKILL.md`、新增说明或参考资料、把目录替换为符号链接，或自建了同名目录，都按本地修改处理：界面提示“保留本地”，批量更新跳过该项，不删除也不覆盖用户内容。
- 包管理的活跃副本与已停用副本都可更新，并保留停用状态。新安装只写活跃技能目录，不改变其他技能的启用状态。
- 安装暂存和旧版本备份放在工作区的 `.pm-skills-install/<事务 ID>/`，不位于活跃或停用 Skills 扫描根内。若应用崩溃留下事务目录，下次显式安装会清理暂存内容，并恢复尚未完成替换的备份，避免重复 Skill 或副本丢失。
- 同名冲突不会被静默覆盖；需要更新时由用户自行处理本地副本后重试。

## 使用方式

1. 打开应用左侧的 **Skills** 页面。
2. 找到“PM 工作流”分组，点击安装或更新；有本地修改的条目会单独标出。
3. 在对话输入框中显式调用，例如：

```text
/skill:pm-wf-write-prd 为面向独立开发者的本地优先 AI 笔记应用写一份 PRD，重点说明离线同步与冲突处理。
/skill:pm-wf-plan-okrs 为 8 人增长团队制定下一季度 OKR，当前北极星指标是周活跃留存团队数。
/skill:pm-wf-sprint 根据以下用户访谈记录整理洞察并提出实验：……
```

调用时可以直接附上主题和背景，也可以只写工作流名称，让模型先询问缺少的信息。生成的工作流内容为上游英文原文加上中文调用说明；需要中文交付物时在请求中说明输出语言即可。

## 构建、检查与验证

```bash
# 从固定上游重新生成资源（仅在升级上游或调整编译器后需要）
bun scripts/pm-skills/build.ts

# 验证已提交的资源与编译器输出、manifest 一致
bun scripts/pm-skills/build.ts --check

# 编译器、安装器、界面逻辑和渲染辅助函数的定向测试
bun test --isolate scripts/pm-skills/build.test.ts apps/electron/src/main/lib/pm-skills-pack.test.ts apps/electron/src/renderer/components/agent-skills/PmSkillsPackDialog.test.ts

bun run typecheck
bun run electron:build
```

升级上游时先替换 `scripts/pm-skills/upstream/`，再更新 `SOURCE` 中的 tag/commit、`PACK_VERSION` 和测试中的固定数量，重新生成并审阅产物差异。`manifest.json` 记录每个工作流的来源摘要、依赖技能和生成内容 SHA-256；`--check` 同时检测缺失、内容漂移与多余文件。

## 调研依据与最佳实践

调研日期：2026-12-23。以下是设计参考，不代表项目依赖这些第三方实现。

| 来源 | 可追溯要点 | 本项目的取舍 |
| --- | --- | --- |
| Pi 官方 `packages/coding-agent/docs/skills.md`（https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md） | Skills 渐进加载；`/skill:name` 显式调用；参数追加到用户请求；`disable-model-invocation: true` 仅允许显式调用 | 用 Pi 原生 Skills 承载 commands，不实现 Claude 命令加载器；为需要输入的工作流关闭自动调用 |
| Pi 官方 `packages/coding-agent/docs/prompt-templates.md`（https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/prompt-templates.md） | `$ARGUMENTS`、位置参数等替换属于 prompt templates，不属于 Skills | 在编译期适配占位符，而不是假设 Pi 会在运行时替换 |
| Agent Skills 规范与最佳实践（https://agentskills.io/specification 、https://agentskills.io/skill-creation/best-practices.md） | 可移植的技能目录、frontmatter、渐进披露和按任务组织说明 | 每个工作流保持独立目录与清晰名称，正文自包含，不依赖宿主插件布局 |
| Pi Web（https://github.com/agegr/pi-web） | 第三方 Web UI 复用 Pi 运行时能力，而非重建 Agent 内核 | pi-agent 同样复用现有 Pi 资源加载与显式技能注入链路 |
| Pi GUI（https://github.com/minghinmatthewlam/pi-gui） | 第三方桌面客户端围绕 Pi 的会话与资源机制集成 | 不把上游 commands 改造成另一套与 Pi 会话隔离的执行引擎 |
| Oh My Pi（https://github.com/can1357/oh-my-pi） | 第三方 Pi 衍生发行版同时支持宿主斜杠命令与 Agent Skills；命令提供方有独立优先级，不等同于技能 | 本项目不新增 37 个宿主斜杠命令；复用 `/skill:` 入口，把工作流作为可安装、可停用的技能管理 |

结论：适配层应放在**编译与安装边界**。上游 commands 保留为可追溯的固定输入，Pi 继续作为唯一 Agent runtime，pi-agent 只补齐工作流打包、显式调用所需的输入约定、工作区安装与更新保护。
