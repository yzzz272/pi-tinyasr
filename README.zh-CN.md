# pi-tinyasr

<kbd><a href="README.md">English</a></kbd>

[Pi](https://pi.dev/) 的离线语音输入插件。边说边看预览，停录后只把最终文字插入草稿，不会自动发送。

## 安装

```sh
pi install git:github.com/yzzz272/pi-tinyasr@dist
```

需要 Git 和 Node.js 22.19+。支持 **macOS arm64、Windows x64、Linux x64**，无需本地编译。Linux 需要 glibc 2.35+ 和 ALSA 运行库。

Apple Silicon Mac 已实测麦克风输入。Windows 和 Linux 构建通过了 CI，尚未实测实体麦克风。

如果只想下载当前平台的运行器，可以从 [Release 页面](https://github.com/yzzz272/pi-tinyasr/releases)下载对应压缩包，解压后运行 `pi install <解压目录的绝对路径>`。

更新 Git 安装：运行 `pi update git:github.com/yzzz272/pi-tinyasr@dist`，然后在 Pi 中执行 `/reload`。

## 使用

从 `v0.1.1` 起，使用 `/tinyasr` 打开英文界面。语言选项以各自的文字显示，例如 English、简体中文、繁體中文。旧版 `v0.1.0` 使用 `/asr`。

1. 输入 `/tinyasr`，在 **Recognition language** 中选择识别语言并下载模型。
2. 按 `Ctrl+Alt+V` 开始录音，等 **Recording** 出现后说话。
3. 再按 `Ctrl+Alt+V`，或按 `Enter`（`v0.2.1` 起支持）停录。最终文字只插入草稿，不会发送。
4. 按 `Esc` 取消，不改动草稿。

在语言选择器中，用 **Search languages…** 按原文名称、英文名或代码搜索。已安装的语言排在前面。录音开始后即显示倒计时，最后 15 秒变为红色，到 119 秒自动停止。

快捷键不可用时，用 `/tinyasr toggle`。模型位置和上次录音摘要见 `/tinyasr status`。如果运行器不可用、配置损坏或模型无法加载，用 `/tinyasr doctor` 检查与修复。

## 模型与隐私

[语言模型](catalog.ts)从 Hugging Face 按需下载并校验。普通话简体和繁体共用一个约 37 MB 的模型。

下载后，识别在本机完成。插件不保存录音，也不上传音频或识别结果。

## 开发

从源码构建、故障排查和分发流程见[开发文档](https://github.com/yzzz272/pi-tinyasr/blob/main/docs/development.md)。

上游：[TinyASR 与模型（Apache-2.0）](licenses/TinyASR-Apache-2.0.txt)、[Silero VAD（MIT）](licenses/Silero-VAD-MIT.txt)。
