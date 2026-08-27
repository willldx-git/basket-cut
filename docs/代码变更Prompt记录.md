# 代码变更 Prompt 记录

本文档用于按时间顺序记录用户发起的、会直接导致本项目代码发生变更的原始 Prompt。

## 记录规则

- 只记录会导致项目代码新增、修改或删除的用户 Prompt。
- Prompt 按用户原文记录，不改写、不概括、不补充未表达的内容。
- 需求讨论、方案咨询、计划制定、问题确认、UI 原型设计以及单纯的文档维护 Prompt 暂不记录。
- 只进行代码检查、解释、评审或问题诊断，且没有修改代码时，不记录。
- 同一个 Prompt 同时包含讨论和代码修改要求时，完整记录该 Prompt。
- 每次完成代码修改后，在文档末尾追加一条记录，不覆盖历史内容。
- 不根据现有代码反推或补写无法确认原文的历史 Prompt。

## 记录格式

### 0001 · YYYY-MM-DD HH:mm

**Prompt 原文**

> 用户原始 Prompt

**对应代码变更**

- 修改文件：`待填写`
- 变更说明：待填写

## Prompt 记录

### 0001 · 2026-08-24 15:35

**Prompt 原文**

> 整体方向 ok，你开始启动项目吧

**对应代码变更**

- 修改文件：`.gitignore`、`README.md`、`index.html`、`package.json`、`package-lock.json`、`electron/main.cjs`、`electron/preload.cjs`、`src/App.tsx`、`src/main.tsx`、`src/styles.css`、`src/types.ts`、`src/vite-env.d.ts`、`tsconfig.app.json`、`tsconfig.json`、`tsconfig.node.json`、`vite.config.ts`
- 变更说明：初始化 Electron + React + TypeScript 的 macOS 客户端项目，搭建主界面、基础本地 IPC 能力、依赖和构建配置，并同步创建项目说明文档。

---

### 0002 · 2026-08-24 16:06

**Prompt 原文**

> 嗯，你把 demo 数据都移除掉，恢复到真实最初始的数据。另外，我希望右侧的任务执行中心对应的面板，可以支持折叠收起

**对应代码变更**

- 修改文件：`src/App.tsx`、`src/main.tsx`、`src/styles.css`、`src/empty-states.css`、`electron/main.cjs`
- 变更说明：移除演示片段和模拟分析数据，恢复真实空白初始状态；增加任务执行中心的折叠与展开交互，并禁用当前不可用的操作。

---

### 0003 · 2026-08-24 16:23

**Prompt 原文**

> 我希望整个这个面板支持展开和收起。另外，我希望支持拖拽文件进行导入。

**对应代码变更**

- 修改文件：`src/App.tsx`、`src/empty-states.css`、`electron/preload.cjs`、`electron/main.cjs`、`src/types.ts`
- 变更说明：将右侧任务与资源区域改为整面板折叠和展开；增加全窗口视频文件拖拽导入、文件校验、本地路径传递及拖拽状态提示层。

---

### 0004 · 2026-08-24 16:29

**Prompt 原文**

> 你收起按钮，做成在右侧面板左端的一个小把手组件，而不是在面板里面右上角显示的文字按钮。

**对应代码变更**

- 修改文件：`src/App.tsx`、`src/empty-states.css`
- 变更说明：将右侧面板的文字收起按钮改为位于面板左侧边缘的小把手组件，并保留展开与收起能力。

---

### 0005 · 2026-08-24 16:33

**Prompt 原文**

> 开始进行下一步把

**对应代码变更**

- 修改文件：`package.json`、`package-lock.json`、`electron/preload.cjs`、`electron/main.cjs`、`src/types.ts`
- 变更说明：开始接入 FFmpeg 的真实视频信息探测、预览、裁剪与导出接口。
- 状态：本轮未完成，工作区仍处于接入过程中的中间状态；`electron/main.cjs` 当前被删除，后续需要恢复或重建后再继续验证。

**完成补充 · 2026-08-24 16:52**

- 修改文件：`package.json`、`package-lock.json`、`electron/preload.cjs`、`electron/main.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`
- 完成说明：已恢复并重建主进程，完成 FFmpeg 媒体探测、HEVC 兼容预览、本地 Range 媒体流、手动片段调整、淡入淡出、多清晰度合成导出及真实任务进度，并通过真实视频端到端验证。
- 状态：已完成本阶段视频处理链；视觉进球识别尚未接入。

---

### 0006 · 2026-08-24 17:00

**Prompt 原文**

> 你进行补齐吧。另外，告诉我现在任务还有哪些待完成，需要进一步一步完成的？

**对应代码变更**

- 修改文件：`src/App.tsx`、`src/empty-states.css`、`README.md`、`docs/PRD.md`
- 变更说明：补齐时间轴播放指针拖动与视频定位、片段整体移动、左右边缘调整入点/出点、逐帧定位、按来源时间排序导出、1×/2×/4× 缩放及缩放刻度滚动同步。
- 验证结果：使用真实 10 秒视频验证播放指针 0→5 秒定位、片段 10→7 秒右裁剪、整体移动至约 2 秒、左裁剪至约 3 秒及 2× 缩放均生效。

---

### 0007 · 2026-08-24 17:20

**Prompt 原文**

> 好，开始下一步之前，这边需要调整。1.没有视频缩略图显示，需要补充上。 2.增加支持移除视频的功能。 3.视频名称过长给缩略了，鼠标移入上面，应该能 hover 显示全部名称。

**对应代码变更**

- 修改文件：`electron/main.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`README.md`、`docs/PRD.md`、`docs/代码变更Prompt记录.md`
- 变更说明：从真实视频画面截帧并缓存 JPEG 素材缩略图；素材卡片增加安全移除按钮，移除只解除当前项目引用而不删除源文件；长文件名保持省略显示并在鼠标悬浮时展示完整名称。
- 验证结果：使用真实 1280×720、10 秒 HEVC 篮球视频验证缩略图为真实篮球场画面；移除后项目恢复空状态且源文件仍存在；长名称悬浮提示已在客户端触发。

---

### 0008 · 2026-08-24 17:35

**Prompt 原文**

> 1.如图片所示，这个 hover 压盖层级有问题，希望是能在最上层，不被其他的要素给压盖住。另外，需要在 hover 中看到文件全称，hover 里面就不要再截断显示了。
> 2.点击移除之后，需要增加一个二次确认弹窗，防止用户误触。 另外，希望删除按钮正常是隐藏的，鼠标移入到素材上方时，才显示出来。
> 3.再次点击导入视频的时候，要记住上次打开文件夹对应的路径，直接打开上次上传的路径下的文件夹。
> 4.已上传的素材，就不要让它在支持点击并能进行上传了。

**对应代码变更**

- 修改文件：`electron/main.cjs`、`src/App.tsx`、`src/empty-states.css`、`README.md`、`docs/PRD.md`、`docs/代码变更Prompt记录.md`
- 变更说明：将完整文件名提示改为固定定位的应用顶层浮层；移除按钮默认隐藏并在素材悬浮时显示，点击后增加二次确认弹窗；持久保存最近成功导入目录并作为下次文件选择器默认路径；取消素材卡片自身的重新导入点击行为。
- 验证结果：真实客户端中完整文件名浮层跨越左侧面板显示且无省略；确认弹窗的取消与确认路径均正常；第二次文件选择器直接打开上次的 `tmp` 目录；素材卡片在可访问性树中不再是可点击按钮，确认移除后源文件仍存在。

---

### 0009 · 2026-08-24 17:51

**Prompt 原文**

> 好，你继续下一个任务吧

**对应代码变更**

- 修改文件：`src/App.tsx`、`src/empty-states.css`、`README.md`、`docs/PRD.md`、`docs/代码变更Prompt记录.md`
- 变更说明：进入识别链路的下一项前置任务，实现真实视频预览上的篮筐区域手动拖框、有效范围校验、确认锁定、重新框选、取消恢复和清除；使用视频内容区域内的相对坐标，并通过 `ResizeObserver` 适配预览尺寸变化；未确认篮筐时，任务中心会引导用户先设置区域。
- 验证结果：使用真实 1280×720 篮球视频完成拖框与确认，确认后状态显示“已保存”；重新绘制后取消可恢复原区域；收起右侧面板改变预览宽度后，已确认区域仍保持在对应画面位置。

---

### 0010 · 2026-08-24 18:25

**Prompt 原文**

> 好，那你进行下一步吧

**对应代码变更**

- 修改文件：`package.json`、`package-lock.json`、`electron/main.cjs`、`electron/preload.cjs`、`electron/vision/yolox.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`assets/models/yolox_nano.onnx`、`assets/models/README.md`、`datasets/basketcut/README.md`、`datasets/basketcut/annotations/instances_template.json`、`datasets/basketcut/images/train/.gitkeep`、`datasets/basketcut/images/val/.gitkeep`、`THIRD_PARTY_LICENSES.md`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：接入 Apache-2.0 的 YOLOX-Nano 官方 COCO ONNX 权重与 ONNX Runtime 1.21.1，实现 FFmpeg 本地抽帧、416×416 预处理、YOLOX 输出解码、分类阈值、NMS、标准化检测框、真实后台进度和预览可视化；建立篮筐、篮板、篮球和球员四类 COCO 标注数据格式及第三方许可证记录。
- 验证结果：命令行和 Electron 客户端均完成真实本地推理；约 10 秒 1280×720 视频抽取 12 帧，真实检测到 31 个球员候选、0 个篮球候选，界面显示蓝色球员框、置信度与零篮球结果；运行中进度显示到第 9/12 帧；运行时降级固定为安全审计无漏洞的 1.21.1 后再次推理成功。

