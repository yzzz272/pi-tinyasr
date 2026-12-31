# Handoff：把 pi-tinyasr 移植到 OpenCode

## 起点

从 [pi-tinyasr 的 `main`](https://github.com/yzzz272/pi-tinyasr/tree/main) 开始。`dist` 和版本标签是分发快照，只有安装所需文件，**没有 Rust 源码和构建脚本**。如果不希望新项目继承原仓库的公开提交元数据，用源码快照新建仓库，而不是继承 Git 历史。

Pi 版已发布：GitHub Release 和 npm `pi-tinyasr@0.1.0` 均已确认。Apple Silicon macOS 的麦克风已由维护者实测；Windows x64 和 Linux x64 通过原生构建、单元测试和无麦克风烟测，未实测实体麦克风。OpenCode 版尚未实现。新项目应使用独立的插件 ID、包名和发布流程，不覆盖 Pi 版。

## 要保留的行为

- Pi 和 OpenCode 的菜单、录音状态和错误提示使用英文，不提供界面语言切换。识别语言以各自的文字显示（如 English、简体中文、繁體中文）；界面不翻译预览或最终稿。
- 快捷键开始、结束录音；`/tinyasr` 打开菜单，`/tinyasr toggle` 是备用录音入口。录音时显示音量、时长和可修正的预览，预览不进入草稿。
- 停止后仅把最终识别结果交给草稿适配层（`DraftSink`）一次，保留已有内容和附件，绝不自动发送。`Esc` 取消录音或识别，不改动草稿。退出、卸载、切换会话时释放资源，不能把旧结果插到新会话。
- 在本机采音和识别，不写录音文件，不上传音频或转写。模型按需联网下载，之后识别离线；不要引入 Python 推理、后台 HTTP 服务或云 ASR。连接远程 OpenCode 时也应在操作者的机器上启动运行器。

## 代码地图

| 文件 | 处理方式 |
| --- | --- |
| `runner/src/{main,audio,capture,preview}.rs`、`runner/Cargo.*`、`runner/assets/` | 原样复用 Rust 运行器。CPAL 采集系统默认麦克风，转换成 16 kHz 单声道。`Session` 产出预览，`Transcription` 对完整录音做最终识别。Silero VAD 内嵌。 |
| `recorder.ts` | 复用子进程和录音状态机。没有运行时 Pi 依赖；`Mode` 是类型导入。把 UI 字符串、会话归属和宿主生命周期留给新适配层。 |
| `platform.ts` | 复用二进制查找。macOS arm64：`bin/pi-tinyasr-runner`；Linux x64：`bin/pi-tinyasr-runner-linux-x64`；Windows x64：`bin/pi-tinyasr-runner-win32-x64.exe`。Linux 发布底线是 glibc 2.35+ 和 `libasound.so.2`。 |
| `catalog.ts`、`store.ts` | 复用目录和下载逻辑。把 `getAgentDir()` 改成注入用户级数据路径，配置独立于 Pi；模型目录可允许用户显式指定，不要默认迁移或删除 Pi 模型。 |
| `index.ts` | 仅作交互参考，重写为 OpenCode TUI 入口。这里的 Pi 快捷键、菜单、widget、`pasteToEditor`、卸载钩子都不能照搬。 |
| `test/`、`scripts/`、`.github/workflows/distribute.yml` | 保留原生测试、编译和打包门槛；将 Pi loader、`pi` manifest 和 `dist` 发布流程换成 OpenCode 的配置和安装测试。 |

模型目录有 94 个语言/书写选项、37 个包。普通话 `zh-Hans`、`zh-Hant` 共用 `zh.tzf.gz`。下载用固定快照和白名单，流式写 `.part`，通过大小和 SHA-256 校验后原子重命名；失败或取消不覆盖已有模型。不要把语言代码当作独立文件名，也不要把权重打进插件。

上游 TinyASR 源码固定到 `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`，Hugging Face 模型固定到 `0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239`。`scripts/build.mjs` 只获取需要的源码，显式批量取 blob 的步骤解决过 Windows 构建失败，不要退回依赖 Git 懒加载。保留 `licenses/` 中的 TinyASR Apache-2.0 和 Silero MIT 许可；插件自己的发布许可另行确认。

## 运行器协议

启动 `RUNNER MODEL_PATH LANG`，以参数数组传给子进程，不经过 shell。stdin/stdout 为 UTF-8 JSON Lines；日志不要混到 stdout。

| 输入 | 输出 |
| --- | --- |
| 启动并加载模型 | `{"event":"ready"}` |
| `{"cmd":"start"}` | `{"event":"recording","meter":true}` |
| `{"cmd":"meter"}` | 可选 `{"event":"preview","text":"..."}`，随后 `{"event":"meter","ms":500,"peak":0.1}` |
| `{"cmd":"stop","ack":true}` | 新运行器先发 `{"event":"stopped"}`，再发 `{"event":"result","text":"...","audioMs":1234,"wordEndMs":1000,"gain":1}`；旧运行器只发 `result` |
| `{"cmd":"cancel"}` / stdin EOF | 释放设备；前者返回 `{"event":"cancelled"}`，后者退出 |

- 状态机：加载 → 录音 → 停止采集 → 最终识别 → 清理。采集线程独立读取输入命令；收到停止请求立即冻结录音，关闭设备后才发 `stopped`。停止后的迟到预览只丢弃，不影响合法的最终结果。兼容不发 `stopped` 的旧运行器。
- 保持 500 ms 单飞轮询，收到 `meter` 才允许再发一次。空 `preview.text` 表示撤回；没有该事件则沿用上次预览。取消或旧进程退出后不接收迟到的结果。
- Pi 取消时终止子进程，从而同时中止采音和最终解码。已有启动 30 秒、录音 119 秒、停止/识别 60 秒超时；Rust 对采集设 120 秒硬上限。默认平衡模式在闲置 60 秒后卸载，另有识别后即退和常驻模式。常驻的是模型，不是麦克风。
- `audioMs` 表示采集长度，`wordEndMs` 是最后识别到的词。不要把两者差异直接判断为采音截断。显示预览前去掉终端控制序列，按显示列宽裁剪中文。

## OpenCode 接入

截至 2026-12-30，官方稳定版和 `@opencode/plugin` 已确认存在 `2.7.0`。首版建议只支持 **OpenCode 2.x 的本地 TUI**，从 2.7.0 固定版本验证，不承诺 V1、Desktop、Web 或无头运行。

- TUI-only 包通过 `package.json` 的 `exports["./tui"]` 暴露入口，在 `cli.json` 的 `plugins` 中加载。从 `@opencode/plugin/tui` 导入 `Plugin`，用 `Plugin.define({ id, setup })`；在 setup 返回清理函数，取消下载、计时器、录音和残留结果。先验证 TUI 宿主能使用 `node:child_process` 和本地文件系统。
- 用 `context.keymap.layer` 注册快捷键和 slash 命令；仅在插件的录音或识别期间消费 `Esc`。用 `context.ui.dialog` / `context.ui.toast` 做设置与提示，用 `context.ui.slot` 的 `session.composer.top` 展示预览。不要替换整个输入框。
- **先确认插入草稿的接口，再做其他 UI。** 核对的 2.7.0 公共 TUI `UI` 类型没有 `context.ui.prompt.append` 或 setter；源码中的 `tui.prompt.append` 是内部事件，监听端按目录过滤，不能据此保证按会话或客户端投递。没有验证到可直接使用的 v2 公共追加接口。不要当成已接通，也不要用会发送请求的 `session.prompt` / `prompt.submit` 来替代。
- 录音开始时记住本地 TUI 实例、会话和录音任务；结束时归属不明或已切换就不写草稿。先用假文本证明：已有草稿的光标位置只插入一次，切换标签/退出后不插入，且没有发送消息。若无可靠的本地追加接口，改用 `context.ui.dialog` 或插件面板展示最终文本供手动复制，明确标为降级；不默认写剪贴板、模拟全局按键或向远端发转写。

参考：[OpenCode TUI 插件文档](https://opencode.ai/docs/build/plugins/cli/)、[2.7.0 TUI 公共类型](https://github.com/anomalyco/opencode/blob/v2.7.0/packages/plugin/src/tui/context.ts)、[2.7.0 composer 源码](https://github.com/anomalyco/opencode/blob/v2.7.0/packages/tui/src/component/prompt/index.tsx)。

## 首轮验收

1. 新仓先做一个能加载的 TUI 原型：注册命令、显示状态、证明本地草稿插入和清理。首轮不接真实麦克风。
2. 接入现有 `Recorder` 的注入点，用 Node 模拟子进程验证预览更新/撤回、重复最终事件也只交付一次、取消及快速重开、双标签切换、宿主退出和运行器异常退出。检查子进程已回收、不会继续占用麦克风。复用 [Pi 版测试](test/extension.test.ts)的 JSONL 场景，不复用 Pi UI mock。
3. 保持 `npm run build` 和 `npm run test:native` 通过。用 `node scripts/smoke-native.mjs` 跑静音 PCM；需要验证实际识别时，用 `RUNNER MODEL_PATH zh-Hans --pcm FILE` 输入 16 kHz 单声道 i16LE 裸 PCM。macOS 可用 `sh scripts/smoke.sh /path/to/zh.tzf.gz`，其中 `say -v Tingting` 只写到临时目录，不开麦、不播放。不要提交录音、模型、缓存或用户凭据。
4. 先在 Apple Silicon 真机验收（只有用户方便录音时）；其他平台保留已有构建矩阵，并分别标注实体麦克风验证状态。OpenCode 版发布前，用干净配置实测安装、加载、录音路径和资源回收。

首版不做：Desktop/Web、远程录音服务、自动语言检测、自动发送、自定义热词。后续再决定是否扩平台或补热词。
