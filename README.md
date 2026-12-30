```text
SYS.MODULE // READER-CORE
CLASS      :: SELF-HOSTED MANGA & E-BOOK LIBRARY, READER & CLOUD SOURCE CORE
RUNTIME    :: PYTHON 3.12 + SQLITE + REACT 19
```

# READER-CORE

[![IMAGE](https://img.shields.io/badge/DOCKER_HUB-reader--core-F3C704?style=flat-square&labelColor=191919)](https://hub.docker.com/r/hyperastra/reader-core)
[![ARCH](https://img.shields.io/badge/PLATFORM-amd64_%7C_arm64-191919?style=flat-square&labelColor=35373C)](https://github.com/hyperaster/reader-core/actions)
[![UI](https://img.shields.io/badge/WEBUI-Endfield_x_PRTS-00FFA2?style=flat-square&labelColor=191919)](#01--overview)
[![LICENSE](https://img.shields.io/badge/LICENSE-MIT-191919?style=flat-square&labelColor=35373C)](LICENSE)

> 自托管漫画与文书总书库、统一订阅书架与可扩展云端书源阅读终端（**READER HUB**）。基于 Python 3.12 + SQLite 与 React 19 构建，兼容全格式本地漫画与电子书归档，内置双模全屏阅读器、自托管中文字体与多用户权限隔离。

---

## 01 // OVERVIEW

- **Endfield × PRTS WebUI**：PC 与移动端自适应布局，默认跟随系统深浅主题与动态图标（炭灰深色 / 混凝土浅灰），统一工业黄 `#F3C704`，支持渲染异常恢复、筛选状态保持与多书库统一管理。
- **本地全格式总书库**：兼容文件夹漫画、`.cbz/.zip`、`.cbr/.rar`、`.cb7/.7z`（固实包智能 LRU 缓存）、`.epub`、`.pdf` 与 `.txt`，支持多卷自动聚合、多书库管理与动态标签筛选；详情页专注阅览与目录导航，系统设置支持可选后台批量元数据补全。
- **Suwayomi 云端书库内核**：系统设置按需开关云端书库，开启后可选择自动拉取并托管最新 Suwayomi-Server 内核（缺 Java 21 时自动下载对应架构 Temurin JRE 21）或直连外部 Suwayomi 实例；完整兼容 Tachiyomi / Mihon 扩展仓库 `index.min.json`、扩展商店安装更新、本地 `.apk` 上传、书源偏好配置与跨源聚合搜索。
- **统一订阅书架与多用户 RBAC**：统一 `默认书架 / 在读 / 已读` 内置书架与自建书架分组，支持 `批量移出`、删除书架、独立阅读进度记忆与管理员/普通读者权限隔离。
- **双模全屏阅读器**：
  - **图像阅读器**：支持 RTL/LTR 单双页、条漫模式、鼠标拖拽平移、`25%` 线性缩放步进、旋转与视图三组工具栏、纵向留白（`0-20px`）与两侧留白（`0-10%`）滑块，以及 `80%` / `90%` / `100%` 转码画质档位。
  - **EPUB / TXT 阅读器**：原生 `scrollLeft` 分页消除缩放模糊，支持单双栏、连续滚动与竖排滚轮横向翻页；内置 5 款自托管开源分片 WOFF2 字体（思源黑体 / 思源宋体 / 霞鹜文楷 / 朱雀仿宋 / 寒蝉全圆）；支持段落级书签与过滤、全书搜索高亮定位、内部目录跳转、离线中/英/日三语划词词典（由 GitHub Actions 预构建并发布于 `dicts-latest` Release，Schema v3）及字号/行距/段距/边距独立调节。

---

## 02 // DEPLOYMENT

```yaml
services:
  reader-hub:
    image: hyperastra/reader-core:latest
    container_name: reader-hub
    restart: unless-stopped
    ports:
      - "11050:11050"
    environment:
      - TZ=Asia/Shanghai
      - PORT=11050
      - DATA_DIR=/data
      - LIBRARY_DIR=/LIBRARY
    volumes:
      - ./data:/data
      - ./library:/LIBRARY
```

### 环境变量

| 变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `HOST` | `0.0.0.0` | HTTP 监听地址 |
| `PORT` | `11050` | HTTP 服务端口 |
| `DATA_DIR` | `/data` | SQLite 数据库、缩略图、固实包缓存与可选 Suwayomi 内核目录 |
| `LIBRARY_DIR` | `/LIBRARY` | 默认本地漫画与文书根目录 |

启动后访问 `http://<host>:11050`，首次打开按初始化向导创建首个管理员账号即可开始添加书库与扫描索引。

---

## 03 // LICENSE

本项目采用 [MIT License](LICENSE) 开源发布。