---

### 0011 · 2026-08-24

**Prompt 原文**

> ok，进行下一步吧

**对应代码变更**

- 修改文件：`electron/vision/yolox.cjs`、`electron/main.cjs`、`electron/preload.cjs`、`src/types.ts`、`src/App.tsx`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：修正检测统计语义，将当前抽样帧的人数与整段视频抽样帧的累计检测框次数分开显示；篮球检测增加 4×2 高分辨率分块和篮筐 ROI 局部放大，分块只检测篮球并在映射回原画面后执行 NMS，避免重复累计人物框；后台进度增加用户可读的分块步骤；低于 10% 置信度的篮球结果明确标注为“低置信篮球候选”。
- 验证结果：同一真实 1280×720、约 10 秒视频抽取 12 帧，客户端当前抽样画面正确显示 3 名球员，整段累计为 30 次球员框；增强检测得到 3 次低置信篮球候选框，其中 6.25 秒候选经原始帧目视核对位于真实篮球位置；运行中任务中心显示“第 2/12 个抽样画面，分块 4/9”等真实步骤。`npm run typecheck`、`npm run build`、Electron 主进程与检测脚本语法检查均通过。

---

### 0012 · 2026-08-24

**Prompt 原文**

> 好，进行下一步

**对应代码变更**

- 修改文件：`electron/vision/yolox.cjs`、`electron/main.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：新增抽样帧篮球候选关联，根据相邻抽样帧时间间隔和检测框中心距离分配轨迹编号；连续命中两帧及以上标记为稳定轨迹，孤立结果保留为单帧候选；界面分别展示候选轨迹数与稳定轨迹数，并通过绿色实线和橙色虚线区分；任务中心增加用户可读的跨帧关联步骤。
- 验证结果：合成轨迹测试得到 2 条轨迹，其中 1 条稳定且包含 2 次命中；真实客户端对约 10 秒、1280×720 视频抽取 12 帧，得到 2 次篮球候选和 30 次球员框，篮球候选组成 1 条稳定轨迹；实际页面显示“1 条候选 · 1 条稳定”“稳定轨迹 #1”，后台显示“关联跨帧篮球候选”。稳定仅表示抽样帧位置连续，不代表已确认篮球或进球。

---

### 0013 · 2026-08-24

**Prompt 原文**

> 好，继续下一步。

**对应代码变更**

- 修改文件：`electron/vision/yolox.cjs`、`electron/main.cjs`、`src/types.ts`、`src/App.tsx`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：新增两阶段候选时间窗密集分析：稳定初筛轨迹自动扩展前后约 0.75 秒并以约 4fps 抽帧，每个窗口上限 24 帧；分别对候选附近和篮筐附近局部区域进行高分辨率篮球检测；密集轨迹连续命中至少 3 帧且归一化覆盖距离达到 0.035 才标记为明显移动。界面和任务中心增加密集帧数、明显移动轨迹数及可理解的后台步骤，同时兼容热更新期间缺少密集字段的旧检测结果。
- 验证结果：合成运动测试能够区分 1 条移动轨迹和 1 条静止轨迹；真实约 10 秒、1280×720 视频完成 12 帧初筛和 10 帧密集分析，初筛得到 2 次篮球候选、30 次球员框和 1 条稳定轨迹，密集阶段得到 5 次连续候选但覆盖距离约 0.0005，因此客户端正确显示“10 帧 · 0 条明显移动”且不生成进球片段。任务中心六个步骤全部完成；类型检查、构建、主进程和检测脚本检查通过。

---

### 0014 · 2026-08-24

**Prompt 原文**

> 好，继续下一步。另外，顺便更改一下这里，这里的字太大了不是很好看，我希望能改到跟下面的字一样大小，不要太突出显示这里。  另外，上面的【导出成片】按钮也是太大了，做成跟前面按钮一样大小

**对应代码变更**

- 修改文件：`electron/vision/yolox.cjs`、`electron/main.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：新增保守的穿筐事件状态机，仅对明显移动的密集篮球轨迹判断“篮筐上方 → 篮筐区域 → 篮筐下方”的时间与空间顺序；满足条件时生成事件前 4 秒到事件后 2.5 秒的待确认片段，并接入现有片段列表和时间轴，重新分析时保留手动片段。任务结果说明字号统一为 9px，顶部“导出成片”统一为与相邻控件相同的 35px 高、11px 字号。
- 验证结果：合成向下穿筐轨迹生成 1 个事件，反向轨迹生成 0 个事件；真实约 10 秒视频在客户端得到 1 条初筛稳定轨迹、10 帧密集分析、0 条明显移动、0 个待确认穿筐事件和 0 个自动片段，未产生误报。实际截图确认任务说明不再突出，导出按钮与前方控件尺寸一致；类型检查、构建、主进程与检测脚本检查通过。

---

### 0015 · 2026-08-24

**Prompt 原文**

> 有误报，当前真实视频是有穿框行为的。我截图中给你的就是球员和篮球，这个都没有识别出来，你看看能调整一下不。

**对应代码变更**

- 修改文件：`electron/vision/yolox.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：纠正此前将真实视频当作无进球负样本的错误结论；复用高分辨率分块推理，以较低阈值补充运动模糊球员并按 IoU 和较小框覆盖率去重；在篮筐密集帧之间增加块级运动差分，补充通用模型漏掉的十像素级篮球；放宽穿筐判断对手动框边界的依赖并合并 0.8 秒内重复事件；预览优先跳转穿筐密集帧，真实轨迹显示红色“穿筐候选”，静止误检显示灰色“固定候选·已排除”。
- 验证结果：真实约 10 秒视频在客户端约 7.3 秒画面识别出 3 名球员和 1 条红色穿筐候选，识别面板显示 1 个待确认穿筐事件，生成约 3.3–9.8 秒、6.5 秒长的自动进球片段并进入时间轴；右侧静止 3% 候选不再作为进球依据。命令行复跑在 7.112 秒同样得到 3 名球员，并将相邻重复穿筐分量合并为 1 个事件。

---

### 0016 · 2026-08-24

**Prompt 原文**

> 继续下一步。顺便帮我再把这边的字调整一下，希望上面的字跟下面的字一样大

**对应代码变更**

- 修改文件：`package.json`、`electron/vision/yolox.cjs`、`src/empty-states.css`、`tests/vision-regression.test.cjs`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：建立视觉规则自动回归基线，为向下穿筐、反向运动、重复事件合并、静止候选排除和球员重复框合并增加 5 项测试；将任务结果标题改为与步骤标题相同的 10px、600 字重。
- 验证结果：`npm test` 共执行 5 项测试并全部通过；类型检查、生产构建、Electron 主进程和视觉脚本语法检查及差异格式检查通过；实际 Electron 客户端确认标题字号一致，且上一阶段真实视频的 1 个待确认事件和自动片段仍正常显示。

---

### 0017 · 2026-08-24

**Prompt 原文**

> 在这个文件夹里面分别有 3 个视频，可以用于回归测试用，分别为 1.mp4，2.mp4，3.mp4；而他们对应的进球时间点分别在【1 进球时间点.md】、【2 进球时间点.md】、【3 进球时间点.md】 中记录。

**对应代码变更**

- 修改文件：`.gitignore`、`package.json`、`electron/vision/yolox.cjs`、`scripts/run-real-video-regression.cjs`、`tests/fixtures/real-video-regression.json`、`tests/vision-regression.test.cjs`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/真实视频回归基线.md`、`docs/代码变更Prompt记录.md`
- 变更说明：接入 3 个本地真实回归视频及 66 个进球时间标注，新增整段篮筐区域连续运动扫描、逐视频篮筐校准、时间标注解析、事件匹配、命中/漏报/误报统计和 Markdown/JSON 报告；状态机增加严格穿越篮圈平面、时间和水平距离约束，并新增两项反例测试；MP4 原文件明确忽略 Git。
- 验证结果：最终真实基线命中 51 个、漏报 15 个、误报 57 个，召回率 77.3%、精确率 47.2%；相比首轮误报由 124 个降至 57 个。规则层 7 项自动测试全部通过，详细结果记录于 `docs/真实视频回归基线.md`。

---

### 0018 · 2026-08-24

**Prompt 原文**

> 可以。 继续下一步吧

**对应代码变更**

