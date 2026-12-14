# Magpie for Hana

把 [magpie](https://github.com/yetone/magpie)（yetone 的多 agent 模型统一管理器）包装成 **HanaAgent 的 v2 App**。

## 它解决什么问题

magpie 是个很好用的东西：一个界面统一管住机器上所有 AI agent 的模型，还能把你在某处登录过的订阅复用给别的工具。但它有个使用上的摩擦——**你得记得打开它**。托盘图标常驻，每次换模型都要先找到那个图标。

这个 App 把 magpie 变成 Hana 的一部分：

- **先找本机、再取**：第一次启动先看电脑上是不是已经装过 magpie（问正在跑的进程、PATH、几个常见位置，再用 `--version` 认身份）；有就直接用你那份，不再下载。没有才从官方分发站按平台取一份最新版（100 MB 量级，校验 sha256）。设置页明示用的是哪份，也能改回自己取或手填路径
- **Hana 启动即拉起 magpie**（无托盘、无窗口），**Hana 关闭即随之停止** —— 进程的开关握在 Hana 手里
- **整页工作区**：在 Hana 里直接用 magpie 的完整界面，配色跟随 Hana 主题
- **四路媒体供应商**：把 magpie 里真正能跑的模型接成 Hana 的媒体提供方，生图、生视频、语音合成（TTS）、语音识别（ASR）都能在 Hana 里直接用，不必切回 magpie 界面
- **magpie 用不上的功能可以隐藏**（只藏入口，不解除底层能力）
- 另有一个 `magpie` 工具，让 Agent 能查模型清单、订阅额度、按来源分组看可用模型

## 安装

从 Hana 的扩展市场安装，或使用 `dist/` 里的打包产物。

首次加载会请求以下能力，都可在 设置 → 应用能力 里随时撤销：

| 能力 | 用途 |
|---|---|
| `app/runtime.execute` | 拉起 magpie 本体 |
| `app/runtime.local-machine` | 以本机用户权限运行它 |
| `app/runtime.network` | 它要连外网调模型，也要监听本地端口 |
| `app/tools.expose-to-model` | 让 Agent 能调用 `magpie` 工具 |
| `app/resources.read` | 设置页的「浏览」用系统文件选择框挑一份本机 magpie（只用来取路径） |

## 它放在哪、会不会动我的东西

**不会动你的任何现有配置。** 具体来说：

```
{HANA_HOME}/apps/magpie-hana/         插件本体（只读）
  vendor/exe.json                     取本体的来源与校验锚点（不带 exe）
{HANA_HOME}/app-data/magpie-hana/     运行时数据（可写、卸载保留）
  bin/magpie.exe                      首次运行时取到的本体
  bin/data/                           便携模式：magpie 的全部状态都在这
```

- **不碰** `~/.config/magpie`（你自己装的 magpie 的配置目录）
- **不抢** 3425 端口
- **不自动更新** exe（更新会重启进程、中断对话，所以交给你手动决定）
- 本体只在**缺失时**才去取，**已存在绝不覆盖**（避免降级事故）。所以包里那份二进制已经去掉：它只对从没跑过 magpie 的机器有意义，而现有用户的 exe 早被 magpie 自己更新走了

## 媒体供应商

装完就在「多媒体」里多一个叫 magpie 的供应商，四个能力各自列出 magpie 当下真能跑的模型。

| 能力 | 走哪条通道 | 产物 |
|---|---|---|
| 生图 | `POST /v1/images/generations` | 图片落进 `app-data/magpie-hana/generated/` |
| 生视频 | `POST /v1/videos` + 轮询 + 取成品 | mp4 同目录 |
| 语音合成 | `POST /v1/audio/speech` | wav 同目录 |
| 语音识别 | `POST /v1/audio/transcriptions` | 文本直接回给会话 |

几个实际约束：

- **模型表跟着 magpie 走**，不写死。magpie 的默认模型列表只有对话模型，媒体模型要按 `?kind=image|video|speech|transcription` 过滤才列得出来，本 App 就是这么取的；你在 magpie 里加一个供应商，这里会跟着多出模型
- **生成必须点名模型**。magpie 的套餐通道只在模型被点名时才用，所以宁可报错也不替它挑
- **音色只能用厂商默认**。magpie 没有对外声明音色目录，所以这里不给你一个点不动的下拉框；以后它有了，填进 `voices` 就行
- **生图/生视频/语音都在本 App 的代理进程里跑**，不在 App 主进程：那个进程读不了会话附件、写不了大文件、出站还有白名单，只有代理进程能一条龙把「网关 → 下载 → 落盘」做完

## 界面

工作区挂载在 magpie 自己的 web 界面上（`magpie web` 模式），由本 App 的反代注入：

- **主题**：把 Hana 当前的明暗与配色映射成 magpie 的 CSS 变量
- **功能隐藏**：设置页里可以勾选隐藏 Library / Sessions / Routing 等入口

隐藏是「盖住」而不是「删掉」：底层能力还在，只是界面上没有入口。如果哪天 magpie 改了选择器名，表现是**那个入口重新冒出来**，不会白屏。

## 工具

```
magpie(action="status")        托管状态、端口、网关健康
magpie(action="models")        列出全部可用模型
magpie(action="quotas")        各订阅的额度余量
magpie(action="agents")        按来源分组看可用模型
magpie(action="hidden", hidden=["library","sessions"])   设置隐藏
magpie(action="start"|"stop")  手动起停
```

## 已知边界

- **平台**：Windows 实测可用（`magpie-windows-amd64.exe`，arm64 换 arch 同名）。macOS 与 Linux 的获取与启动已按平台接好（macOS 用 `magpie-cli-darwin-arm64`，Linux 用 `magpie-linux-amd64`，两者都是带 web UI 的 CLI 构建），但**未在真机跑过**：`magpie web` 的公告行、便携 `data/` 落点、`MAGPIE_WEB_KEY` 这三条要一台 Mac 才验得了
- **首次启动要取本体**：首次运行要等十几秒到一分钟（100 MB 量级，实测 2.1～8.4 MB/s），卡片里会显示百分比与字节数；之后只要几秒
- **离线要靠手工投放**：分发站与 GitHub 都不通时，把上游那一份按原名放进 App 目录的 `vendor/` 再启动（Windows 是 `magpie-windows-amd64.exe`，macOS/Linux 是 `magpie-cli-<os>-<arch>`），它会复制进数据目录，已有本体时不覆盖
- **更新需手动**：magpie 会自更新，但 `magpie web` 模式本身不含自动更新逻辑；本 App 也不自动执行，因为更新会重启进程。

## 开发

```
node tools/selftest.mjs <exe路径> <隔离工作目录>     # 隔离自测：不碰真实环境
```

设计文档、全部已核实事实与红线清单见 `doc/接手文档.md`。

## 许可证

本 App 以 MIT 授权，见 `LICENSE`。

内置的 magpie 由 [yetone](https://github.com/yetone) 开发，同样以 MIT 授权，
版权归 Copyright (c) 2026 yetone 所有。许可证原件见 `vendor/LICENSE-magpie`。
本 App 未修改 magpie 的任何代码，只是通过网络接口与命令行调用它。
