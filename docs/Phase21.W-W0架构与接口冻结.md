# Phase 21.W · W0 架构与接口冻结

- 日期：2026-09-10
- 状态：🟡 代码与依赖盘点完成，用户操作变化待确认；未修改接口、产品代码、UI 或默认入口。
- 当前分支：`codex/phase21-0-experiment-baseline`
- W0 起点：`7c98870`（Phase 21.1 收口）；稳定产品代码仍继承 `main@5cc00093aa67d805a2153cc267bd9bcec132d4ab` 的 496/496 客户端验收基线，之后的提交为测试、文档、许可证和 Git 外试验，不把被否决模型接入产品。
- 迁移原则：先保持业务语义与 Electron 对照不变，再替换运行容器；浏览器永远不直接提交任意本机路径给服务端。

## 1. 当前运行与依赖基线

| 项目 | 当前事实 | W 阶段冻结口径 |
| --- | --- | --- |
| 前端 | React + Vite 8.2.2，生产构建为静态文件 | W2 由同一个回环本地服务提供静态页面，不另起跨域前端服务 |
| 桌面容器 | Electron 43.4.1；Chromium 150 系列、内置 Node 24 系列 | Electron 保留到 W5 通过，只作对照与回退，不再作为未来默认入口 |
| 开发 Node | 本机 Node 26.7.0 / npm 11.19.0 | 源码部署支持线冻结为 Node 24 LTS；Node 26 仅是当前开发机实测，不作为最低版本 |
| 构建下限 | Vite 8 要求 Node 20.19+ 或 22.12+；Electron 包要求 Node 22.12+ | 不支持已停止维护的 Node 20；W1 增加 `engines` 并用 Node 24 LTS 复验后才落地 |
| 媒体 | `ffmpeg-static` 5.3.0 | 保持原生 FFmpeg；W0 不换解码/转码实现，W5 分平台校验二进制与许可 |
| 推理 | `onnxruntime-node` 1.21.1 + 现有规则/影子模型 | 保持现有已验证引擎；Phase 21.1 被否决权重不进入迁移 |
| 当前实机 | macOS 26.6.2 arm64；Chrome 152.0.7977.83 | 这是唯一已有 W0 盘点证据，不外推为完整支持矩阵 |

版本依据：Vite 官方文档声明 Vite 8 的 Node 下限为 20.19+ 或 22.12+；Node 官方当前把 24 系列列为 LTS、26 系列列为 Current；Electron 官方 43 系列使用 Chromium 150 / Node 24。依赖仍使用 lockfile 的精确版本，`package.json` 中的 `latest` 是 W1 前必须消除的可重现性风险。

### 拟支持矩阵（W0 冻结目标，不等于已验收）

| 平台 | 目标 | 当前证据 | 状态 |
| --- | --- | --- | --- |
| macOS arm64 | 本地服务 + Chrome 152 或更新的稳定版 | 当前机器、现有 Electron 与自动测试；尚未有本地 Web 闭环 | 🟡 首个实现与验收目标 |
| macOS x64 | Node 24 LTS + Chrome 稳定版 | 依赖声明可安装性尚未实机验证 | ⬜ W5 前实机验证 |
| Windows 11 x64 | Node 24 LTS + Edge/Chrome 稳定版 | 无当前实机证据；SIGSTOP/SIGCONT 明确不可复用 | ⬜ W4/W5 实机验证 |
| Safari | 不纳入首轮 | 未验证大文件、Range、SSE 与文件交互 | 延后 |
| 手机、局域网、公网 | 不纳入 | 本地服务只监听 `127.0.0.1` | 排除 |

## 2. Electron 边界盘点

当前 `electron/preload.cjs` 暴露 33 个 IPC 调用和 1 个进度事件订阅。迁移不能把 IPC 名字原样公开为“任意参数 HTTP RPC”，而应按资源归属分组。