- 修改文件：`electron/main.cjs`、`electron/preload.cjs`、`electron/vision/yolox.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：新增篮球关键帧手动标记、点击自动小框、拖框、局部放大镜、确认并跟踪、重新标记和清除；后端以手动种子分析前后约 2.5 秒的局部画面，结合模型候选、运动差分和跨帧关联跟踪同一颗篮球，并将满足穿筐状态机的结果建立为独立候选片段；任务中心增加五个用户可读步骤和真实进度。
- 验证结果：类型检查、生产构建、7 项规则回归、Electron 主进程、预加载脚本和视觉脚本语法检查全部通过；2 号真实视频约 29.5 秒的手动篮球标记完成 41 帧分析，选择出 12 帧穿筐轨迹，并在约 31.25 秒生成一个 6.5 秒待确认片段；实际 Electron 客户端导入该视频后，篮球标记入口、识别面板和篮筐框选模式布局正常。

---

### 0019 · 2026-08-25

**Prompt 原文**

> 上传到 git hub 中，更新小版本，备注好本次新增了什么

**对应代码变更**

- 修改文件：`package.json`、`package-lock.json`、`README.md`、`docs/v0.2.0版本说明.md`、`docs/代码变更Prompt记录.md`
- 变更说明：将项目小版本更新为 `v0.2.0`，补充本次本地视觉识别、真实视频回归、篮球手动标记、剪辑工作流和当前精确率基线的完整版本说明，并准备提交、标签及 GitHub Release。
- 验证结果：7 项视觉规则测试、TypeScript 类型检查、生产构建、Electron 主进程、预加载脚本、视觉脚本和真实回归脚本语法检查全部通过；MP4 回归原片保持忽略，不进入 Git。

---

### 0020 · 2026-08-25

**Prompt 原文**

> 好，那开始下一阶段吧

**对应代码变更**

- 修改文件：`electron/main.cjs`、`electron/preload.cjs`、`electron/reviews.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`tests/candidate-reviews.test.cjs`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：开始误报复核与分类阶段；为自动候选和手动篮球候选增加确认进球、标记误报、八类误报原因、本地持久化、重复导入恢复、状态计数和误报自动排除导出能力。
- 验证结果：10 项自动测试全部通过，其中新增 3 项覆盖复核写入、重复复核覆盖和非法数据拒绝；类型检查、生产构建、Electron 主进程、预加载脚本和复核存储脚本语法检查通过。实际客户端已导入 2 号视频并完成篮筐框选、自动检测与篮球手动跟踪，界面无运行或布局错误；该次跟踪未形成穿筐候选，因此未伪造候选执行点击测试。

---

### 0021 · 2026-08-25

**Prompt 原文**

> 进行下一步

**对应代码变更**

- 修改文件：`package.json`、`scripts/generate-false-positive-review.cjs`、`electron/main.cjs`、`electron/preload.cjs`、`electron/reviews.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`tests/candidate-reviews.test.cjs`、`tests/false-positive-review.test.cjs`、`README.md`、`docs/PRD.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：将真实回归报告中的 57 个误报转换为批量复核队列，为每条生成三秒本地证据视频；客户端增加顶部入口、证据循环播放、上一条/下一条、实际进球纠正、八类误报分类、进度统计和按报告持久化。
- 验证结果：57 段证据已全部生成且无缺失，总计约 14.8 MB；抽查片段为约 3 秒、640×360、30fps 的可解码 H.264 视频。12 项自动测试、类型检查、生产构建和差异格式检查通过；客户端已使用新主进程重启，但最终可视化点击验证时 Mac 处于锁定状态，未绕过系统锁屏。

---

### 0022 · 2026-08-25

**Prompt 原文**

> 好，进行下一步

**对应代码变更**

- 修改文件：`electron/vision/yolox.cjs`、`scripts/run-real-video-regression.cjs`、`tests/fixtures/real-video-regression.json`、`tests/fixtures/regression-review-labels.json`、`tests/vision-regression.test.cjs`、`tests/false-positive-review.test.cjs`、`README.md`、`docs/PRD.md`、`docs/真实视频回归基线.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：分析并固化用户完成的 57 条误报复核；核对 7 条实际进球，识别出 6 条重复候选和 1 条匹配边界；将重复事件合并与回归容差调整为 2 秒，并增加最低可信度、轨迹连续性以及稀疏轨迹的穿框几何过滤。
- 验证结果：16 项自动测试、类型检查和三段完整视频回归通过；66 个进球命中 52 个、漏报 14 个、误报 37 个，召回率 78.8%、精确率 58.4%。相比上一基线，命中增加 1 个、误报减少 20 个，召回率与精确率同时提升。

---

### 0023 · 2026-08-25

**Prompt 原文**

> 视频分别为 4、5、6，然后进球时间点也是对应的 md 文档，你可以用这个验证一下

**对应代码变更**

- 修改文件：`package.json`、`scripts/run-real-video-regression.cjs`、`tests/fixtures/real-video-regression.json`、`tests/false-positive-review.test.cjs`、`README.md`、`docs/真实视频回归基线.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：将 4、5、6 号视频及对应进球时间标注接入独立验证集；为调参集和验证集增加明确分组，新增不会覆盖原基线报告的 `npm run test:validation` 命令，并记录每段视频的独立检测时间。
- 验证结果：三段视频共 3 个标注进球全部命中，检测时间偏差分别为 0、0.125、0.375 秒，0 漏报、0 误报；独立验证召回率和精确率均为 100%。该结果定位为同机位短片冒烟验证，不外推为普遍准确率。

---

### 0024 · 2026-08-25

**Prompt 原文**

> 好，你继续进行下一步吧

**对应代码变更**

- 修改文件：`package.json`、`scripts/train-goal-event-verifier.cjs`、`scripts/run-real-video-regression.cjs`、`electron/vision/event-verifier.cjs`、`electron/vision/models/goal-event-logistic.json`、`electron/vision/yolox.cjs`、`electron/main.cjs`、`src/types.ts`、`tests/event-verifier.test.cjs`、`README.md`、`docs/PRD.md`、`docs/真实视频回归基线.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：建立第一版本地进球事件小模型；用 52 个已命中候选和 37 个当前误报的 11 项连续轨迹特征训练标准化逻辑回归，新增纯 JavaScript 训练脚本、本地模型文件、候选影子评分、回归报告统计和任务中心可理解复核步骤。
- 验证结果：20 项自动测试、类型检查、生产构建、调参集与独立验证集回归通过。调参集影子模式保留 49/52 个已命中候选并保留 26/37 个误报；独立验证集保留 3/3 个进球。由于主动过滤会让召回率从 78.8% 降至 74.2%，模型保持影子模式，不自动删除候选。

---

### 0025 · 2026-08-25

**Prompt 原文**

> 那你继续执行下一步把

**对应代码变更**

- 修改文件：`electron/projects.cjs`、`electron/main.cjs`、`electron/preload.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`tests/projects.test.cjs`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`
- 变更说明：完成 Phase 16.1 项目保存与恢复；新增 schema v1 项目状态、原子 JSON 存储、最近 10 个项目、启动恢复、编辑与播放位置分级防抖自动保存、旧候选复核兼容合并、源视频缺失提示、匹配视频直接重新定位和不匹配视频差异确认；项目仅引用原视频，不复制或删除原文件。
- 验证结果：31 项自动测试全部通过，覆盖空项目、字段往返、原子写入、最近项目、损坏 JSON、源视频存在/缺失、匹配与不匹配重新定位、片段边界修正、复核合并及非法输入拒绝；类型检查、生产构建、Electron 主进程与预加载脚本语法检查、差异格式检查通过，实际客户端启动后页面 DOM 完整渲染且主进程无运行时错误。

---

### 0026 · 2026-08-25

**Prompt 原文**

> 好，进行下一步。另外，我觉得这一版不需要有音轨的编辑，也就是原声那一栏的编辑栏感觉可以先去掉

**对应代码变更**

- 修改文件：`electron/tasks.cjs`、`electron/main.cjs`、`electron/preload.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`tests/tasks.test.cjs`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/后续优化功能.md`、`docs/代码变更Prompt记录.md`
- 变更说明：完成 Phase 16.2 真实任务控制与后台恢复；统一预览、检测、篮球跟踪和导出的持久化任务状态，加入真实暂停、继续、取消、失败重试、重启安全恢复、完成结果写回项目、防休眠和系统通知；简化时间轴移除独立“原声”编辑轨道，导出仍默认保留原视频声音。
- 验证结果：39 项自动测试全部通过，其中真实子进程测试确认暂停期间停止推进、继续后恢复；类型检查、生产构建、主进程/预加载/任务存储语法检查及差异格式检查通过。实际 Electron 客户端启动正常，辅助功能树确认时间轴仅保留“视频”轨道且未再出现“原声”轨道。

---

### 0027 · 2026-08-25

**Prompt 原文**

> 进行下一步

**对应代码变更**

- 修改文件：`electron/projects.cjs`、`electron/main.cjs`、`electron/preload.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`tests/projects.test.cjs`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`
- 变更说明：完成 Phase 16.3 候选列表与片段编辑补齐；为候选生成真实视频缩略图，新增状态筛选、全选、反选、删除撤销和持久化回收区；自动候选默认调整为进球前 8 秒、后 3 秒并支持恢复 AI 推荐范围，所有片段按比赛时间排序。
- 验证结果：40 项自动测试、类型检查和生产构建通过；新增候选默认范围及视频首尾边界测试，主进程和预加载脚本语法检查、差异格式检查通过。识别算法未改变，回归基线保持召回率 78.8%、精确率 58.4%。

---

### 0028 · 2026-08-25

**Prompt 原文**

> 下一步

**对应代码变更**

- 修改文件：`electron/exporter.cjs`、`electron/main.cjs`、`electron/preload.cjs`、`electron/projects.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`tests/exporter.test.cjs`、`tests/projects.test.cjs`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`
- 变更说明：完成 Phase 16.4 导出闭环；新增合并/分别导出、保留原声/整段静音、真实低清预览、片段数量/时长/大小预检、稳定文件命名、自动重命名与安全覆盖、同目录临时文件发布，以及导出设置项目持久化。继续复用持久化任务的暂停、取消和失败重试能力。
- 验证结果：45 项自动测试、类型检查、生产构建、主进程/预加载/导出模块语法检查和差异格式检查通过；使用 4 号 HEVC + AAC 视频真实生成 360p 预览和 540p H.264 + AAC 独立片段，临时产物已清理。识别算法未改变，基线保持召回率 78.8%、精确率 58.4%。

---

### 0029 · 2026-08-25

**Prompt 原文**

> 下一步

**对应代码变更**

- 修改文件：`electron/vision/hoop-locator.cjs`、`electron/main.cjs`、`electron/preload.cjs`、`electron/tasks.cjs`、`electron/projects.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`tests/hoop-locator.test.cjs`、`tests/projects.test.cjs`、`tests/tasks.test.cjs`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`
- 变更说明：完成 Phase 16.5 篮筐自动定位；新增完全本地的多代表帧候选器，以篮圈颜色、水平形态和篮板附近结构生成最多两个跨帧稳定候选，接入持久化任务和项目保存；客户端支持候选选择、调整、确认，并在定位失败时回退手动框选。
- 验证结果：49 项自动测试、类型检查、生产构建、Electron 主进程与预加载脚本语法检查及差异格式检查通过；1～6 号真实视频均完成候选分析，4～6 号同机位候选位置稳定，1 号代表帧人工抽查至少一个候选覆盖可见篮筐。当前缺少逐帧篮筐框真值，因此不宣称定位准确率，结果仍要求用户确认；进球识别基线未改变。

---

### 0030 · 2026-08-25

**Prompt 原文**

> 继续下一步

**对应代码变更**

- 修改文件：`scripts/build-temporal-dataset.cjs`、`tests/temporal-dataset.test.cjs`、`package.json`、`datasets/basketcut/README.md`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`
- 变更说明：完成 Phase 17.1 无视频泄漏的时序样本集；新增本地篮筐局部序列生成器，把 66 个核心进球、3 个独立进球和 50 条人工确认误报整理为 119 条 3 秒、24 帧、224×224 样本；按来源视频固定划分训练、验证和测试集合，并验证重复 ID、跨集合视频、非法时间与裁剪区域。视频边界不足时复制真实边界帧补齐。
- 验证结果：真实生成 119 个序列、2,856 张画面，每个目录严格 24 帧；训练集 63 条（1、2 号），验证集 53 条（3 号），测试集 3 条独立正样本（4～6 号）。新增 4 项数据集测试后共 53 项自动测试全部通过，类型检查、生产构建、脚本语法和差异格式检查通过。测试集暂无负样本，当前只能独立检查召回，不能据此宣称精确率；识别基线未改变。

