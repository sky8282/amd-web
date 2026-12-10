[Back to English](#amd-web)

基于 **Rust (Axum)**、**Web Crypto API** 与 **WebAssembly** 构建的一体化 Apple Music 网页浏览与本地解密下载站。后端通过 `rust-embed` 将前端资源与精选数据打包为单文件程序，音视频解密、ALAC 无损转 FLAC、元数据封装与磁盘写入均在浏览器本地完成。

### 功能特性

- **硬件加速本地解密**：优先调用浏览器原生 Web Crypto (`AES-CBC`) 批量解密 fMP4 采样并原地修补 Box；遇到 Pattern 加密、`lite` 模板、PlayReady 鉴权、音视频混流与 OPFS 去碎片化封装时自动回退至 `cbcs.wasm` / `am_media_bg.wasm`。
- **全规格音频、4K MV 与电台**：支持 Hi-Res Lossless（最高 24-bit/192kHz ALAC）、Lossless、Dolby Atmos（E-AC-3 JOC）、最高 4K Dolby Vision/HDR MV（支持浏览器内 MSE 播放及 `c608` 字幕修复），以及单曲列表电台与单集广播流。
- **浏览器端 ALAC 转 FLAC**：内置 WASM 流式转码管线，下载 ALAC 时可实时转为 `.flac` 并写入完整的 Vorbis Comment 标签与封面。
- **本地文件系统直写**：基于 File System Access API 直接写入授权目录，支持跳过已存在文件、任务队列管理、曲目/分片并发数调节及失败自动重试（最多 3 次，仍失败则输出 `error.txt`）。
- **逐字歌词引擎**：解析 Apple Music TTML/LRC（支持内嵌与独立保存），使用动态规划将无逐字时间轴的双语翻译对齐至原文逐字时间轴，支持和声（`x-bg`）标注、Dolby Atmos `lyricOffset` 偏移校正及外置 Subsonic/TTML 歌词 API。
- **完整元数据与附属文件**：独立 Worker 写入作曲家/作品/乐章、ISRC、UPC、版权、厂牌、编码、分级、专辑简介与自定义分辨率封面，可选保存 `cover.jpg`、`metadata.json` 并自动匹配下载 Qobuz Digital Booklet PDF。
- **本地节点 + 远程兼容双模式**：可对接本地多区域 Wrapper/Hiro 节点（自动同步 `config.yaml` 区域端口与 Token，内置 3 进程常驻 Python `rinha_worker.py` 离线密钥派生池），也可在前端填写兼容 API Key（`X-Compat-Key`）即连即用。
- **多区探索与个人收藏**：支持 40+ 地区商店切换、多区联合解密与自定义元数据显示语言，内置本周新发行、古典乐精选（指挥、乐团、厂牌、女高音、女中音）、艺人/厂牌作品页与相似专辑；填写个人 `Media-User-Token`（仅存于浏览器 `localStorage`，不上传保存至服务端）即可浏览个人收藏与推荐电台。

### 快速开始

#### 环境要求

- **Rust** 编译环境
- **Python 3** 及 `rinha` 依赖（仅在需要离线派生 `contentKey` 时使用）
- **Chromium 内核浏览器**（推荐 Chrome / Edge），在 `localhost` 或 `HTTPS` 环境下访问以启用完整的 Web Crypto、OPFS 与本地目录写入能力

#### 配置文件（`config.yaml`）

在程序运行目录创建 `config.yaml`（首次启动若不存在会自动生成基础模板）：

```yaml
server:
  web_listen: "0.0.0.0:3000"

# 本地 wrapper 目录（自动同步多区域端口）
path: /root/wrapper

# 账号区域端口（可配置多个区域）
cn:
  listen-port: "0.0.0.0:7111"

# Apple Music Developer Bearer Token（留空可自动获取并回写）
developerToken: ""

# 可选：离线派生密钥用 device_id（也可通过环境变量 WRAPPER_DEVICE_ID 指定）
# device_id: ""

# 可选：Qobuz Digital Booklet PDF 匹配配置
# token: "your_qobuz_user_auth_token"
# proxy_images_pdfs: true

# 可选：默认歌词配置
# save_local: false
# save_lyrics: ["ttml", "lrc"]
# embed_lyrics_switch: true
# embed_lyrics: "ttml"
```

可选环境变量：`RINHA_WORKER_SCRIPT`、`RINHA_PYTHON`、`RINHA_DIR`、`WRAPPER_DEVICE_ID`。

#### 编译与运行

```bash
cargo build --release
./target/release/<binary_name>
```

启动后在浏览器打开 `http://localhost:3000` 即可使用。

### 使用说明

- **自定义命名模板**：在右上角「设置」中配置文件夹与曲目格式，可用变量：`{artist}`、`{album}`、`{disc}`、`{track}`、`{title}`、`{year}`、`{upc}`、`{isrc}`、`{codec}`、`{explicit}`、`{trackCount}`。
- **远程兼容模式**：在设置中输入兼容 API Key（支持 `API_KEY` 或 `https://token@host`）并点击「拉取」，即可同步远程可用区域，无需本地部署解密节点。
- **直链快捷下载**：在搜索框粘贴 Apple Music 链接点击直接下载按钮，或直接访问 `/?dl=<编码后的链接>&quality=hires|lossless|atmos`。
- **Qobuz PDF 手动查询**：双击任意专辑封面卡片即可实时检索对应的 Digital Booklet PDF。

### 免责声明

本项目仅供个人学习与技术研究使用，请遵守当地法律法规及相关服务条款，严禁用于任何侵犯版权或商业用途。