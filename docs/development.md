# 开发 pi-tinyasr

## 构建与加载

从 `main` 分支构建，需要 Git、Node.js 22.19+ 和稳定版 Rust/Cargo。

| 平台 | 构建依赖 |
| --- | --- |
| macOS arm64 | Xcode Command Line Tools 或 Xcode |
| Windows x64 | MSVC C++ Build Tools |
| Linux x64 | C 工具链、`pkg-config`、ALSA 开发包（Debian/Ubuntu：`libasound2-dev`） |

```sh
npm run build
pi -e .
```

构建脚本获取固定版本的 TinyASR 源码，并把当前平台的运行器写入 `bin/`，不下载语言模型。`pi -e .` 只加载到本次会话。需要常驻时，用 `pi install <项目的绝对路径>` 注册工作目录，不要同时加载本地版本和 `dist` 版本。

## 测试

在源码目录构建后运行：

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run test:native
```

`npm test` 使用模拟运行器，不打开麦克风。下列冒烟测试使用原生运行器，也不会录音或播放声音：

- `node scripts/smoke-native.mjs`：下载并校验普通话模型，用一秒静音 PCM 检查推理入口与 JSON Lines 协议。可通过环境变量 `TINYASR_SMOKE_MODEL` 传入已有模型文件。
- `sh scripts/smoke.sh /path/to/zh.tzf.gz`：macOS 上用 Tingting 合成短句并检查识别结果。需要 Python 3 处理测试用 WAV，临时文件在退出时清理。

用已有的 16 kHz、16-bit 小端单声道裸 PCM 测试实时预览（Bash/Zsh）：

```sh
TINYASR_SMOKE_MODEL=/path/to/zh.tzf.gz TINYASR_SMOKE_PCM=/path/to/test.pcm \
  cargo test --release --locked --manifest-path runner/Cargo.toml live_preview_from_pcm -- --ignored --nocapture
```

## 常见问题

- 没有 `/tinyasr`：确认加载的是当前源码，然后在 Pi 的交互式终端里执行 `/reload`。`v0.1.0` 使用 `/asr`。已验证 Pi 1.12.0。
- 音量条没有变化：检查系统默认输入。macOS 和 Windows 还需允许终端访问麦克风；Linux 需要可用的 ALSA 默认输入和 `libasound.so.2`（glibc 2.35+）。Apple Silicon 请使用原生 arm64 Node.js。
- 录音尾段没有文字：在 `/tinyasr status` 比较 `elapsed`（计时）、`captured`（采集）和 `last word at`（末词时间）。采集时长接近计时、但末词明显更早，通常是尾段未识别，不是录音提前停止。单次录音最长 119 秒。
- 想减少空闲内存：运行器默认闲置 60 秒后退出。在 `/tinyasr` 中可改为识别后立即退出或常驻。三个模式都会在停止录音后释放麦克风。
- 配置或模型损坏：直接运行 `/tinyasr doctor`。确认后才会备份无效配置并重置设置，或重新下载并校验当前模型。配置重置不会删除已下载的模型；诊断也不会打开麦克风。
- 提示 `TinyASR is busy`：其他 Pi 实例可能正在更新配置、下载或删除同一个模型。等操作完成再试。若异常退出遗留 `.lock` 目录，`doctor` 会列出位置，但不会自动删除；仅在确认所有 TinyASR 实例均已退出后，才可用 `rmdir` 移除对应空锁目录。

## 分发

[Pi 扩展](../index.ts)通过标准输入和输出与 [Rust 运行器](../runner/src/main.rs)交换 JSON Lines。[分发工作流](../.github/workflows/distribute.yml)在三个原生平台上测试和构建；全部通过才打包并更新 `dist`。分发包不包含语言模型或开发依赖。CI 使用静音测试，不覆盖实体麦克风。

## 上游许可

- [TinyASR](https://github.com/dkaraush/tinyasr/tree/c2e03f26442ab2e4b9e14c3919a85eede2f86d84)及[语言模型](https://huggingface.co/TelegramMessenger/TinyASR/tree/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models)：[Apache-2.0](../licenses/TinyASR-Apache-2.0.txt)。
- [Silero VAD](https://github.com/snakers4/silero-vad)：[MIT](../licenses/Silero-VAD-MIT.txt)。VAD 模型取自同一快照，校验 SHA-256 后嵌入运行器。