---

### 0031 · 2026-08-25

**Prompt 原文**

> 继续下一步

**对应代码变更**

- 修改文件：`scripts/train-temporal-verifier.py`、`training/requirements.txt`、`electron/vision/models/goal-temporal-motion.onnx`、`electron/vision/models/goal-temporal-motion.json`、`electron/vision/temporal-verifier.cjs`、`electron/vision/yolox.cjs`、`electron/main.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`tests/temporal-verifier.test.cjs`、`package.json`、`.gitignore`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`THIRD_PARTY_LICENSES.md`、`docs/代码变更Prompt记录.md`
- 变更说明：完成 Phase 17.2 第一版视觉时序基线模型；从 24 帧篮筐局部序列提取 163 项空间运动特征，以 1、2 号视频训练强正则逻辑回归并导出 2.3KB ONNX。自动检测和手动篮球跟踪在候选产生后执行本地视觉时序评分，任务中心和候选卡显示易懂影子分；评分不参与过滤，失败也不会丢弃候选。
- 验证结果：模型训练视频互相留出召回率 100%、精确率 55.6%；3 号独立验证召回率 100%、精确率 60.8%；4～6 号 3 个独立正样本全部保留，但测试集没有负样本，不能据此宣称精确率。Node ONNX Runtime 与训练脚本数值对齐，真实视频评分和完整检测链冒烟通过；新增 3 项模型测试后共 56 项自动测试、类型检查、生产构建、语法和差异检查通过。精确率未达到 75% 门槛，模型固定为影子模式。

---

### 0032 · 2026-08-25

**Prompt 原文**

> 下一步

**对应代码变更**

- 修改文件：`.gitignore`、`package.json`、`electron/main.cjs`、`src/App.tsx`、`src/types.ts`、`scripts/run-real-video-regression.cjs`、`scripts/prepare-independent-temporal-review.cjs`、`scripts/evaluate-independent-temporal-review.cjs`、`tests/fixtures/independent-temporal-review.json`、`tests/independent-review.test.cjs`、`README.md`、`datasets/basketcut/README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`
- 变更说明：推进 Phase 17.3，使用一段约 62 分钟的新来源视频建立独立候选复核流程；完成全片规则扫描、视觉时序影子评分、三秒证据生成、客户端“独立复核”入口、本地标签快照和候选级评估脚本。生成 58 条待人工复核候选，复核完成前不进入训练集。
- 验证结果：58/58 个证据片段均存在且可解码，抽查首、中、末画面正确；真实 Electron 客户端显示“独立复核 0/58”，第 1 条证据播放与人工分类界面正常。新增 3 项测试后共 59 项自动测试、类型检查、生产构建和差异格式检查通过。当前尚未获得 58 条人工结论，也没有该长视频的完整进球真值，不能宣称精确率改善或计算整段视频召回率；唯一下一步是在客户端完成独立复核。

---

### 0033 · 2026-08-26

**Prompt 原文**

> 可以

**对应代码变更**

- 修改文件：`tests/fixtures/independent-temporal-review.json`、`scripts/run-real-video-regression.cjs`、`scripts/prepare-independent-temporal-review.cjs`、`scripts/evaluate-independent-temporal-review.cjs`、`electron/main.cjs`、`src/types.ts`、`src/App.tsx`、`tests/independent-review.test.cjs`、`package.json`、`README.md`、`datasets/basketcut/README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`
- 变更说明：按用户确认的纠偏方案，将独立评估目标从错误的画面左侧小篮筐切换为截图标出的中央比赛篮筐；旧 58 条清单标记为无效。新增前 10 分钟的小范围预览模式和可解释证据视频：红框目标篮筐、青色候选轨迹点、黄色当前篮球运动候选、绿色算法穿框时刻；客户端与评估脚本拒绝使用作废清单。
- 当前状态：已从前 10 分钟的 30 个候选中均匀抽取并生成 5 段带标记预览，等待用户确认目标篮筐和篮球候选轨迹；尚未重扫 62 分钟全片，也未产生新的精确率或召回率结论。项目 61 项自动测试、类型检查、生产构建、脚本语法和差异格式检查全部通过。

---

### 0034 · 2026-08-26

**Prompt 原文**

> 1.正确 2.球没有进，弹出去了。其中有球识别错误的和正确的点，标记在截图中了。3.进球正确。其中有标记球错误的点，在截图中了 。4.进球正确，其中有错误的标记球的点，在截图中。5.球没有进。其中有识别错误球的点，在截图中了。

**对应代码变更**

- 修改文件：`electron/vision/yolox.cjs`、`scripts/prepare-independent-temporal-review.cjs`、`tests/fixtures/independent-preview-feedback.json`、`tests/vision-regression.test.cjs`、`tests/independent-review.test.cjs`、`src/types.ts`、`src/App.tsx`、`README.md`、`datasets/basketcut/README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`
- 变更说明：记录中央篮筐正确及 2 次进球、2 次未进的人工纠偏；收紧篮球跨帧轨迹关联，避免跳接背景、球员和篮网；增加篮球连续下落入框后被篮网遮挡消失的候选规则，并让纠偏预览优先展示用户确认的真实进球。
- 当前状态：前 10 分钟候选从旧预览 30 条降至 21 条，4 个已标注事件通过 4/4 定向检查；67 项自动测试、类型检查和生产构建通过。该 4 条已参与规则纠偏，不属于独立准确率；尚未重扫 62 分钟全片，等待用户确认新预览轨迹。

---

### 0035 · 2026-08-26

**Prompt 原文**

> 我在完成这个时候，你看一下这个：
>
> PLEASE IMPLEMENT THIS PLAN:
>
> # Phase 17.4：本地人工反馈学习闭环
>
> ## 一、目标
>
> 在 BasketCut 中建立完整的本地反馈学习机制：
>
> 用户每次确认进球、标记误报或修正篮球位置后，反馈保存在本机。达到训练条件后，由用户主动点击“优化本机识别”，训练一个轻量的个性化进球复核模型。
>
> 新模型必须先以影子模式和旧模型比较，达到门槛后由用户主动启用，并支持随时恢复系统默认模型。
>
> 本期不得在普通客户端中重新训练 YOLOX-Nano。YOLOX 四类专用权重微调属于 Phase 17.5 的开发实验。
>
> ## 二、执行前要求
>
> 1. 阅读：
>
>    - AGENTS.md
>    - docs/整体开发计划与当前进度.md
>    - docs/PRD.md
>    - docs/后续优化功能.md
>    - docs/真实视频回归基线.md
>
> 2. 如果存在，读取并验证 Workbuddy 成果：
>
>    - /private/tmp/basketcut-workbuddy-acceptance-v2/
>    - /private/tmp/basketcut-model-research/
>    - /private/tmp/basketcut-dataset-audit/
>
> 3. Workbuddy 报告只作为输入，不直接复制其结论。必须验证其 SHA256SUMS 和结构化状态。
>
> 4. 先更新总体计划：
>
>    - 在 Phase 17.3 后增加 Phase 17.4“本地人工反馈学习闭环”；
>    - 增加 Phase 17.5“YOLOX-Nano 四类专用权重实验”；
>    - 当前唯一下一步调整为 Phase 17.4.1；
>    - 不得把 Phase 17.4 或 17.5 提前标为完成。
>
> 5. 本期不得改变现有识别准确率基线，不得直接启用自动过滤。
>
> ## 三、产品原则
>
> 1. 完全本地处理，不上传视频、截图、轨迹、反馈或模型。
> 2. 不自动训练。
> 3. 用户主动开启“保存我的复核用于本机优化”后，未来反馈才具备训练资格。
> 4. 开关默认关闭。
> 5. 开启时提示用户：
>    - 数据仅保存在当前电脑；
>    - 不上传；
>    - 可随时删除；
>    - 关闭后不再收集新的训练反馈。
> 6. 已有历史复核不自动进入训练数据。
> 7. 用户开启功能时，可以单独选择“将已有复核纳入本机优化”，默认不选择。
> 8. 新模型不自动启用。
> 9. 新模型先运行影子评估。
> 10. 用户可以恢复系统默认模型。
> 11. YOLOX-Nano 不在客户端自动训练。
> 12. 普通复核不强制用户标记篮球位置。
> 13. 当用户选择“轨迹错误”或系统轨迹置信度较低时，提供可选的篮球位置修正入口。
>
> ## 四、技术路线
>
> 本期训练一个“个性化进球复核模型”，不替换基础检测器。
>
> 输入优先复用当前已经存在的特征：
>
> - 穿筐轨迹特征；
> - 事件逻辑回归分数；
> - 视觉时序影子分；
> - 轨迹长度；
> - 轨迹连续性；
> - 篮筐上方、区域内、下方的运动证据；
> - 最大断帧；
> - 运动方向；
> - 遮挡状态；
> - 候选来源；
> - 用户误报分类。
>
> 输出：
>
> - 个性化进球概率；
> - `likely_goal / needs_review / likely_false_positive`；
> - 当前模型版本；
> - 仅作影子评分，不直接删除候选。
>
> 第一版使用纯 Node.js 可训练的、带标准化和L2正则的逻辑回归。
>
> 要求：
>
> - 不依赖Python；
> - 不在客户端内训练YOLOX；
> - 不修改随安装包发布的系统模型；
> - 个性化模型保存在 Electron userData；
> - 训练过程确定性可复现；
> - 训练失败不会影响原有识别。
>
> ## 五、反馈数据结构
>
> 新增带版本的 `LearningFeedbackRecord`：
> ```ts
> type LearningFeedbackRecord = {
>   schemaVersion: 1;
>   id: string;
>   projectId: string;
>   candidateId: string;
>   sourceVideoFingerprint: string;
>   sourceGroup: string;
>   eventTime: number;
>   candidateSource: string;
>
>   outcome: "goal" | "false_positive";
>   falsePositiveReason?: string;
>
>   hoopRegion?: NormalizedRegion;
>   algorithmTrack?: TrackPoint[];
>
>   ballCorrections?: Array<{
>     time: number;
>     kind: "correct_ball" | "wrong_candidate";
>     region: NormalizedRegion;
>   }>;
>
>   featureSnapshot: {
>     featureVersion: number;
>     eventFeatures: number[];
>     eventScore?: number;
>     temporalScore?: number;
>     ruleEvidence?: Record<string, number | boolean>;
>   };
>
>   consent: {
>     eligibleForLocalTraining: boolean;
>     consentedAt?: string;
>   };
>
>   status:
>     | "pending"
>     | "eligible"
>     | "excluded"
>     | "training"
>     | "used";
>
>   exclusionReason?: string;
>   modelVersionAtReview?: string;
>   createdAt: string;
>   updatedAt: string;
> };
> ```

**对应代码变更**

- 修改文件：`electron/learning.cjs`、`electron/main.cjs`、`electron/preload.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`tests/learning.test.cjs`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/真实视频回归基线.md`、`docs/代码变更Prompt记录.md`
- 变更说明：完成 Phase 17.4 本地人工反馈学习闭环的代码实现；新增默认关闭的授权、显式历史复核纳入、版本化本机反馈、普通候选与独立复核的可选篮球位置修正、纯 Node.js 确定性逻辑回归训练、无来源泄漏影子验证、达标后主动启用、恢复系统默认及本机学习数据删除。个性化分数只辅助复核，不自动删除候选。
- 当前状态：新增 7 项测试后共 74 项自动测试、类型检查、生产构建与 Electron 脚本语法检查通过。未改变 YOLOX-Nano、系统事件/时序模型、阈值或自动过滤，真实识别基线不变；尚待真实 Electron 客户端交互验收和满足数据门槛后的第一次真实影子训练，因此 Phase 17.4 保持部分完成。

---

### 0036 · 2026-08-26

**用户 Prompt（原文）**

> 那继续吧

**对应代码变更**

- 修改文件：`electron/historical-feedback.cjs`、`electron/learning.cjs`、`electron/main.cjs`、`src/types.ts`、`src/App.tsx`、`tests/historical-feedback.test.cjs`、`tests/learning.test.cjs`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`
- 变更说明：完成 Phase 17.4 多来源反馈资格修正；按有效中央篮筐队列与真实事件特征重建 138 条可纳入反馈，明确排除 10 条缺少特征记录和 13 条错误篮筐记录；批量导入改为一次原子写入；训练固定优先将 62 分钟 `independent-review` 来源作为独立影子验证组，并在界面显示审计排除与来源划分。
- 当前状态：真实数据只读重算与 Workbuddy v2 一致；91 条候选级评估为召回率 97.6%、精确率 44.4%，不代表整段视频召回率且未达精确率门槛。项目 78 项自动测试、类型检查、生产构建、脚本语法与差异格式检查通过；尚待真实客户端中由用户主动授权、纳入 138 条反馈并执行第一次影子训练。

