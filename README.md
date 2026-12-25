# READER HUB (`reader-core`)

HUBCORE 统一漫画与文书总书库、总书架及可扩展云端书源阅读终端（Endfield Industrial Tactical UI）。

## 核心特性
- **本地全格式总书库**：统一管理漫画与文书馆藏，兼容文件夹漫画、`.cbz/.zip`、`.cbr/.rar`、`.cb7/.7z`（固实包智能 LRU 缓存）、`.epub`、`.pdf`、`.txt`，支持多卷漫画/轻小说自动聚合、动态标签筛选与多源在线元数据/简介补全（豆瓣读书 / Bangumi / OpenBD / Open Library）。
- **可扩展云端书源框架**（零内置第三方站点）：支持 YAML 声明式规则源、远程 `index.json` 扩展仓库订阅、Python 扩展 `.zip` 热加载、签名防盗链图片代理与一键 CBZ 离线归档。
- **统一书架与多用户 RBAC**：本地收藏 + 云端追更合一，自定义书架分组、独立阅读记录、书签与单书阅读模式记忆，支持管理员/普通读者权限隔离。
- **双模全屏阅读器**：图像阅读器（RTL/LTR 单双页、双页封面偏移、条漫无缝/带间距、缩放适配、页码快跳）+ 电子书阅读器（真多栏分页/双栏/连续滚动、日文竖排、4 套纸张主题、3 字体族、书签与全书检索）。

## 快速部署 (Docker)

```bash
docker run -d \
  --name reader-hub \
  -p 11050:11050 \
  -e TZ=Asia/Shanghai \
  -v /path/to/reader-data:/data \
  -v /path/to/books-and-manga:/LIBRARY \
  --restart unless-stopped \
  hyperastra/reader-core:latest
```

首次访问 `http://<host>:11050` 按引导创建管理员账号即可开始配置多书库分库与扫描索引。

## 环境变量
| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `11050` | HTTP 服务监听端口 |
| `DATA_DIR` | `/data` | SQLite 数据库、缩略图、固实包缓存与插件目录 |
| `LIBRARY_DIR` | `/LIBRARY` | 默认本地漫画/文书根目录 |
| `TZ` | `Asia/Shanghai` | 容器时区 |
