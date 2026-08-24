# BasketCut 视觉数据集格式

本目录只保存标注结构，不提交用户原始视频或抽帧图片。

## 类别

| id | 名称 | 标注范围 |
|---:|---|---|
| 1 | `hoop` | 篮圈与篮网口形成的核心区域 |
| 2 | `backboard` | 完整可见篮板 |
| 3 | `ball` | 篮球可见区域；模糊或部分遮挡仍按可见边界标注 |
| 4 | `person` | 球员完整可见范围，用于上下文辅助 |

## 目录约定

```text
datasets/basketcut/
├── images/
│   ├── train/
│   └── val/
└── annotations/
    ├── instances_train.json
    └── instances_val.json
```

标注采用 COCO detection JSON。`bbox` 为 `[x, y, width, height]` 像素坐标；建议在 `attributes` 中记录 `occluded`、`motion_blur` 和 `difficult`，便于后续分析远距离小球与遮挡问题。

## 隐私原则

- 默认只在用户明确授权的数据上制作训练标注。
- 不把导入 BasketCut 的普通项目视频自动加入训练集。
- 对外共享数据集前必须重新确认授权和人物隐私处理方式。