---

### 0037 · 2026-08-27

**用户 Prompt（原文）**

> 可是，这个独立复核是我手动检测的结果啊，我希望这个能参与到原来你本要计划的优化训练当中。另外，我觉得本机优化这个功能实在是太重了，你还是取消掉然后按照原来的增加这个计划前的原计划执行吧

**对应代码变更**

- 修改文件：`electron/main.cjs`、`electron/preload.cjs`、`electron/reviews.cjs`、`src/types.ts`、`src/App.tsx`、`src/empty-states.css`、`scripts/build-temporal-dataset.cjs`、`scripts/run-temporal-training.cjs`、`scripts/train-temporal-verifier.py`、`package.json`、`.gitignore`、`tests/candidate-reviews.test.cjs`、`tests/temporal-dataset.test.cjs`、`electron/vision/models/goal-temporal-motion.onnx`、`electron/vision/models/goal-temporal-motion.json`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/真实视频回归基线.md`；删除 `electron/learning.cjs`、`electron/historical-feedback.cjs`、`tests/learning.test.cjs`、`tests/historical-feedback.test.cjs`。
- 变更说明：取消客户端本机优化、授权收集、个性化训练和模型启用路线；保留普通复核与篮球位置修正。将 62 分钟视频的 91 条人工复核按独立来源组加入统一离线时序数据集，数据集由 119 条扩充为 210 条，并在隔离 Python 环境中重新训练系统视觉时序模型。
- 当前状态：模型升级为 `1.1.0` 并继续保持影子模式；3 号独立验证召回率 100%、精确率 60.8%，未达到 75% 精确率门槛。项目 69 项自动测试、类型检查、生产构建、ONNX 一致性、脚本语法和差异格式检查通过。

---

### 0038 · 2026-08-27

**用户 Prompt（原文）**

> 你继续完成吧，完成后，在 github 中开启一个分支然后上传

**对应代码变更**

- 修改文件：`.gitignore`、`docs/代码变更Prompt记录.md`。
- 变更说明：完成本轮离线训练路线的最终核验，并将 Workbuddy 本地记忆目录和测试过程视频目录加入 Git 忽略规则，防止本地协作缓存、录屏及测试视频进入版本库；随后在独立 `codex/` 分支提交并推送本轮项目成果。
- 当前状态：代码、模型、文档和隐私排除项已完成最终检查；分支名称、提交号和远端推送结果以本次交付信息为准。

---

### 0039 · 2026-08-27

**用户 Prompt（原文）**

> 好，进行下一步，下一步是否有能让 workbuddy 协同的工作？

**对应代码变更**

- 修改文件：`scripts/run-temporal-training.cjs`、`scripts/train-temporal-verifier.py`、`package.json`、`README.md`、`docs/整体开发计划与当前进度.md`、`docs/真实视频回归基线.md`、`docs/代码变更Prompt记录.md`。
- 变更说明：新增严格的训练来源专用实验入口，允许 Workbuddy 并行执行只读训练集审计；完成 370 项篮筐垂直通道运动特征实验，并按“训练侧选择、一次性独立验收”的规则决定是否准入。
- 当前状态：v2 训练侧精确率由48.3%提高到49.3%，但独立验证召回率96.8%、精确率60.0%，未优于 v1.1.0；实验模型未进入产品，现有模型、阈值和影子策略保持不变。下一步进入 Phase 17.3.3 轨迹/事件证据融合实验。

---

### 0040 · 2026-08-27

**用户 Prompt（原文）**

> workbuddy 完成，返回信息：
>
> 你现在是 BasketCut Phase 17.3.2 只读数据审计的接收方（主 agent）。以下为审计执行方交付的只读数据审计结果，请据此推进后续建模/产品决策；注意本审计不包含任何调参建议。
>
> ## 交付状态
>
> - status: ready\_for\_main\_agent
> - 审计对象：训练侧（split=="train"）数据，featureVersion=motion-grid-v1（163维），modelVersion=v1.1.0（shadow，threshold 0.35）
> - 训练源分组（trainSourceGroups）：["1","2","2026-08-25-143930-full-session"] —— 与 manifest 完全一致
> - 只读约束全满足：projectFilesModified=false, modelsModified=false, thresholdsModified=false, trainingExecuted=false, validationOrTestUsedForTuning=false, videosUploaded=false
> - 泄漏检查（leakageCheck.status）：passed —— 3\~6号（validation/test）未进入训练，leakedVideoIdsInTrain=[]
> - blockingIssues: []
>
> ## 关键训练侧统计（仅训练集 154 条）
>
> - 样本：154（pos 76 / neg 78）；按 videoId：1号 43(22+/21-)、2号 20(13+/7-)、full-session 91(41+/50-)
> - 特征质量：163维，missing=0，constant=0；pos/neg Cohen's d 最大 0.4838（总体方差 ddof=0 约定；无 |d|>0.5 维），|d|>0.2 维 39 个；Top+驱动维 [33,13,82]，Top-驱动维 [128,96,120]
> - 已部署全量模型按来源视频评估（不重训）：
>   - 视频1 TP22/FP21/FN0/TN0（recall 1.000, prec 0.512）
>   - 视频2 TP13/FP7/FN0/TN0（recall 1.000, prec 0.650）
>   - full-session TP41/FP48/FN0/TN2（recall 1.000, prec 0.461）
>   - 汇总 TP76/FP76/FN0/TN2（recall 1.000, prec 0.500）
>   - ⚠️ 与模型元数据 metrics.trainingVideoCrossValidation（TP73/FP78/FN3/TN0, recall 0.9605, prec 0.4834）不可直接对比：后者是训练时"留一训练视频重训(LOO-retrain)"，本审计是"已部署全量模型不重训"。差异方向符合预期（全量见过所有视频→recall 更高），非数据损坏。
> - 最易混淆 FP 示例：v1-false-019（eventTime 464, video1, labelSource=background\_motion, score 0.606）；FN=0（无漏检）
>
> ## 保真度验证（增强本审计可信度，仅管线校验）
>
> - predict() 复现模型 parity 样本分数：0.49861210 vs 存储 0.49861205（误差 5e-8）
> - feature\_vector() 从 v3-goal-001（属冻结 3号 val 样本）帧重抽 163 维特征，与模型 json 固化 parity 特征：最大差 5e-9、相关系数 1.0 → 提取管线忠实
> - 说明：v3-goal-001 仅用于管线校验，未用任何 validation/test 的标签/分数/特征做调参或报告
>
> ## 重要说明
>
> - 本审计为只读机械执行，未改任何源/config/模型/阈值/标签/userData/Git，未训练、未上传。
> - 特征复算使用 git HEAD 的 motion-grid-v1 函数（工作区 train-temporal-verifier.py 已未提交改为 v2/370维，但部署模型 v1.1.0 仍为 v1，故审计基线为 v1）。
> - 评分用 v1.1.0 onnx 权重，仅作来源分组评估，不构成调参依据。
> - 严禁使用 3\~6号（validation/test）的标签/分数/帧做特征/参数/阈值选择。
>
> ## 交付物位置
>
> /private/tmp/basketcut-workbuddy-phase17-3-2-audit-v1/ 下：
>
> - 审计证据：handoff.json, train-summary.json, train-feature-statistics.json, train-cv-errors.json, leakage-check.json, audit-report.md, verification.log, SHA256SUMS, input-snapshot.json（SHA256SUMS 自校验全部 OK）
> - 请以 handoff.json 为权威契约，读取上述文件后继续。
>
> ## 后续（Phase 17.3.3，由你推进）
>
> - 仅使用训练来源的候选轨迹、事件分数和人工误报原因进行可重建性审计；验证和测试来源仍不得参与特征/参数/阈值选择。

**对应代码变更**

- 修改文件：`electron/vision/candidate-features.cjs`、`scripts/prepare-independent-temporal-review.cjs`、`scripts/build-candidate-fusion-dataset.cjs`、`scripts/train-candidate-fusion-verifier.py`、`scripts/run-candidate-fusion-training.cjs`、`tests/candidate-features.test.cjs`、`tests/candidate-fusion-dataset.test.cjs`、`tests/independent-review.test.cjs`、`package.json`、`README.md`、`docs/整体开发计划与当前进度.md`、`docs/真实视频回归基线.md`、`docs/代码变更Prompt记录.md`。
- 变更说明：独立验收Workbuddy训练侧审计包；新增11项候选事件字段、旧轨迹确定性重建、候选融合数据集、来源隔离验证和视觉时序+事件几何融合训练实验。未来独立复核清单直接保留精确事件字段，人工误报原因只用于分层报告；完整重扫支持写入 `/private/tmp` 隔离目录，不覆盖现有人工复核队列。
- 当前状态：融合训练侧召回率95.7%、精确率53.2%，但3号候选级验证只有79.2%召回率、59.4%精确率，低于视觉单独的91.7%/62.9%；实验模型已删除且未接入客户端。当前进入 Phase 17.3.4，需重扫62分钟训练来源补齐精确事件字段，并准备新的完整真值来源作最终独立验收。

---

### 0041 · 2026-08-27

**用户 Prompt（原文）**

> workbuddy 完成任务，返回的 prompt 如下：
>
> 【
>
> 你现在是 BasketCut Phase 17.3.4 精确事件字段隔离重扫的接收方（主 agent）。以下为审计执行方交付的只读/隔离重扫结果，请据此推进后续建模/产品决策；本重扫不包含任何调参建议。
>
> ## 交付状态
>
> - status: ready\_for\_main\_agent
>
> * 任务：使用不变检测器（yolox.cjs detectGoalEvents + v1.1.0 影子评分）重扫 62 分钟训练视频，结果隔离写入 /private/tmp，未覆盖项目内现有 91 条清单/reviews/clips
>
> - candidateCount=91；exactQueueMatch=true；allEventFeaturesComplete=true；existingReviewsMappable=91
>
> * 只读/隔离约束全满足：projectFilesModified=false, existingQueueModified=false, reviewsModified=false, modelsModified=false, thresholdsModified=false, trainingExecuted=false, videosUploaded=false
>
> - blockingIssues: []
>
> ## 隔离重扫结果（scan/manifest.json）
>
> - valid=true；kind=independent\_temporal；split=independent-review
>
> * candidateCount=91；scannedRange=0\~3743.8 秒（与历史一致）
>
> - 目标篮筐：中央红墙下方篮筐（hoopRegion x=0.548 y=0.425 w=0.052 h=0.075）
>
> * sourceVideo=测试用篮球视频/2026-08-25 143930.mov；sourceGroup=2026-08-25-143930-full-session
>
> - 每条候选含 11 项有限数值 eventFeatures：confidence, crossingDuration, downwardDistance, crossingXRatio, crossingYRatio, aboveHeightRatio, belowDepthRatio, horizontalTravel, verticalToHorizontalRatio, crossingFrameCount, maximumFrameGap
>
> * 91 个证据片段（scan/clips/\*.mp4）全部存在，clipPath 无缺失
>
> ## 新旧 91 条严格对比（queue-comparison.json）
>
> - 按 ID 与 eventTime 逐条比对：sameCount=91，added=0，missing=0，timeChanged=0
>
> * exactMatch=true —— 新候选与现有 91 条人工复核队列完全对应，无需迁移标签
>
> - 现有 91 条 reviews.json 按 itemId 全部可映射到新 manifest（mappedCount=91, unmapped=0），未复制未修改
>
> ## eventFeatures 分布观察（event-features-audit.json，仅供后续建模参考，非阻塞项）
>
> - 全部 11 维均为有限数值，allItemsComplete=true，无缺失/非有限字段
>
> * belowDepthRatio：13 条候选值=0（无篮下深度信号），下游融合模型需关注该维度稀疏性
>
> - verticalToHorizontalRatio：跨度极大（min 0.732 \~ max 62.233，均值 5.148），存在离群候选，建议建模前做尺度处理或裁剪
>
> * 其余 9 维值域合理、无常量维
>
> ## 重要说明
>
> - 本重扫为只读/隔离执行：检测器和阈值均未改变；新清单与证据写入 /private/tmp 隔离目录，项目内 artifacts/independent-review/manifest.json、reviews.json、clips 均未被覆盖或修改。
>
> * 扫描前后 10 个受保护文件（脚本/fixture/模型/源视频/现有清单与 reviews）SHA256 完全一致，证明零项目修改、零 Git 写。
>
> - 未训练模型、未启用自动过滤、未上传视频。
>
> * 严禁使用验证/测试来源（3\~6号）做特征/参数/阈值选择。
>
> ## 交付物位置
>
> /private/tmp/basketcut-workbuddy-phase17-3-4-exact-rescan-v1/ 下：
>
> - 审计证据：handoff.json, queue-comparison.json, event-features-audit.json, input-snapshot.json, after-snapshot.json, scan.log, verification.log, SHA256SUMS（自校验全 OK）
>
> * 隔离扫描产物：scan/manifest.json + scan/clips/（91 个 mp4）
>
> - 请以 handoff.json 为权威契约，读取上述文件后继续。
>
> ## 后续（Phase 17.3.3 融合实验，由你推进）
>
> - 仅使用训练来源的候选轨迹、事件分数和人工误报原因进行可重建性审计；验证和测试来源仍不得参
>
> 】
>
> 我希望你继续执行任务，之后，需要告诉我：当前任务完成了哪个阶段，下一个要做的事是什么？当前处于总体任务的什么状态，还有什么未完成。以及下一个任务是否可以分给 workbuddy 来干。

**对应代码变更**

- 修改文件：`scripts/merge-independent-event-features.cjs`、`tests/merge-independent-event-features.test.cjs`、`package.json`、`README.md`、`docs/整体开发计划与当前进度.md`、`docs/真实视频回归基线.md`、`docs/代码变更Prompt记录.md`。
- 变更说明：验收 Workbuddy Phase 17.3.4 隔离重扫包；新增严格队列一致性校验与原子事件字段合并命令，仅在91条候选 ID、时间、数量完全一致且11项字段均有效时补齐扫描时精确值，并保证人工复核文件不变。随后仅用训练来源重建融合数据并执行留一来源检查。
- 当前状态：91/91 条候选已补齐精确事件字段，人工复核 SHA-256 未改变；训练侧视觉+事件召回率95.7%、精确率52.8%，不改变既有融合实验拒绝结论，未生成或接入新产品模型。Phase 17.3.4 完成，唯一下一步为 Phase 17.3.5 新来源完整真值独立验收。

---

### 0042 · 2026-08-27

**用户 Prompt（原文）**

> workbuddy 完成。以下是它返回的 prompt：【# BasketCut Phase 17.3.5 → 主 Agent 交接 Prompt
>
> > 用途：本文件是「现有视频漏报与误报只读审计」(Phase 17.3.5) 的交接说明。你（主 Agent）的任务是**基于本审计证据提升整段召回与精确率**，不要重复做审计，也不要推翻已冻结的基线。
>
> ---
>
> ## 0. 你要做什么（一句话）
>
> 基于 `/private/tmp/basketcut-workbuddy-phase17-3-5-error-audit-v1/` 下的只读审计证据，改进检测器，把 tuning 划分（1~3 号视频）的 **recall 从 78.8% 提到 ≥90%、precision 从 58.4% 提到 ≥60%**，并顺带消化 62 分钟视频的 50 条人工误报原因。
>
> 目标换算：需从 14 条 FN 中**捞回至少 8 条真实进球**（52→60 TP → recall≈90.9%）；FP 需从 37 降到 ≤40 以内才能保住 precision≥60%（60/(60+40)=60%）。若 recall 提升但 FP 不变，precision=60/97≈61.9% 已达标，故**优先抢召回**。
>
> ---
>
> ## 1. 冻结基线（不要重测、不要质疑）
>
> 来源：`artifacts/real-regression/latest.json`，`split=tuning`，仅 1~3 号视频。
>
> | 指标                  | 值     |
> | ------------------- | ----- |
> | expected (真值进球)     | 66    |
> | TP (matched)        | 52    |
> | FN (missed)         | 14    |
> | FP (falsePositives) | 37    |
> | recall              | 78.8% |
> | precision           | 58.4% |
>
> 视频级：1号 22真值/2漏报/16误报；2号 13真值/5漏报/4误报；3号 31真值/7漏报/17误报。
> （4~6 号在 `validation-latest.json`，当前全对，**不在本次优化范围**，仅作防回归守护。）
>
> ---
>
> ## 2. 审计核心发现（决定你的发力方向）
>
> ### 2.1 14 条漏报 —— 全部 `no_motion_candidate`
>
> - 机械判定：每条真值进球 ±2s 匹配容差内，**检测器没有产出任何候选事件**；最近候选最小 Δ=3.375s。
> - 含义：**召回缺口 100% 落在「运动/篮球轨迹生成」阶段**（`yolox.cjs` 的 `detectGoalEvents` 候选生成 + bbox/轨迹提取），**不是**穿框状态机、也不是 verifier/影子分阈值的问题。
> - 证据：`evidence/video{1,2,3}-miss-{time}.mp4`（每条 ±5s 窗口、10s 切片，14/14 已生成）。看这些切片时重点确认：球是否在画面内、是否因遮挡/高速/小目标导致轨迹未生成。
> - **结论**：提升召回的正确做法是加强运动候选与篮球轨迹的召回（检测灵敏度、轨迹插值/恢复、小目标与遮挡处理），而非调高 verifier 阈值（那只会进一步掉召回）。
>
> ### 2.2 误报 87 条（37 + 50）
>
> - **1~3 号 37 条**（`false-positive-audit.json → falsePositives13`）：来自 real-regression 自动化基线，**无人工复核原因**（humanReason=null），已有 11 维事件字段 + `visualShadowScore`(verifier.score) + `visualDecision`(verifier.decision) + 轨迹代理长度。机械归类：`crossing_passed_but_not_goal`（穿框状态机通过但非真实进球）/ `below_shadow_threshold`。
> - **62 分钟 50 条**（`falsePositives62`）：全部映射到 `artifacts/independent-review/reviews.json` 的 `false_positive`，人工误报原因分布：
>   - `missed_shot`(打铁/没进)=36
>   - `ball_bounce`(球反弹/非进球)=10
>   - `wrong_track`(轨迹跟错)=2
>   - `player_motion`(球员运动误判)=1
>   - `not_ball`(非球物体)=1
> - 精确率优化线索：绝大多数 FP 是「球进了框附近但没进 / 反弹 / 跟错轨迹 / 球员动作」，属**穿框状态机或 verifier 对「进球语义」判别不足**，可在不牺牲召回的前提下针对性收紧（例如反弹轨迹、框后非下落运动、轨迹连续性/occludedAtRim 信号）。
>
> ---
>
> ## 3. 硬约束（审计期为只读，优化期也请遵守）
>
> 1. **匹配容差保持 ±2s**，中央篮筐区域保持 `hoopRegion {x:0.548, y:0.425, w:0.052, h:0.075}`（中央红墙下方）。
> 2. **不要把任何具体进球时间点硬编码成规则**（例如 `if t==252 then goal`）。优化必须来自通用算法/特征改进，来自证据而非特例。
> 3. **不要为拉 recall 而无脑降低 verifier 阈值**——证据显示缺口在运动候选生成，降阈值只会涨 FP。
> 4. **不要覆盖本审计交付物**（`handoff.json`/`miss-audit.json`/`false-positive-audit.json`/`baseline-snapshot.json`/`input-snapshot.json`/`SHA256SUMS`/`evidence/`）。它们是只读基线，重训/改代码后请用新目录出新一轮回归，不要原地改写。
> 5. 回归验证请用既有 `scripts/run-real-video-regression.cjs`，跑完更新 `docs/整体开发计划与当前进度.md` 的当前阶段/完成项/遗留问题，并按 `AGENTS.md` 规则追加 `docs/代码变更Prompt记录.md`。
>
> ---
>
> ## 4. 建议执行顺序（供参考，非强制）
>
> 1. 先看 14 条 `evidence/` 切片，归纳漏报的共性（遮挡？小目标？高速？出画？），定位运动候选生成的具体薄弱点。
> 2. 改 `electron/vision/` 下候选生成/轨迹逻辑，提升那 14 个窗口的候选召回；用 4~6 号做防回归。
> 3. 用 87 条 FP 的事件字段 + 62 分钟人工原因，针对性收紧「非进球」判别（反弹、框后非下落、轨迹连续性），控制 FP 不反弹。
> 4. 重跑回归，目标 TP≥60 / FN≤6 / FP≤40，即 recall≥90% & precision≥60%。
> 5. 出新基线快照，更新主计划。
>
> ---
>
> ## 5. 已知局限（不影响结论，按需补）
>
> - 本机无 ffprobe，`source-summary.json` 中 1~3 号视频 `durationSeconds` 为 `null`（62 分钟视频 duration 用脚本常量 3743.8）。如需精确时长，补装 ffprobe 后重算即可，不影响漏报/误报分类。
> - 14 条漏报的机械分类统一为 `no_motion_candidate`（容差内无候选）；其下细因（遮挡/小目标/出画）需你结合 evidence 切片进一步判定。
>
> ---
>
> ## 6. 交付物索引（只读，勿改）
>
> `/private/tmp/basketcut-workbuddy-phase17-3-5-error-audit-v1/`
>
> - `handoff.json` —— 交接状态与合规字段（status=ready_for_main_agent，全 false 合规）
> - `baseline-snapshot.json` —— 冻结基线
> - `miss-audit.json` —— 14 条漏报审计 + 证据路径
> - `false-positive-audit.json` —— 87 条误报（37+50）完整字段与人工原因
> - `source-summary.json` —— 输入源与视频摘要
> - `input-snapshot.json` —— 18 个只读输入文件 SHA256 冻结
> - `audit-report.md` —— 人读报告
> - `verification.log` —— 生成过程日志
> - `SHA256SUMS` —— 21 条目自校验（已验证全 OK）
> 】

**对应代码变更**

- 修改文件：`electron/vision/yolox.cjs`、`scripts/run-real-video-regression.cjs`、`tests/vision-regression.test.cjs`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/真实视频回归基线.md`、`docs/代码变更Prompt记录.md`。
- 变更说明：验收Workbuddy Phase 17.3.5只读审计包并查看14个漏报证据窗口；将跨帧篮球关联改为可配置，自动分析使用召回优先的MVP候选追踪参数，手动修正保留严格模式；穿框状态机支持同一长轨迹中相隔2秒以上的独立事件。未修改影子模型阈值，未硬编码进球时间或样本ID。
- 当前状态：正式1～3号整段回归为TP=61、FN=5、FP=38，召回率92.4%、精确率61.6%，达到首版门槛；4～6号保持3/3命中、0误报。79项自动测试、类型检查和生产构建通过。62分钟前10分钟两个真进球均召回，但两个历史未进球重新成为待确认候选，明确由首版人工确认闭环兜底。Phase 17.3完成，唯一下一步进入Phase 18.1长视频任务稳定性基线。