| 当前 IPC 组 | 数量 | 当前职责 | W 阶段服务边界 |
| --- | ---: | --- | --- |
| `video:*` | 3 | 选择/拖入绝对路径、探测、预览代理和缩略图 | `assets`：受控导入、媒体身份、探测与预览任务 |
| `hoop:*` / `ball:*` / `detection:*` | 3 | 篮筐定位、篮球局部跟踪、整段识别 | `analysis tasks`：只接收 assetId/projectId 与版本化配置 |
| `projects:*` | 6 | 当前项目创建、保存、恢复、清空与源视频重定位 | `projects`：服务端白名单存储，不接受浏览器拼接路径 |
| `clips:*` | 3 | 自动范围、冲突计划、缩略图 | `clips`：纯规则接口与受控媒体派生物 |
| `reviews:*` / `regression-reviews:*` | 4 | 历史/回归复核 | 保留为开发或显式导入通道，不自动污染项目反馈 |
| `feedback:*` | 3 | 不可变反馈提交、读取、撤销 | `feedback`：沿用 projectId/runId/稳定身份和不可覆盖规则 |
| `export:*` | 3 | 预检、执行、目录选择 | `exports`：输出目录由服务配置或授权 ID 表示，不接受任意目录字符串 |
| `analysis:*` | 6 | 查询、启动占位、暂停、继续、取消、重试 | `tasks`：创建、快照、控制；SSE 只广播状态，不作为唯一事实源 |
| `system:*` | 2 | 资源状态、诊断导出 | `system`：脱敏资源状态；诊断下载与保存位置分离 |

进度事件 `analysis:progress` 对应未来 `GET /api/v1/tasks/events`（SSE）；任何断线后必须先用 `GET /api/v1/tasks/:id` 读取持久化快照，再恢复订阅。API 使用 `/api/v1` 版本前缀；错误返回稳定代码、用户文案和可选 requestId，不泄露绝对路径、会话令牌或内部堆栈。

## 3. 文件、媒体与数据边界

### 当前数据目录

- `projects/index.json` 与 `projects/<projectId>.json`：单一当前项目。
- `tasks/current.json`：单一后台任务及安全恢复状态。
- `feedback/<projectId>/<snapshotId>.json`：不可变反馈快照。
- `detection-runs/<projectId>/<recordId>.json`：不可变检测记录。
- `candidate-reviews.json`、`regression-reviews.json`：旧复核/开发复核通道，不自动并入项目。
- `cache/previews`、`cache/thumbnails`、`cache/candidate-thumbnails`、`cache/export-previews`：可清理派生缓存。
- `import-preferences.json`：Electron 最近导入目录；Web 模式不能依赖浏览器返回绝对路径。

W 阶段使用单独可配置数据目录，默认不复用或覆盖 Electron `userData`。只有复制出的隔离副本可用于迁移测试；W5 前不移动、清理或静默升级原目录。

### 当前媒体协议风险

`basketcut-media://local/video?path=<absolute-path>` 当前只检查路径为绝对路径、存在且为文件，随后提供 Range；这依赖 Electron 私有协议与受信渲染进程，不能直接翻译为 HTTP 查询参数。未来媒体接口必须使用服务端生成的 assetId/derivativeId，服务端从登记表解析真实路径并验证归属；拒绝 `..`、符号链接逃逸和未授权文件。MIME 不能继续固定为 `video/mp4`，需按登记的媒体类型返回，保留 `Accept-Ranges`、206 和 416 语义。

### 路径与导出风险

- 当前拖放通过 `webUtils.getPathForFile` 获取绝对路径；普通浏览器没有等价能力。
- 当前导出请求携带 `sourcePath`、`outputDirectory` 和解析后的输出绝对路径；Web API 不能接受这些字段作为授权依据。
- 当前项目保存源视频绝对路径；W3 前先引入服务端 assetId 映射，但 W 阶段不提前实施 Phase 21.3 的新项目格式。
- 当前缓存 key 含绝对路径、size、mtime；仅用于派生缓存，不可冒充视频 v2 内容身份。
- 导出临时目录位于用户选择的输出目录，取消/失败只允许清理本次 `.basketcut-export-*`，不得扩大删除范围。

