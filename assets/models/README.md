# 本地视觉模型

- `yolox_nano.onnx`：YOLOX 官方 COCO 预训练 Nano 权重，仅用于首轮本地检测验证。
- 输入尺寸：416 × 416。
- 当前可用于验证 `person` 和 `sports ball`，不包含篮筐类别。
- 正式篮筐与篮球专用权重将沿用同一推理接口替换。

模型项目：https://github.com/Megvii-BaseDetection/YOLOX

许可证：Apache-2.0。第三方许可证副本见 `THIRD_PARTY_LICENSES.md`。