---

### 0043 · 2026-08-27

**用户 Prompt（原文）**

> 继续你未完成的任务

**对应代码变更**

- 新增文件：`electron/vision/performance.cjs`、`electron/vision/full-video-scan.cjs`、`tests/full-video-scan.test.cjs`。
- 修改文件：`electron/main.cjs`、`electron/preload.cjs`、`electron/vision/yolox.cjs`、`electron/vision/temporal-verifier.cjs`、`src/App.tsx`、`src/types.ts`、`src/styles.css`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`。
- 变更说明：Phase 18.2 将客户端 `runLocalDetection` 从采样检测改为整段篮筐 ROI 连续运动扫描；新增性能模式映射，节能/均衡/高性能分别对应 6/8/8fps 和 2/4/8 线程并作用于 FFmpeg 解码与 ONNX 推理；任务进度新增已处理视频秒数、处理速度和预计剩余时间，资源面板新增磁盘剩余空间、处理速度和预计剩余时间；整段扫描把 FFmpeg 子进程挂到任务控制器以支持真实暂停/继续/取消。修复 `temporal-verifier.cjs` 中 `scoreTemporalFeatures` 未定义 `options` 的引用错误。视觉时序影子模型继续只评分不过滤。
- 当前状态：Phase 18.1 长视频稳定性基线验收通过，唯一 512 秒停顿经 `pmset -g log` 与 macOS Thermal Emergency Sleep 精确对应，判定为系统热保护；Phase 18.2 完成，62 分钟视频以 1280×720 在均衡模式整段扫描 248.3 秒、15.09×、259 条候选，与稳定性基线一致且无停顿。82 项自动测试、类型检查、生产构建和 `git diff --check` 全部通过。唯一下一步进入 Phase 18.3 资源异常降速与缓存清理。

---

### 0044 · 2026-08-27

**用户 Prompt（原文）**

> 我把这个发给 workbuddy 了，你也同期来做吧

**对应代码变更**

- 新增文件：`electron/resource-protection.cjs`、`electron/cache-manager.cjs`、`tests/resource-protection.test.cjs`、`tests/cache-manager.test.cjs`。
- 修改文件：`electron/main.cjs`、`electron/tasks.cjs`、`src/App.tsx`、`src/types.ts`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`。
- 变更说明：Phase 18.3 新增内存、磁盘和 macOS 热状态压力分级；新分析在警告状态自动降低性能档位，运行中任务降低 FFmpeg 优先级，危险状态阻止启动或安全暂停且资源恢复前不可继续。主任务与导出预检、候选缩略图辅助媒体操作互斥。新增 BasketCut 管理缓存30天过期清理、导出临时目录路径与命名双重验证，以及应用重启后的残留导出分片清理；不触碰原视频和最终导出文件。
- 当前状态：实现与5项新增测试已完成，87项自动测试、类型检查、生产构建及差异格式检查通过。Phase 18.3仍为部分完成，等待 Workbuddy 只读审计交接和真实客户端资源异常/连续任务验收。

