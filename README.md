# VidMorph

VidMorph 是一个 Chrome / Edge（Manifest V3）扩展，用来播放网页里浏览器原生播不了的 **H.265 / HEVC** 视频，并显示 **HEIC / HEIF** 图片。

解码默认走 **WebCodecs 硬解**，不可用时自动回退到 **WASM 软解**。页面视频失败或没有画面时，扩展会接管播放；也可以在弹窗里改成接管全部 H.265。

## 功能

- 自动检测页面中的 H.265 视频，并在播放失败或无画面时接管
- 支持 MP4 / MOV / M4V、MKV、FLV、MPEG-TS、HLS（`.m3u8`）
- 处理 `moov` 在文件末尾、`hvc1` / `hev1`、B 帧重排、10-bit Main10
- 兼容带 QuickTime 元数据盒子（如 `©xyz`）的常见手机录像
- 自动解码网页中的 HEIC / HEIF，支持单图、网格分块和旋转
- 独立查看器：打开本地文件或 URL，播放 H.265，查看 HEIC
- 弹窗可开关全局功能、当前站点、解码引擎、接管策略和 HEIC 自动修复
- 右键菜单可手动接管视频，或用独立查看器打开链接

## 环境要求

- Chrome 或 Edge，支持 Manifest V3
- Node.js 20+
- 开发测试如需重新生成样例，还需要 `ffmpeg`；HEIC 样例生成依赖 macOS 的 `sips`

## 安装扩展

```bash
npm install
npm run build
```

构建产物在 `dist/`。

1. 打开 `chrome://extensions` 或 `edge://extensions`
2. 开启「开发者模式」
3. 选择「加载已解压的扩展程序」
4. 选中项目里的 `dist` 目录

更新代码后重新执行 `npm run build`，再在扩展页点击刷新。

## 使用

1. 打开带 H.265 视频或 HEIC 图片的网页
2. 若原生 `<video>` 播放失败或没有画面，VidMorph 会接管并开始解码
3. 点击工具栏图标，可以：
   - 全局启用 / 关闭
   - 关闭当前站点
   - 选择解码引擎：自动 / 硬解优先 / WASM 软解
   - 选择接管策略：失败或无画面时 / 全部 H.265
   - 开关网页 HEIC 自动修复
   - 打开本地查看器
4. 在独立查看器中拖入或选择本地视频、图片，或粘贴 URL

独立查看器支持：

- 视频：`.mp4` `.mov` `.m4v` `.mkv` `.flv` `.ts` `.m3u8`
- 图片：`.heic` `.heif`

## 本地开发

```bash
npm install
npm run build        # 构建扩展到 dist/
npm run typecheck    # TypeScript 检查
npm test             # 运行测试
```

测试样例默认不入库。需要时先生成，再启动本地测试页：

```bash
npm run test:fixtures
npm run test:serve
```

测试页地址是 [http://localhost:4173](http://localhost:4173)。加载扩展后打开该页，H.265 样例应能被接管，H.264 对照视频保持原生播放。

## 目录结构

```text
src/
  background/     后台探测、右键菜单、HEIC 解码调度
  content/        页面视频 / HEIC 检测与接管
  core/           解封装、解码、渲染、播放引擎
  player/         独立查看器与页面内播放器
  popup/          扩展弹窗
  offscreen/      HEIC 离屏解码页
  shared/         设置与消息类型
public/           manifest 与图标
scripts/          构建、样例生成、测试服务
tests/            单元测试与回归测试
```

## 工作方式

1. content script 扫描页面中的 `<video>` 和图片
2. background 用 Range 请求探测容器和编码，识别 H.265 / HEIC
3. 需要接管时，在原视频位置挂上播放器 iframe
4. 播放器解封装后优先用 WebCodecs 解码，失败则切到 WASM
5. HEIC 由 offscreen 文档解码后回填到页面

设置保存在 `chrome.storage`，默认策略是：全局开启、失败或无画面时接管、解码引擎自动、HEIC 自动修复开启。

## 限制

- 仅处理 H.265 / HEVC 视频，不替代浏览器已能播放的 H.264 等格式
- `chrome://`、扩展商店等受限页面无法注入
- 站点未提供有效媒体地址，或跨域 / 鉴权导致无法拉取数据时，接管会失败
- WASM 软解可播，但高分辨率、高帧率时性能不如硬解
- 当前版本号为 `0.1.0`

## 许可证

本项目使用 [Apache License 2.0](LICENSE)。
