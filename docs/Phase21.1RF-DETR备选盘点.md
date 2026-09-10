# Phase 21.1 · RF-DETR 备选只读盘点

- 日期：2026-09-10
- 性质：来源、许可、版本、权重与本机离线运行条件盘点；未下载权重、未安装依赖、未训练、未上传素材、未修改产品代码或界面。
- 结论：`aarnavshah12/shot-tracker` 的自定义篮球/篮圈权重不可直接复用；官方 RF-DETR Small COCO 权重具备继续做 Git 外最小探针的基本条件，但下载与隔离依赖安装须另行获得用户授权。

## 1. `shot-tracker` 路线

- 来源：<https://github.com/aarnavshah12/shot-tracker>
- 固定提交：`c36e4e4b9cebdd2a02a2eed95206e6a1b63846b7`
- 仓库状态：公开源码，根目录及两层目录内没有 `LICENSE`、`COPYING` 或 `NOTICE` 文件，不能据此认定源码或自定义权重可被 BasketCut 复制、修改或分发。
- 模型身份：`models/registry.py` 只记录 Roboflow 模型 ID `aarnavs-space/basketball-shooting-robot-kbsro-1-rfdetr-small-t1`，没有固定权重文件 URL、内容哈希、模型版本号或权重许可证。
- 获取方式：`inference==1.3.10` 通过 `get_model(model_id, api_key=...)` 首次联网下载，必须提供 `ROBOFLOW_API_KEY`。当前本机无该环境变量，也无 `~/.roboflow/models` 缓存。
- 依赖：仓库要求 Python 3.12；`inference==1.3.10`、`rfdetr==1.9.2`、OpenCV 与 supervision。仓库没有 lockfile；模型下载后才本地 ONNX 推理。
- 判定：**阻止复用与探针**。RF-DETR 框架本身的 Apache-2.0 许可不能替代该作者自定义数据集、托管模型和权重的许可。除非权利方补充可验证的权重文件、内容哈希和明确许可，否则不请求 API key、不下载、不运行，也不接入产品。

## 2. 官方 RF-DETR 核心模型替代

- 来源：<https://github.com/roboflow/rf-detr>
- 固定版本：PyPI/标签 `rfdetr==1.9.2`，Git 提交 `2c05ea2e95bc0234b66137c45be79474be7dd3c2`。
- 许可：该固定版本根 `LICENSE` 与 `pyproject.toml` 均声明 Apache License 2.0；README 明确开放的 `rfdetr` 包和标记为 Apache 的模型权重适用 Apache-2.0。只考虑核心 Nano～Large，不考虑 `rfdetr_plus` 的 PML-1.0 模型。
- 候选权重：官方 RF-DETR Small COCO，文件 `rf-detr-small.pth`，公开 URL `https://storage.googleapis.com/rfdetr/small_coco/checkpoint_best_regular.pth`。
- 上游完整性：固定版本登记 MD5 `fb37061c1af7bace359c91b723a8d5c1`；HTTP HEAD 返回 200、`Content-Length=386045550`、ETag 与上述 MD5 一致。下载后仍必须另算 SHA256，并把版本、URL、MD5、SHA256 和文件大小写入 Git 外证据。
- 能力边界：这是 COCO 通用检测权重，只能用 `sports ball` 类测试篮球检出，不包含 BasketCut 专用篮圈类别。篮圈仍使用用户标记几何；最小探针只回答“该权重对冻结样本中的活动篮球是否明显优于已否决权重”，不回答完整进球事件指标。
- 离线运行契约：隔离 Python 3.12 环境；固定 `rfdetr==1.9.2` 及解析后的完整依赖版本；显式本地权重路径，探针运行时断网；固定设备、输入分辨率、类别映射、阈值与 NMS/后处理，并复用现有 Git 外 v3 120 帧样本及已有 36 帧框级真值。
- 本机现状：系统 Python 为 3.14.7；Codex bundled Python 为 3.12.14，但均未安装 RF-DETR 依赖。现有 avishah3 临时环境虽有 PyTorch 2.14.0、torchvision、OpenCV，却缺 rfdetr、transformers 与 supervision，且该 PyTorch 构建报告 MPS 不可用；不能把它冒充已验证的 RF-DETR 运行环境。

## 3. 最小探针启动条件

在用户明确授权以下外部写入/下载前停止：

1. 在 `/private/tmp` 创建独立 Python 3.12 环境并安装固定依赖；不写入仓库或全局 Python。
2. 下载官方 RF-DETR Small COCO 权重约 386 MB 到 Git 外目录，核对上游 MD5并计算 SHA256；禁止下载 `rfdetr_plus` 或 shot-tracker 私有模型。
3. 仅对既有 evaluation-only 冻结样本推理，不训练、不上传、不调用 Roboflow API、不改产品代码、默认引擎、阈值或 UI。
4. 先以 36 帧严格框级真值作同口径比较；只有目标球召回、遮挡与误检形态显示明确改善，才扩展到 v3 120 帧。若仍无价值，立即停止，不进入整段 B 组或产品接线。

当前建议：**授权官方 RF-DETR Small COCO 的一次 Git 外最小探针**。它的来源、固定版本、许可和公开权重身份可追溯；风险是 386 MB 权重和较重依赖，且通用 COCO 模型未必适应远距离小篮球。该风险应由最小探针判定，而不是直接进入产品。