---

### 0045 · 2026-08-27

**用户 Prompt（原文）**

> workbuddy 完成了，返回交接 prompt 如下：【
>
> \# BasketCut Phase 18.3 — 资源与缓存只读审计交接（v2 复检修订版）
>
> \## 状态
> status = ready\_for\_main\_agent（无阻塞项；仅素材/工具缺口，非审计缺陷）
> 审计性质 = 只读机械盘点 + 证据整理；9 项不修改保证全部 false
> （项目文件/用户数据/视频/模型/阈值/Git/清理删除/训练 均未动）
>
> \## 交付物（/private/tmp/basketcut-workbuddy-phase18-3-audit-v1/）
> handoff.json · cache-inventory.json · task-concurrency-audit.json
> resource-signal-audit.json · regression-matrix.json · audit-report.md
> verification.log · input-snapshot.json · SHA256SUMS（8 条自校验全 OK）
>
> \## 关键发现
> 1\. 托管缓存 4 类（previews/thumbnails/candidate-thumbnails/export-previews）
> &#x20;  统一在 \<userData>/cache/，cleanManagedCache 按 30 天 mtime 清理，且
> &#x20;  仅在启动时触发（main.cjs L985），运行期无按需清理。
> 2\. 导出临时分片 .basketcut-export-\* 在用户输出目录：mkdtempSync(L777) 后
> &#x20;  立即经 updateTask({tempDirectory})(L778) 同步落 current.json，
> &#x20;  recoverAfterRestart(L979-984) 启动兜底清理 → 残留风险低（仅 L777→L778 同步间隙）。
> 3\. 任务并发互斥完整：beginTask()(main.cjs L258) / create()(tasks.cjs L62)
> &#x20;  保证同时仅一个 running/paused 任务；产品路径全部经此入口，无并发逃逸。
> 4\. 唯一的旁路入口：scripts/run-real-video-regression.cjs(L41-55) 直接
> &#x20;  require(yolox.cjs)+spawn(ffmpeg) 做离线回归测试，不经 IPC/任务控制器
> &#x20;  （测试工具，非产品路径，无需加锁）。
> 5\. 资源信号 6 个全部 Electron/Node 内置、零依赖零权限：
> &#x20;  CPU=getAppMetrics / 内存=os.freemem/totalmem / 磁盘=fs.statfsSync /
> &#x20;  温度=powerMonitor / GPU=getGPUFeatureStatus / 速度=任务态；
> &#x20;  阈值在 resource-protection.cjs L26-54，未改。
> 6\. 回归矩阵缺口：无 1080p 源（62 分钟 .mov 为 720p）→ 1080p 行不可覆盖；
> &#x20;  fps 24/30/60 沙箱无 ffprobe 不可验证。→ 需补 1080p 样本 + app 环境读元数据。
> 7\. PRD 提及「导出诊断记录」代码中未见 IPC 实现，做缓存清理验证时可能需补此能力。
>
> \## 给主 agent 的策略建议（决策权留你，本审计不代决）
> \- 补 1080p 源样本闭合 1080p 回归行；补齐 fps 元数据读取。
> \- 评估运行期/按需缓存清理触发（当前仅启动清理），关注 artifacts/ 证据片段(149 个)长期占盘。
> \- 视需补「诊断导出」能力。
>
> 】

