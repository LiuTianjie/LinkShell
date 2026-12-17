export {
  InspectorWorkbench,
  type InspectorActiveTab,
  type InspectorWorkbenchProps,
} from "./InspectorWorkbench";
export {
  BottomTerminalDock,
  type BottomTerminalDockProps,
} from "./TerminalPanel";
export {
  StandaloneToolWorkspace,
  type StandaloneToolWorkspaceProps,
} from "./StandaloneToolWorkspace";
export {
  disposeAllTerminalStages,
  disposeTerminalStageController,
  disposeTerminalStagesForComputer,
} from "./terminal-runtime";
export {
  FileViewerTabPanel,
  type FileViewerTabPanelProps,
} from "./FileViewerTabPanel";
export {
  activateInspectorTab,
  closeActiveInspectorTab,
  closeInspectorTab,
  cycleInspectorTab,
  openInspectorGoToFile,
  requestCloseInspectorTab,
  inspectorScopeKey,
  inspectorTabsStore,
  openFileTabInInspector,
  openInspectorTab,
  openSubagentInInspector,
  requestOpenPortInInspector,
  resetInspectorTabsForTests,
  useInspectorTabs,
  type InspectorTabItem,
  type InspectorTabKind,
} from "./inspector-tabs-store";
