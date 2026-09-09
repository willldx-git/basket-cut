export function debugPanelLayout(debugModeEnabled: boolean, rightPanelCollapsed: boolean) {
  return {
    showPanel: debugModeEnabled,
    showHandle: debugModeEnabled,
    workspaceCollapsed: !debugModeEnabled || rightPanelCollapsed,
  };
}

/** 开启调试时强制展开，让用户立即看到专属面板；关闭时普通工作区铺满。 */
export function debugModeToggleState(enabled: boolean) {
  return { debugModeEnabled: enabled, rightPanelCollapsed: !enabled };
}