**对应代码变更**

- 新增文件：`electron/diagnostics.cjs`、`tests/diagnostics.test.cjs`。
- 修改文件：`electron/main.cjs`、`electron/preload.cjs`、`electron/cache-manager.cjs`、`electron/resource-protection.cjs`、`src/App.tsx`、`src/types.ts`、`tests/cache-manager.test.cjs`、`tests/resource-protection.test.cjs`、`README.md`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`。
- 变更说明：验收 Workbuddy Phase 18.3 只读审计包并接受其缓存、互斥和资源信号结论；增加资源压力发生时每小时至多一次的运行期过期缓存维护和空目录清理，开发复核证据不纳入客户端删除。补齐隐私安全的诊断记录导出及客户端入口。真实客户端发现 `os.freemem()` 在 macOS 只统计空闲页造成0.3GB危险误报，改用系统 `memory_pressure -Q` 的可回收内存口径，修正为约20.5GB正常状态。
- 当前状态：Workbuddy 8/8内容哈希、JSON解析和全部零修改字段通过；真实客户端资源面板、隐私提示、保存面板和诊断JSON解析通过。项目内置FFmpeg确认1～3号为原生1080p/30fps/HEVC，并在 `/private/tmp` 生成1080p H.264/HEVC × 24/60fps四种派生样本，真实整段扫描和导出解码全部通过；该兼容测试不计入准确率。90项自动测试、类型检查、生产构建和差异格式检查通过。Phase 18完成，当前唯一下一步进入Phase 19.1 macOS发布准备。

---

### 0046 · 2026-08-27

**用户 Prompt（原文）**

> 有很多的问题，一个一个解决：
> 1.独立复核那个按钮和功能是否还有用？是不是仅用户开发时候用的？
> 2.我点击开始检测，就报错了，如图。

**对应代码变更**

- 修改文件：`electron/main.cjs`、`src/App.tsx`、`docs/PRD.md`、`docs/整体开发计划与当前进度.md`、`docs/代码变更Prompt记录.md`。
- 变更说明：在主进程补充检测进度使用的 `formatTime`，修复点击“开始本地检测验证”时 `detection:run` 因 `ReferenceError: formatTime is not defined` 立即失败的问题；移除普通产品界面的“独立复核”入口。独立复核仍只保留为本地开发回归、人工标注与质量评估工具，不属于用户日常剪辑流程。
- 当前状态：主进程语法检查、90项自动测试、类型检查、生产构建和差异格式检查通过；客户端已重启以加载修复。

---
