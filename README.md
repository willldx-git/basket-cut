# BasketCut

BasketCut 是一款面向篮球比赛录像的本地进球识别与自动剪辑客户端。本期只发布 macOS 版本，工程结构预留 Windows、Web、iPhone 和 Android。

## 当前阶段

当前版本完成客户端工程启动与首个可运行工作台：

- 原生视频文件选择
- 原生导出目录选择
- 关闭窗口后继续运行的后台任务层
- 真实任务执行中心的空状态与折叠交互
- 易懂的后台步骤展示框架
- CPU、内存与 GPU 加速状态监控
- 进球候选选择、删除、手动添加与简化时间轴

界面不再生成示例进球或模拟分析进度。真实 FFmpeg 裁剪与视觉模型将在下一阶段接入。

## 开发

```bash
npm install
npm run dev
```

## 构建检查

```bash
npm run typecheck
npm run build
```

## 文档

- [产品需求文档](docs/PRD.md)
- [后续优化功能](docs/后续优化功能.md)
