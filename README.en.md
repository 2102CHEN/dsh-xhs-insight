# XHS Insight

A DeepSeek Harness plugin that turns your own Xiaohongshu (RED) bookmarks into analysable data.

It drives **your own logged-in Chrome** through CDP, reads the bookmark list and each note's title, body, likes, collects, comment counts and comments, then gives you keyword filtering, rule-based statistics, and three levels of text analysis (20-note sample / full corpus in batches / a tool-using child agent).

> ⚠️ Personal-archive tool, not a scraper service. It reads only what your own account can see, relies on browser automation, and **may violate the platform's terms and put your account at risk**. Use it rarely, in small batches, at your own risk.

![workbench](docs/preview-analysis.png)

## Install

Marketplace: once listed, search **收藏洞察 / XHS Insight** in *Plugins → Discover*.

Local directory: clone this repo, then *Plugins → Add plugin → local directory*.

## First run

1. Open the panel from the composer button, the right sidebar “+” menu, or `/xhs-insight/` on your DSH origin.
2. Click **同步收藏** — a separate Chrome window opens with its own profile (`~/.dsh/xhs-insight/chrome-profile`).
3. Scan the QR code there. The plugin scrolls your collection, opens each note and reads it.
4. Filter by keyword, then run the analysis.

## Data

Everything stays in `~/.dsh/xhs-insight/` on this machine. Nothing is uploaded; analysis sends note text and comment excerpts to the model configured in DSH.

## Limits

- No signature forgery: the plugin never reverse-engineers Xiaohongshu's `x-s` signing; it reads what the page already fetched.
- Comments are paginated partially (default ≤ 30 per note).
- Keyword filtering during sync matches titles/authors only.
- Headless Chrome is blocked by Xiaohongshu (error 300012); visible mode is required.

MIT licensed.
