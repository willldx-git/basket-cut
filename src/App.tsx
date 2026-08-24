import { useEffect, useMemo, useState } from "react";
import type { AnalysisState, AnalysisStatus, ResourceStats, VideoFile } from "./types";

type Clip = {
  id: number;
  name: string;
  time: string;
  duration: number;
  confidence: "高可信进球" | "等待确认";
  selected: boolean;
};

const idleAnalysis: AnalysisState = {
  status: "idle",
  progress: 0,
  stepIndex: 0,
  foundClips: 0,
  elapsedSeconds: 0,
  message: "等待开始分析",
  step: { id: "idle", label: "暂无进行中的任务", detail: "导入视频后，分析步骤会显示在这里" },
  steps: [],
};

const idleResources: ResourceStats = {
  cpuPercent: 0,
  appMemoryGB: 0,
  systemMemoryPercent: 0,
  freeMemoryGB: 0,
  gpuAcceleration: false,
  gpuLabel: "读取中",
};

function formatSize(bytes: number) {
  if (!bytes) return "0 MB";
  const gb = bytes / 1024 / 1024 / 1024;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / 1024 / 1024)} MB`;
}

function statusLabel(status: AnalysisStatus) {
  return {
    idle: "等待开始",
    running: "分析中",
    paused: "已暂停",
    completed: "已完成",
    cancelled: "已取消",
  }[status];
}

function App() {
  const [video, setVideo] = useState<VideoFile | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisState>(idleAnalysis);
  const [resources, setResources] = useState<ResourceStats>(idleResources);
  const [clips, setClips] = useState<Clip[]>([]);
  const [activeClipId, setActiveClipId] = useState(0);
  const [performanceMode, setPerformanceMode] = useState("均衡");
  const [exportDirectory, setExportDirectory] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [taskCenterCollapsed, setTaskCenterCollapsed] = useState(false);

  useEffect(() => {
    const bridge = window.basketCut;
    if (!bridge) return;
    bridge.getAnalysisState().then(setAnalysis);
    const unsubscribe = bridge.onAnalysisProgress(setAnalysis);
    const timer = window.setInterval(() => bridge.getResourceStats().then(setResources), 2000);
    bridge.getResourceStats().then(setResources);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const activeClip = clips.find((clip) => clip.id === activeClipId) ?? clips[0];
  const selectedClips = clips.filter((clip) => clip.selected);
  const selectedDuration = selectedClips.reduce((sum, clip) => sum + clip.duration, 0);
  const currentStepIndex = analysis.stepIndex;

  const timelineItems = useMemo(
    () => clips.map((clip) => ({ ...clip, width: Math.max(90, clip.duration * 9) })),
    [clips],
  );

  async function chooseVideo() {
    const selected = await window.basketCut?.selectVideo();
    if (selected) {
      setVideo(selected);
      setClips([]);
      setActiveClipId(0);
      setAnalysis(idleAnalysis);
      setToast(`已导入 ${selected.name}`);
    }
  }

  function explainAnalysisStatus() {
    setToast(video ? "真实识别引擎尚未接入，当前不会生成模拟结果" : "请先导入篮球比赛视频");
  }

  function toggleClip(id: number) {
    setClips((items) => items.map((clip) => (clip.id === id ? { ...clip, selected: !clip.selected } : clip)));
  }

  function removeActiveClip() {
    if (!activeClip) return;
    setClips((items) => items.filter((clip) => clip.id !== activeClip.id));
    setActiveClipId(clips.find((clip) => clip.id !== activeClip.id)?.id ?? 0);
    setToast(`${activeClip.name} 已移入回收区`);
  }

  async function chooseExport() {
    const directory = await window.basketCut?.selectExportDirectory();
    if (directory) {
      setExportDirectory(directory);
      setToast(`导出目录：${directory}`);
    }
  }

  async function exportVideo() {
    if (!selectedClips.length) {
      setToast("当前没有可导出的真实片段");
      return;
    }
    if (!exportDirectory) {
      await chooseExport();
      return;
    }
    setToast(`已准备导出 ${selectedClips.length} 个片段（视频编码将在下一阶段接入）`);
  }

  return (
    <div className="app-shell">
      {toast && <div className="toast">{toast}</div>}
      <header className="topbar">
        <div className="traffic-space" />
        <div className="brand"><span className="brand-mark">B</span><span>BasketCut</span></div>
        <div className="project-title"><strong>{video ? video.name.replace(/\.[^.]+$/, "") : "新建篮球剪辑"}</strong><span>{video ? "素材已导入" : "尚未导入素材"}</span></div>
        <label className="top-select">性能模式
          <select value={performanceMode} onChange={(event) => setPerformanceMode(event.target.value)}>
            <option>节能</option><option>均衡</option><option>高性能</option>
          </select>
        </label>
          <div className="top-chip">后台任务 {analysis.status === "running" ? 1 : 0}</div>
        <button className="primary-button" disabled={!selectedClips.length} onClick={exportVideo}>导出成片</button>
      </header>

      <div className="workspace">
        <aside className="left-panel">
          <div className="section-title"><strong>项目素材</strong><button className="text-button" onClick={chooseVideo}>＋ 导入视频</button></div>
          {video ? <button className="source-card" onClick={chooseVideo}>
            <div className="source-thumb"><span>▶</span></div>
            <div><strong>{video.name}</strong><span>{formatSize(video.size)}</span><span>{video.directory}</span></div>
          </button> : <button className="source-empty" onClick={chooseVideo}><span>＋</span><strong>导入篮球比赛视频</strong><small>MP4、MOV、M4V、AVI、MKV、WebM</small></button>}

          <div className="detection-card">
            <div className="section-title"><strong>识别区域</strong><span>{video ? "等待设置" : "未开始"}</span></div>
            <div><span>篮筐区域</span><span>{video ? "待确认" : "导入视频后设置"}</span></div>
          </div>

          <div className="section-title clips-heading"><strong>进球候选</strong><span className="count-badge">{clips.length} 个</span></div>
          <div className="clip-list">
            {!clips.length && <div className="empty-list"><strong>暂无进球片段</strong><span>{video ? "完成真实分析后，候选片段会显示在这里" : "请先导入完整比赛视频"}</span></div>}
            {clips.map((clip) => (
              <button key={clip.id} className={`clip-card ${activeClipId === clip.id ? "active" : ""}`} onClick={() => setActiveClipId(clip.id)}>
                <div className="clip-thumb"><i /></div>
                <div className="clip-copy"><strong>{clip.name}</strong><span>{clip.time} · {clip.duration} 秒</span><em className={clip.confidence === "等待确认" ? "warning" : ""}>{clip.confidence}</em></div>
                <span className={`checkbox ${clip.selected ? "checked" : ""}`} onClick={(event) => { event.stopPropagation(); toggleClip(clip.id); }}>{clip.selected ? "✓" : ""}</span>
              </button>
            ))}
          </div>
          <button className="outline-button full" disabled={!video} onClick={() => setToast("手动片段需要在读取真实视频时长后添加")}>＋ 手动添加进球片段</button>
        </aside>

        <main className="main-panel">
          <div className="viewer-heading"><strong>原视频预览</strong><span>画面比例 16:9 · 100%</span></div>
          <div className={`video-viewer ${!video ? "empty" : ""}`}>
            {video ? <video src={video.url} controls preload="metadata" /> : <div className="viewer-empty"><span>▶</span><strong>还没有导入视频</strong><p>选择一段完整篮球录像，开始创建进球剪辑</p><button onClick={chooseVideo}>选择视频文件</button></div>}
          </div>

          <div className="viewer-tools">
            <div><button className="tool active" disabled={!video}>原视频</button><button className="tool" disabled={!clips.length}>仅预览片段</button><button className="tool" disabled={!video}>逐帧 ‹</button><button className="tool" disabled={!video}>逐帧 ›</button></div>
            <div><button className="tool" disabled>撤销</button><button className="tool" disabled={!clips.length}>恢复 AI 范围</button></div>
          </div>

          <section className="timeline-section">
            <div className="section-title"><strong>简化时间轴</strong><span>已选 {selectedClips.length} 个片段 · 成片约 {Math.round(selectedDuration)} 秒</span></div>
            <div className="timeline-ruler"><span>00:00</span><span>--:--</span><span>--:--</span><span>--:--</span><span>--:--</span><span>--:--</span></div>
            <div className="timeline-box">
              <div className="track-labels"><span>视频</span><span>原声</span></div>
              <div className="tracks">
                {timelineItems.length ? <><div className="video-track">{timelineItems.map((clip) => <div key={clip.id} style={{ width: clip.width }} className={clip.id === activeClipId ? "selected" : ""}>{clip.name}</div>)}</div><div className="audio-track" /><div className="playhead" /></> : <div className="timeline-empty">选择真实进球片段后，时间轴会显示在这里</div>}
              </div>
            </div>
          </section>
        </main>

        <aside className="right-panel">
          <section className={`task-center ${taskCenterCollapsed ? "collapsed" : ""}`}>
            <div className="section-title"><strong>任务执行中心</strong><div className="task-heading-actions"><span className={`task-status ${analysis.status}`}>{statusLabel(analysis.status)}</span><button className="collapse-button" aria-expanded={!taskCenterCollapsed} onClick={() => setTaskCenterCollapsed((value) => !value)}>{taskCenterCollapsed ? "展开" : "收起"}</button></div></div>
            {!taskCenterCollapsed && <div className="task-content"><h3>{video ? "等待真实分析引擎" : "暂无进行中的任务"}</h3>
            <p>{video ? "视频已导入；识别引擎接入后可在这里启动分析" : "导入视频后，真实后台步骤会显示在这里"}</p>
            <div className="progress"><i style={{ width: `${analysis.progress}%` }} /></div>
            <div className="progress-meta"><span>{Math.round(analysis.progress)}%</span><span>{statusLabel(analysis.status)}</span></div>
            {analysis.steps.length > 0 && <div className="steps">
              {analysis.steps.slice(0, 5).map((step, index) => (
                <div key={step.id} className={`step ${index < currentStepIndex ? "done" : index === currentStepIndex ? "current" : "pending"}`}>
                  <i>{index < currentStepIndex ? "✓" : index + 1}</i><div><strong>{step.label.replace("正在", "")}</strong><span>{step.detail}</span></div>
                </div>
              ))}
            </div>}
            <div className="task-actions">
              <button className="outline-button" disabled={!video} onClick={explainAnalysisStatus}>识别引擎待接入</button>
            </div></div>}
          </section>

          <section className="resource-section">
            <div className="section-title"><strong>电脑资源</strong><span>每 2 秒刷新</span></div>
            <div className="resource-grid">
              <ResourceCard label="CPU · 本应用" value={`${resources.cpuPercent}%`} percent={Math.min(resources.cpuPercent, 100)} color="orange" />
              <ResourceCard label="GPU" value={resources.gpuAcceleration ? "已加速" : "系统管理"} percent={resources.gpuAcceleration ? 61 : 12} color="blue" />
              <ResourceCard label="应用内存" value={`${resources.appMemoryGB} GB`} percent={Math.min(resources.systemMemoryPercent, 100)} color="purple" />
              <ResourceCard label="可用内存" value={`${resources.freeMemoryGB} GB`} percent={Math.max(8, 100 - resources.systemMemoryPercent)} color="green" />
            </div>
            <p className="gpu-note">{resources.gpuLabel}；macOS 不保证提供精确的进程级 GPU 百分比。</p>
          </section>

          {activeClip && <section className="clip-editor">
            <div className="section-title"><strong>调整 {activeClip.name}</strong><span className="orange-text">{activeClip.duration} 秒</span></div>
            <div className="time-inputs"><label>开始时间<strong>18:16.800</strong></label><label>结束时间<strong>18:28.000</strong></label></div>
            <div className="nudge-row"><button>向前 +1秒</button><button>向前 +3秒</button><button>向后 +1秒</button></div>
            <button className="delete-button" onClick={removeActiveClip}>删除当前片段</button>
          </section>}

          <button className="export-directory" onClick={chooseExport}><span>导出目录</span><strong>{exportDirectory ?? "点击选择目录"}</strong></button>
          <p className="background-note">关闭窗口后，分析和导出任务仍会在后台继续运行。</p>
        </aside>
      </div>
    </div>
  );
}

function ResourceCard({ label, value, percent, color }: { label: string; value: string; percent: number; color: string }) {
  return <div className="resource-card"><span>{label}</span><strong>{value}</strong><div><i className={color} style={{ width: `${percent}%` }} /></div></div>;
}

export default App;
