# Phase 21.1 · RF-DETR 备选只读盘点

- 日期：2026-09-10
- 性质：来源、许可、版本、权重与本机离线运行条件盘点，以及获用户授权后的 Git 外 36 帧最小探针；未训练、未上传素材、未修改产品代码、阈值、默认引擎或界面。
- 结论：`aarnavshah12/shot-tracker` 的自定义篮球/篮圈权重不可直接复用；官方 RF-DETR Small COCO 在严格框级真值上也未表现出继续扩展价值，停止在 36 帧，不进入 120 帧、整段事件对照或产品接线。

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

## 3. 最小探针授权与执行结果

用户已明确授权以下外部写入与下载，执行边界如下：

1. 在 `/private/tmp` 创建独立 Python 3.12 环境并安装固定依赖；不写入仓库或全局 Python。
2. 下载官方 RF-DETR Small COCO 权重约 386 MB 到 Git 外目录，核对上游 MD5并计算 SHA256；禁止下载 `rfdetr_plus` 或 shot-tracker 私有模型。
3. 仅对既有 evaluation-only 冻结样本推理，不训练、不上传、不调用 Roboflow API、不改产品代码、默认引擎、阈值或 UI。
4. 先以 36 帧严格框级真值作同口径比较；只有目标球召回、遮挡与误检形态显示明确改善，才扩展到 v3 120 帧。若仍无价值，立即停止，不进入整段 B 组或产品接线。

实际环境为 `/private/tmp/basketcut-phase21-1-rfdetr-v1/.venv`，Python 3.12.14，`rfdetr==1.9.2`、PyTorch 2.14.0；推理使用 Apple MPS、RF-DETR Small 默认 512 输入分辨率，只保留 COCO class 37 `sports ball`，输出还原为 1280×720 原图像素坐标。权重大小 386045550 bytes，上游 MD5=`fb37061c1af7bace359c91b723a8d5c1`，本地 SHA256=`d81979a9213a2109345158ce9232668df4c1ae52e9b8db3f2ec0a8cbad959b33`，加载前同时校验；推理阶段使用显式本地路径与离线环境变量。

固定 36 帧真值包含 32 个可评估帧、52 个真实篮球框、20 个活动投篮球，其中 4 个为部分遮挡；固定评估区域和 IoU=0.30。结果如下：

| conf | Precision | Recall | F1 | 活动球召回 | 可见活动球 | 部分遮挡活动球 | 平均每图推理 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0.05 | 27.2% | 59.6% | 37.3% | 40.0% | 7/16 | 1/4 | 51.316 ms |
| 0.10 | 76.5% | 50.0% | 60.5% | 25.0% | 5/16 | 0/4 | 51.316 ms |
| 0.20 | 100.0% | 40.4% | 57.5% | 20.0% | 4/16 | 0/4 | 51.316 ms |
| 0.30 | 100.0% | 19.2% | 32.3% | 20.0% | 4/16 | 0/4 | 51.316 ms |
| 0.40 | 100.0% | 7.7% | 14.3% | 15.0% | 3/16 | 0/4 | 51.316 ms |

0.10 阈值虽有较高总体精度，但活动球召回只有 25%，低于 avishah3 同真值全画面 0.10 的 50%；部分遮挡同为 0/4。降至 0.05 只把活动球召回提高到 40%，同时产生 83 个区域内误检，总体精度降至 27.2%。叠加图抽查确认坐标映射正确，误检主要落在鞋、器材和背景物，活动球断检不是评估坐标造成。

Git 外证据：探针报告 SHA256=`7cc26b6562b2a5b5973b3ca8801758a439889dce3d961c02feb0543f93bdf1d7`；评估报告 SHA256=`c9fe1b71b004e60261e4609e22f8cc1468d685d81fc130560806fa62873f8dfa`；复用真值 SHA256=`f73c50977e9b919fc909459256af3a729af781853a079f8bb58cc2fa1cbe5053`；Python/依赖冻结清单 SHA256=`3378e4037d5118a045a9b2dcc30735388f275af6385fe2bae5b37563d1c68be0`。权重、环境、报告与叠加图保留在 Git 外；重复下载分片和依赖下载缓存在结论形成后删除。

最终判定：**RF-DETR Small COCO 未达到扩展门槛**。不运行 v3 120 帧或 B 组整段事件对照，不转换 ONNX、不进入 Phase 21.2 接线。Phase 21.1 两条现成权重路线均已形成可追溯停止结论。
