# pi-tinyasr

Pi 终端里的离线语音输入，首版适用于 Apple Silicon Mac。录音结束后，TinyASR 在本机识别，文字插入当前编辑器，不自动发送。不需要 Python 推理环境、独立推理服务或 Telegram 账号。

## 从源码试用

需要原生 arm64 终端、Git、Node.js 22.18+、Pi、稳定版 Rust/Cargo 和 Xcode Command Line Tools（或完整 Xcode）。在项目根目录执行：

```sh
npm run build
pi -e .
```

首次构建会联网获取固定版本的 TinyASR 源码和 Cargo 依赖，不下载语言包。已经有 `bin/pi-tinyasr-runner` 时可跳过构建。`pi -e .` 只对本次会话生效；如需长期使用本地目录，执行 `pi install .`，不要移动或删除此目录。

## 使用

1. 在 Pi 里输入 `/asr`，选择「语言」，选中所需的语言并确认下载。插件从 Hugging Face 下载到 Pi 用户目录下的 `tinyasr/models/`（默认 `~/.pi/agent/tinyasr/models/`），核对大小和 SHA-256 后才启用。下载期间可按 `Esc` 取消。
2. 关闭菜单，按 `Ctrl+Alt+V`，等状态栏显示「录音」后说话。首次使用时，macOS 可能会提示终端请求麦克风权限。
3. 再按一次结束录音并识别，或者按 `Esc` 取消。单次录音最长 119 秒。如果终端无法发送组合键，可以用 `/asr toggle` 开始和结束。
4. `/asr status` 查看语言和运行器状态。`/asr` 的模式菜单可以选择节省内存（用完退出）、平衡（默认，识别后空闲 60 秒退出）或常驻（保留到本次会话结束）。三种模式在停止录音后都会释放麦克风。

删除语言包会同时影响使用该文件的其他语言或书写变体，删除前会显示确认提示。

普通话简体、繁体共用 `zh.tzf.gz`（37.25 MB），粤语使用独立的 `yue.tzf.gz`。每次只加载一个语言包、识别一种选定语言，不自动检测语言。语言和书写变体来自模型头，见 `catalog.ts`。多个 Pi 进程共享磁盘上的语言包，但不会共享进程内存。

语音在本机处理，不向模型下载站发送录音或识别文本。提交编辑器内容后，文字会按当前 Pi 会话的设置发送给模型提供商。

## 开发与验证

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run build
npm run test:native
sh scripts/smoke.sh /path/to/zh.tzf.gz
```

`npm test` 使用 Pi 加载器和模拟运行器，不调用麦克风。最后一步是可选的静默集成测试，需要 macOS 的 Tingting 语音和 Python 3 标准库。脚本将固定的合成中文写入临时目录，测试原生推理并输出耗时、峰值内存；不会采集麦克风或播放声音，退出时清理合成文件。

## 上游与许可证

- [TinyASR 推理库](https://github.com/dkaraush/tinyasr/tree/c2e03f26442ab2e4b9e14c3919a85eede2f86d84) 与[量化模型](https://huggingface.co/TelegramMessenger/TinyASR/tree/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models)：Apache-2.0，见 `licenses/TinyASR-Apache-2.0.txt`。
- [Silero VAD](https://github.com/snakers4/silero-vad)：MIT，见 `licenses/Silero-VAD-MIT.txt`。`runner/assets/silero_vad.onnx.gz` 取自上述模型快照，构建时校验 SHA-256 并嵌入运行器。
