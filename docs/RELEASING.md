# 发布与上架

三条通道，按顺序做。

## 1. 推到 GitHub

```bash
cd xhs-insight-plugin
git init
git add -A
git -c user.name="你的名字" -c user.email="你的邮箱" commit -m "feat: initial release v1.0.0"
git branch -M main
git remote add origin git@github.com:<你的账号>/dsh-xhs-insight.git
git push -u origin main
```

如果 GitHub 用户名不是 `yuangao`，把 `package.json` 里的 `homepage` / `repository` / `bugs` 与 `README.md` 里的克隆地址一起改掉。

## 2. 发布到 npm

```bash
npm login
npm publish --access public
```

发布前自查：

```bash
npm pack --dry-run          # 确认 21 个文件、没有把 data.json / chrome-profile 打进去
npm run check               # 全部模块语法检查
```

包名 `dsh-xhs-insight` 在 npm 上目前未被占用（2026-11-27 查）。若被抢注，改成带 scope 的名字（如 `@你的scope/dsh-xhs-insight`）并同步修改 `package.json`。

## 3. 提交到插件市场

市场列表来自 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)：**去那个仓库提 PR，在插件列表里加一条**，站点与 DSH 市场会自动收录（通常一天内）。不要往 dshmarket 仓库提条目。

按仓库当前模板加，参考条目：

```yaml
- name: dsh-xhs-insight
  owner: <你的 GitHub 账号>
  url: https://github.com/<你的账号>/dsh-xhs-insight
  category: tools
  description:
    en: Reads your own Xiaohongshu bookmarks through your logged-in Chrome (titles, bodies, likes, comments), filters by keyword, runs rule-based stats, and analyses the corpus with the DSH model or a tool-using child agent. Data stays on this machine.
    zh: 用自己已登录的 Chrome 读取小红书收藏（标题、正文、点赞、评论），按关键词筛选，先跑规则统计，再交给 DSH 模型或带工具的子会话做文本分析。数据只存在本机。
```

对应的 registry 字段（`plugins.json` 里就是这么存的）：

```json
{
  "name": "dsh-xhs-insight",
  "owner": "<你的账号>",
  "url": "https://github.com/<你的账号>/dsh-xhs-insight",
  "category": "tools",
  "description": {
    "en": "Reads your own Xiaohongshu bookmarks through your logged-in Chrome …",
    "zh": "用自己已登录的 Chrome 读取小红书收藏 …"
  }
}
```

截图会自动从 README 抽取；`docs/preview-analysis.png` 已随包发布，可用作封面。

## 发布前必须保留的声明

- README 顶部与 `meta.description` 里的**风险提示**（自动化可能违反平台条款、账号受限风险）不能删。
- 不要为了「更好装」去掉「只读本人可见内容」这条边界。
- 不要在 issue 模板里鼓励他人上传抓取结果或分享账号 Cookie。

## 版本约定

- 采集器解析随小红书改版失效 → patch（1.0.x）
- 新分析档位、新筛选维度 → minor（1.x.0）
- 数据结构或配置不兼容 → major（2.0.0）
