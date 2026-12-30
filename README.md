# pi-tinyasr

[Pi](https://pi.dev/) 的离线语音输入插件。边说边看预览，停录后只把最终文字插入草稿，不会自动发送。

## 安装

```sh
pi install git:github.com/yzzz272/pi-tinyasr@dist
```

需要 Git、Node.js 22.19+ 和仓库访问权限。支持 **macOS arm64、Windows x64、Linux x64**，无需本地编译。Linux 需要 glibc 2.35+ 和 ALSA 运行库。

更新：`pi update git:github.com/yzzz272/pi-tinyasr@dist`，然后在 Pi 中执行 `/reload`。

## 使用

1. 输入 `/asr`，选择语言并下载模型。
2. 按 `Ctrl+Alt+V`，等「录音」出现后说话。再按一次结束，最终文字会插入草稿。
3. 录音或识别期间，按 `Esc` 可取消，不改动草稿。

快捷键不可用时，用 `/asr toggle`。模型位置和上次录音摘要见 `/asr status`。

## 模型与隐私

[语言模型](catalog.ts)从 Hugging Face 按需下载并校验。普通话简体和繁体共用一个约 37 MB 的模型。

下载后，识别在本机完成。插件不保存录音，也不上传音频或识别结果。

## 开发

从源码构建、故障排查和分发流程见[开发文档](https://github.com/yzzz272/pi-tinyasr/blob/main/docs/development.md)。

上游：[TinyASR 与模型（Apache-2.0）](licenses/TinyASR-Apache-2.0.txt)、[Silero VAD（MIT）](licenses/Silero-VAD-MIT.txt)。
