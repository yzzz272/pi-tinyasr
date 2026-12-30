# pi-tinyasr

**为 Pi 终端提供离线语音输入。** 录音时，编辑器上方显示可修正的实时预览；停止后，只把最终文字插入草稿，不会自动发送。按 `Esc` 则丢弃本次录音，不改动草稿。

适用于 macOS、Windows 和 Linux 上的 Pi 交互式终端。模型按需下载，语音识别不依赖 Python、后台服务或 Telegram 账号。

## 安装

需要 Git、Pi 和 Node.js 22.19+（已验证 Pi 1.12.0）。发布包包含以下原生运行器：

| 平台 | 麦克风输入 |
| --- | --- |
| macOS arm64（Apple Silicon） | Core Audio，使用原生 arm64 Node.js |
| Windows x64 | WASAPI，使用系统默认输入设备 |
| Linux x64 | glibc 2.35+，需要 ALSA 运行库 `libasound.so.2` 和默认输入设备 |

不支持 Intel Mac、Windows/Linux arm64 或 Alpine（musl）。

### 直接安装

```sh
pi install git:github.com/yzzz272/pi-tinyasr@dist
```

`dist` 包含 GitHub Actions 构建好的运行器，不需要本地编译。仓库是私有的，需先让 Git 能访问该仓库。更新时运行 `pi update git:github.com/yzzz272/pi-tinyasr@dist`，再在 Pi 里执行 `/reload`。

### 从源码试用

在 `main` 源码目录用稳定版 Rust/Cargo 构建。macOS 需 Xcode 或 Command Line Tools；Windows 需 MSVC C++ Build Tools；Linux 需 C 工具链、`pkg-config` 和 ALSA 开发包（Debian/Ubuntu 上为 `libasound2-dev`）。

```sh
npm run build
pi -e .
```

首次构建需要联网获取固定版本的 TinyASR 源码及 Cargo 依赖，**不会下载语音模型**。已有当前平台的运行器时可以跳过构建。`pi -e .` 仅在本次会话加载；要长期启用，请在项目目录运行 `pi install "$PWD"`，并保留该目录。更新已安装的版本后，在 Pi 里执行 `/reload`。

## 使用

1. **选模型。** 在 Pi 里输入 `/asr`，选「语言」，例如「普通话（简体）」，确认下载。下载期间可按 `Esc` 取消。
2. **开始说话。** 关闭菜单，按 `Ctrl+Alt+V`。等编辑器上方出现「录音」后说话。音量条反映麦克风输入，预览显示最近的一段文字。
3. **结束或取消。** 再按 `Ctrl+Alt+V`，等最终稿插入编辑器后可继续修改。按 `Esc` 可取消录音或尚未完成的识别。单次录音最长 119 秒。

| 操作 | 用途 |
| --- | --- |
| `/asr` | 切换语言、下载或删除模型、调整内存模式 |
| `/asr toggle` | 开始或停止录音；终端收不到组合键时可用 |
| `/asr status` | 查看模型状态、数据目录和最近一次识别摘要 |

## 模型、内存与隐私

- **模型按需安装。** [语言目录](catalog.ts)包含 94 个语言及书写选项、37 个模型包。普通话简体和繁体共用 `zh.tzf.gz`（37.25 MB），粤语使用独立模型。一次只识别选定的语言，不自动检测语言。
- **模型可跨会话复用。** 模型从 Hugging Face 下载，核对文件大小和 SHA-256 后才启用。默认保存在 `~/.pi/agent/tinyasr/models/`；以 `/asr status` 显示的目录为准。删除共享模型包会同时影响使用它的其他语言选项。
- **识别在本机完成。** 录音音频只保留在内存中。扩展不会保存录音文件，也不会上传音频或识别文字。你主动发送草稿后，消息由 Pi 按当前会话配置处理。

| 内存模式 | 一次识别结束后 |
| --- | --- |
| 节省内存 | 立即退出运行器，释放模型内存 |
| 平衡（默认） | 保留模型 60 秒，方便连续口述 |
| 常驻 | 模型保留到会话结束，或切换语言、模式等操作使运行器退出 |

三种模式停止录音后都会释放麦克风；常驻的是模型，不是录音。

## 遇到问题

- **按键没反应：** 先试 `/asr toggle`。如果没有 `/asr` 命令，用 `pi -e .` 在项目目录启动交互式 Pi。
- **没采集到声音：** 确认系统默认输入设备正确，并在录音时观察音量条。macOS 和 Windows 还需允许终端或桌面应用访问麦克风；Linux 需确认 ALSA 的默认输入可用。
- **最后几句没出现：** 用 `/asr status` 对比「计时」「采集」和「末词」。计时和采集接近、但末词明显更早，表示尾段没有转成文字，不等于录音提前停止。

## 开发与验证

[Pi 扩展](index.ts)负责界面和编辑器插入，[Rust 运行器](https://github.com/yzzz272/pi-tinyasr/blob/main/runner/src/main.rs)负责采音和推理；两者通过标准输入输出交换 JSON Lines。

`main` 更新后，[分发 workflow](https://github.com/yzzz272/pi-tinyasr/blob/main/.github/workflows/distribute.yml)分别在三个平台上构建、运行测试，并用普通话模型与静音 PCM 验证原生运行器。全部通过才更新 `dist`。分发包不包含开发依赖或语音模型；CI 不会打开麦克风。

首次运行 Rust 测试前，先执行 `npm run build` 准备上游源码。以下检查都不使用麦克风：

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run test:native
```

`npm test` 使用 Pi 加载器和模拟运行器。要用真实普通话模型验证最终识别，可运行下面的静默测试。它需要 macOS 的 Tingting 语音和 Python 3 标准库，在临时目录合成语音，不播放声音，退出时清理文件：

```sh
sh scripts/smoke.sh /path/to/zh.tzf.gz
```

如果已有单声道、16 kHz、16-bit 小端裸 PCM 格式的普通话语音，可以验证实时预览：

```sh
TINYASR_SMOKE_MODEL=/path/to/zh.tzf.gz TINYASR_SMOKE_PCM=/path/to/test.pcm \
  cargo test --release --locked --manifest-path runner/Cargo.toml live_preview_from_pcm -- --ignored --nocapture
```

## 上游与许可证

- [TinyASR 推理库](https://github.com/dkaraush/tinyasr/tree/c2e03f26442ab2e4b9e14c3919a85eede2f86d84)与[量化模型](https://huggingface.co/TelegramMessenger/TinyASR/tree/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models)：[Apache-2.0](licenses/TinyASR-Apache-2.0.txt)。
- [Silero VAD](https://github.com/snakers4/silero-vad)：[MIT](licenses/Silero-VAD-MIT.txt)。模型取自同一快照，构建时校验 SHA-256 后嵌入运行器。
