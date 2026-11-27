# 收藏洞察 · XHS Insight

把小红书收藏夹读成可分析的数据：用自己的登录态同步收藏，按关键词筛选，先跑规则统计，再交给 DSH 的模型做文本分析——或者直接开一个能调工具的子会话去分析。

A DeepSeek Harness plugin that reads *your own* Xiaohongshu bookmarks through your own logged-in Chrome, filters them by keyword, runs rule-based statistics, and hands the corpus to a model — or to a tool-using child agent.

> ⚠️ 这是一个**个人整理工具**，不是采集器。它只读取你自己账号可见的收藏，依赖浏览器自动化，**可能违反平台条款并导致账号受限**。请低频、小批量使用，风险自负。

![工作台](docs/preview-analysis.png)

## 它能做什么

- **同步**：用独立配置目录的 Chrome 打开小红书，你扫码登录一次，之后自动滚动收藏页，逐条读标题、正文、点赞、收藏、评论数和评论内容。
- **筛选**：按关键词、时间范围、达人层级筛选；同步时就能先按关键词只读命中项（匹配标题/作者），不必把 500 条全部打开。
- **规则统计**：标签、作者、价格带、情绪词、高频词组、关键词命中——全量跑，不花模型额度。
- **文本分析**（三档）：
  - 样本：20 条摘要，一次调用，几秒；
  - 全文：按约 7000 字切片，3 路并发压缩，再汇总，300 条约 2–3 分钟；
  - Agent：开一个真正的子会话，继承预设与工具，自己调 `xhs_query` 取数、搜插件、跑 skill。
- **对话里也能用**：`xhs_status` / `xhs_sync` / `xhs_query` / `xhs_analyze` / `xhs_agent_analyze`。

## 安装

### 从插件市场

上架后可在 DSH 的「插件 → 发现」里搜索 **收藏洞察**。如果列表里暂时没有，确认索引源包含 `https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json`。

### 本地目录

```bash
git clone https://github.com/2102CHEN/dsh-xhs-insight.git
```

DSH → 插件 → 添加插件 → 本地目录，选中这个文件夹。

### npm 包

```bash
npm i dsh-xhs-insight
```

然后在 DSH 的插件页用这个包名安装（入口名称随 DSH 版本略有差异）。

## 第一次使用

1. 输入框上方点「收藏洞察」，或从右侧栏「+」里选它（也可以直接访问 `http://127.0.0.1:<你的 DSH 端口>/xhs-insight/`）。
2. 点「同步收藏」→ 弹出一个**独立的 Chrome 窗口**（配置目录 `~/.dsh/xhs-insight/chrome-profile`，不碰你日常用的 Chrome）。
3. 在那个窗口里扫码登录小红书。插件会自己开始滚收藏页、逐条读详情。
4. 同步完在面板里筛关键词、点「规则 + 模型深读」。

首次同步 30 条约 4–6 分钟（每条 4–6 秒，串行且放慢）。之后登录态会记住。

## 三个分析档位怎么选

| 档位 | 适合 | 代价 |
|---|---|---|
| 样本 | 快速试探提示词、看分布 | 几秒，一次调用 |
| 全文 | 定稿、要覆盖全部条数 | 2–3 分钟，15–20 次调用 |
| Agent | 要求里需要工具（搜插件、跑 skill、查外部资料） | 分钟级，完整 agent 循环 |

> 全文不是把 500 条塞进一个 prompt，而是"逐批读、逐批压、最后汇总"。某一片返回空会自动拆半重试。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 总开关 |
| `maxNotes` | 100 | 单次最多读多少条（上限 500） |
| `withComments` | true | 是否连评论内容一起读 |
| `headless` | false | 无头模式；小红书会拦无头环境，登录必须在有窗口模式完成 |
| `provider` / `model` | 空 | 分析用模型；留空跟随 DSH 当前选择的模型 |
| `dataDir` | 空 | 数据目录；留空用 `~/.dsh/xhs-insight` |

## 数据与隐私

- 所有数据只落在本机 `~/.dsh/xhs-insight/`：`data.json`（笔记与评论）、`chrome-profile/`（登录态）、`chrome.log`。
- 插件不上传任何内容，也没有第三方服务。
- 分析时会把**笔记标题、正文摘要和评论摘要**发给你配置的模型（走 DSH 的模型通道）。
- 面板路由 `/xhs-insight/` 只监听 127.0.0.1，**不要把 DSH 端口转发出去**。

## 合规边界

- 只采集本人账号可见的收藏，用于个人整理与分析；不公开转载、不二次分发、不采集他人隐私。
- 自动化访问大概率不符合平台条款，账号存在被限制的风险。同步节奏刻意放慢（串行、1.2–2.5 秒间隔、翻页上限），但这不构成平台许可。
- 不点赞、不评论、不关注、不抓别人主页。
- 规模化使用前请自行确认平台协议与当地法律。

## 它是怎么工作的

```
Chrome (独立 profile)  ←CDP←  Host 插件  →  data.json
                                   ↓
                         /xhs-insight/ 工作台（iframe 面板 + 独立页）
                                   ↓
                        规则统计 → 模型 / 子会话
```

- **不伪造签名**：小红书接口需要 `x-s`/`x-t` 签名，裸请求返回 406。插件不逆向它，而是让页面自己发请求，再读取页面已经拿到的 JSON。
- **详情不依赖接口回包**：笔记正文和评论直接读页面自带的 `__INITIAL_STATE__.note.noteDetailMap`，绕开 Service Worker 接管导致 `getResponseBody` 拿不到 body 的问题。
- **增量落盘**：每读完 5 条写一次，500 条中途中断不会全丢；重同步按 id 合并。

## 开发

无需构建，纯 ESM + 原生浏览器代码。

```bash
node bin/sync.mjs --headless --max 2 --login-timeout 20   # 调试采集器
node --check index.js && node --check client.js           # 语法检查
```

目录：

```
index.js           Host 插件：工具、路由、同步管理、分析流水线
client.js          浏览器半边：右侧栏 tab + 输入框按钮
src/cdp.mjs        Chrome 启动与 CDP 客户端（无依赖）
src/xhs.mjs        采集器：登录、收藏列表、详情、评论
src/analyze.mjs    关键词筛选、规则统计、样本摘要
web/panel.html     工作台（单文件，无外部依赖）
docs/DETAIL.md     插件详情页文档
```

## 已知限制

- 小红书前端结构或接口一变，采集就会失败——失败会给明确报错和 HTML 快照，不会静默返回空。
- 评论只取每篇的前几页（默认最多 30 条），不是全量。
- 关键词在同步阶段只匹配标题/作者（正文还没读到）；要按正文/评论筛，等读完在面板里筛。
- Agent 档需要活着的父会话：从对话里用 `xhs_agent_analyze` 最稳。
- 无头模式会被小红书安全拦截（300012）。

## License

MIT
