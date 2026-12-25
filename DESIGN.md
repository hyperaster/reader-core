# READER HUB (`reader-core`) 统一漫画与文书阅读终端架构设计 (`V0.1.3`)

## 1. 产品定位
**READER HUB** 是 HUBCORE 体系下的统一漫画与文书总书库、总书架、云端扩展书源与双模阅读器终端（端口 `11050`），单容器覆盖本地漫画、电子书文档与可扩展云端书源。

- **UI 体系**：严格遵循 Endfield Industrial Tactical UI (`v0.3.6`)，100% 字节级复用 `docs-core/shared-ui/`，0 圆角、黑底白字面板顶栏、白绿交替 4 卡 KPI、无边框硬切交互与自动亮暗主题。
- **五大一级导航（桌面 4 字）**：
  - `01 本地书库 (LIBRARY)`：本地漫画 + 电子书统一目录、筛选、元信息管理与开卷入口。
  - `02 云端书源 (SOURCES)`：类 Suwayomi 可插拔书源仓库订阅、YAML 规则、Python 插件、Suwayomi/OPDS 桥接、跨源聚合检索与离线 CBZ 归档。
  - `03 订阅书架 (BOOKSHELF)`：本地收藏与云端追更统一书架、自定义分组、未读计数、定时轮询与下载队列。
  - `04 阅读记录 (HISTORY)`：按用户隔离的最近阅读时间线、精确页码/章节进度与一键续读。
  - `05 系统设置 (SETTINGS)`：双栏配置面板、浏览布局与每页条数、扫描/缓存控制、HTTP 代理、NTFY 告警及多用户 RBAC 管理。

## 2. 本地全格式引擎 (`app/library/`)
| 类别 | 格式 | 读取与渲染机制 |
|---|---|---|
| 文件夹漫画 | `DIR` (单卷 / 多话子目录) | 直接按自然序 (`第2话 < 第10话`) 列出图片，零复制读取 |
| ZIP 漫画包 | `.cbz` / `.zip` | Python `zipfile` 零解压随机读取，支持 `ComicInfo.xml` |
| 7Z / RAR 漫画包 | `.cb7` / `.7z` / `.cbr` / `.rar` | `7zz`/`7z` + `bsdtar`/`rarfile`；**固实包智能缓存 (Solid Smart Cache)** 首次解压至 `/data/cache/extracted/<hash>/` 并受 LRU 上限管理，翻页延迟 `<1ms` |
| EPUB 电子书 | `.epub` | 解析 `container.xml` -> `.opf` 元数据与封面 -> NCX/Nav 目录 -> 安全清洗章节 HTML，内置图片经 `/api/reader/epub-asset/` 流式输出 |
| PDF 文档 | `.pdf` | `pypdfium2` 按需高清光栅化渲染为 PNG/WebP（含首页封面抽取），无缝接入图像阅读器 |
| TXT 文本 | `.txt` | 自动识别 UTF-8 / GB18030 / Shift-JIS 编码，正则自动分章（`第X章`/`Chapter X`，无章名按定长切分）并接入流式阅读器 |

### 扫描与缩略图缓存
- **增量扫描**：以目录 `dir_mtime` 与文件 `(mtime, size)` 为变更指纹，仅重扫变动条目；支持 `ComicInfo.xml` 读取与管理员手动覆写标题、作者、标签、`全年龄 / R-18` 分级与简介。
- **按需缩略图**：封面统一转码为 WebP（`method=1`，高压缩低 CPU）缓存于 `/data/thumbs/`，内置 512MB 默认 LRU 淘汰。

## 3. 云端书源框架 (`app/sources/`)
零内置版权/盗版站点，提供纯中立扩展引擎：
1. **声明式 YAML/JSON 规则引擎 (`yaml_engine.py`)**：定义 `popular` / `latest` / `search` / `detail` / `chapters` / `pages`，支持 CSS / XPath (`lxml.html`)、JSONPath、Regex、自定义 `Referer`/Headers 与按源代理路由。
2. **远程仓库订阅 (`index.json`)**：输入仓库地址后浏览、一键安装、批量测速与更新书源。
3. **Python 插件源 (`plugin_loader.py`)**：支持上传 `.zip` 插件解压至 `/data/sources/plugins/<id>/` 并热加载。
4. **外部目录桥接 (`bridge_adapter.py`)**：原生桥接 **Suwayomi Server** 与标准 **OPDS Atom Feed**（兼容 Komga / Kavita / Calibre）。
5. **反防盗链代理与 CBZ 归档 (`downloader.py`)**：通过 `/api/sources/<id>/image` 透传 `Referer` 代理图片；支持将云端章节一键下载打包为带 `ComicInfo.xml` 的标准 `.cbz` 写入本地书库并自动入库，同时推送 NTFY 通知。

## 4. 双模沉浸式阅读器 (`z-[300]` Portal)
- **图像阅读器 (`MangaReaderModal`)**：适用于文件夹漫画、CBZ/CBR/CB7、PDF 与云端漫画。
  - 4 种模式：`条漫 (Webtoon)` / `RTL (日漫)` / `LTR (单页)` / `双页 (Spread，自动识别跨页宽图)`。
  - `+4` 页静默预加载、原图 / WebP 切换、`{ passive: false }` 滚轮缩放、方向键/空格快捷键、章节抽屉、移动端 `28px` 边缘手势安全区。
- **流式电子书阅读器 (`EbookReaderModal`)**：适用于 EPUB 与 TXT。
  - 3 套阅读护眼主题（终末地暗夜 / 暖纸护眼 / 象牙纯白）、字号/行距/版心宽度调节、交互式目录抽屉、上下章无缝切换与章节滚动进度自动保存。

## 5. 多用户 RBAC 与安全
- 支持管理员与普通读者账号：`PBKDF2-SHA256` 密码哈希 + HMAC-SHA256 HttpOnly Cookie + `token_version` 会话吊销。
- 严格用户隔离：书架、收藏、阅读进度、阅读历史与个人偏好均按 `user_id` 隔离；`/api/admin/*` 与系统设置/书源变更严格校验 `is_admin`（非管理员返回 `403`）。
- 全静态路径经过 `os.path.commonpath` 校验，防目录穿越；`SIGTERM` 优雅退出码 `0`。