## 4. 任务与平台依赖

当前任务类型为 preview、detection、ball-tracking、hoop-location、export；状态为 running、paused、completed、cancelled、failed。持久化快照能在进程重启后把运行中任务恢复为安全暂停，但真正继续时可能从步骤起点重跑，不是帧级断点续算。一次只允许一个重任务，候选缩略图/导出预检另有互斥锁。

必须抽象的 Electron/平台能力：

- `BrowserWindow`、`dialog`、`Notification`、`powerSaveBlocker`、`powerMonitor`、`protocol`、`app.getPath`。
- macOS `/usr/bin/memory_pressure`；其他平台只可使用真实的 Node `os` 回退，不显示虚构温度数据。
- `SIGSTOP` / `SIGCONT` 暂停仅适用于 POSIX；Windows 需要 W4 的协作式检查点或明确降级，不能保留一个无效“暂停”按钮。
- FFmpeg 子进程、ONNX Runtime 原生包、文件重命名原子性与符号链接处理必须分别在 macOS/Windows 验证。
- 网页关闭不等于服务停止；任务归服务拥有。停止服务时若有任务运行，必须走安全取消/等待，而不是由页面卸载事件控制。

## 5. 用户操作变化草案（未获确认，不实施）

以下均是 W0 为后续实现准备的交互决策，不代表当前界面已经或即将自动改变。

### D-W0-01 导入视频

推荐默认：用户在浏览器选择或拖入视频后，页面显示文件名和大小，确认后由浏览器分块传给同机服务，保存到 BasketCut 管理的素材目录；进度显示“正在导入到本机”，可取消，失败只清理本次临时文件。优点是跨 Chrome/Edge、路径权限和重启恢复口径稳定；代价是大视频需要额外磁盘和一次本机复制。

可选高级方式：启动服务时显式配置一个“允许素材目录”，页面只列举该目录内文件，不复制视频。不能让网页任意浏览整个磁盘，也不能让文本框提交任意路径。

### D-W0-02 导出结果

推荐默认：导出前在网页选择质量/方式/文件名，服务端生成到配置的本机导出目录；完成后显示“在文件夹中查看”不可跨平台保证，因此首轮提供“下载一份”和明确的本机保存路径说明。若下载，会额外复制一份到浏览器下载目录，页面必须提示磁盘占用。

高级方式：启动时配置固定导出目录。网页只引用 outputDirectoryId，不能提交绝对路径。

### D-W0-03 启动与停止

推荐源码首版：安装 Node 24 LTS 后，在项目目录执行一个统一启动命令；命令只监听 `127.0.0.1`，生成单次会话令牌并自动打开默认浏览器。终端持续显示服务状态但不打印原视频路径。页面提供“服务运行中”状态；停止通过终端命令完成，运行任务时明确要求安全取消/等待。

后续可做双击启动器，但不在 W0/W1 中伪装成已完成的安装包。

### D-W0-04 首轮浏览器

推荐首轮正式支持桌面 Chrome 与 Edge 当前稳定版；当前只实测到 macOS Chrome 152。Safari 延后，不用未验证浏览器扩大支持声明。

## 6. W0 关闭条件与后续

已完成：

- 冻结产品代码、评估与依赖基线。
- 盘点全部 33 个 IPC、1 个进度事件、持久化目录、媒体协议、后台任务和平台能力。
- 明确本地 Web 的资源化 API 边界、回环监听、SSE 恢复和路径安全红线。
- 给出 Node/browser 目标矩阵与导入、导出、启动操作草案。

待用户确认：D-W0-01～04。确认后补成冻结决定并完成 W0；在此之前不进入 W1 服务抽离，也不修改 UI。W1 首批仅抽离纯业务服务与平台适配接口，保持 Electron 对照可运行；任何可见页面改动仍需单独说明和确认。
