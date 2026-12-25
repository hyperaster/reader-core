# MANGA HUB (`manga-core`)

HUBCORE 统一漫画与电子书总书库、书架及可扩展云端书源中枢（Endfield Industrial Tactical UI）。

## 核心特性
- **本地全格式总书库**：统一管理文件夹漫画、`.cbz/.zip`、`.cbr/.rar`、`.cb7/.7z`（固实包智能 LRU 缓存）、`.epub`、`.pdf`、`.txt`，支持 `ComicInfo.xml` 与手动元数据/分级维护。
- **可扩展云端书源框架**（零内置第三方站点）：支持 YAML 声明式书源、远程 `index.json` 仓库订阅、Python 插件 `.zip` 热加载、Suwayomi 与 OPDS 桥接、反防盗链代理与一键 CBZ 离线归档。
- **统一书架与多用户 RBAC**：本地收藏 + 云端追更合一，自定义书架分组、独立进度与阅读历史，支持管理员/普通用户权限隔离。
- **双模全屏阅读器**：图像阅读器（条漫 / RTL / LTR / 自动跨页双页 / 滚轮缩放 / WebP 省流）+ 流式电子书阅读器（EPUB/TXT 目录、字号/行距/版心与三套护眼主题）。

## 快速部署 (Docker)

```bash
docker run -d \
  --name manga-core \
  -p 11050:11050 \
  -e TZ=Asia/Shanghai \
  -v /path/to/manga-data:/data \
  -v /path/to/books-and-manga:/LIBRARY \
  --restart unless-stopped \
  hyperastra/manga-core:latest
```

首次访问 `http://<host>:11050` 按引导创建管理员账号即可开始扫描书库与配置书源。

## 环境变量
| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `11050` | HTTP 服务监听端口 |
| `DATA_DIR` | `/data` | SQLite 数据库、缩略图、固实包缓存与插件目录 |
| `LIBRARY_DIR` | `/LIBRARY` | 默认本地漫画/电子书根目录 |
| `TZ` | `Asia/Shanghai` | 容器时区 |
