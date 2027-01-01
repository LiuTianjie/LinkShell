import { useSyncExternalStore } from "react";

/**
 * The words the primitives fall back to when a caller passes none (a dialog's close button, a
 * confirm's two answers). They follow the app's language without the primitives depending on the
 * app's dictionaries: the app tells them which language is on.
 */
interface PrimitiveLabels {
  close: string;
  cancel: string;
  confirm: string;
  save: string;
  gotIt: string;
  notice: string;
  confirmTitle: string;
  promptHint: string;
  copy: string;
  copied: string;
  copyImage: string;
  copyFailed: string;
  image: string;
  zoomIn: string;
  zoomOut: string;
  zoomReset: string;
  actualSize: string;
  rotateImage: string;
  toggleCheckerboard: string;
  downloadImage: string;
  imageLoading: string;
  imageLoadFailed: string;
  imageUnreadable: string;
  imageBadSource: string;
  imageRemote: string;
  prevImage: string;
  nextImage: string;
  carousel: string;
  prevSlide: string;
  nextSlide: string;
  previewImage: string;
  copyTable: string;
  copyTableMarkdown: string;
  tableRegion: string;
  wrapLines: string;
  unwrapLines: string;
  diagram: string;
  source: string;
  previewHtml: string;
  diagramLoading: string;
  diagramError: string;
  downloadSvg: string;
  diagramPreview: string;
  select: string;
  filter: string;
  noMatches: string;
  noData: string;
  resizeHint: string;
  panelFailed: string;
  itemFailed: string;
  retry: string;
  copyErrorSummary: string;
  copiedErrorSummary: string;
  dismissToast: string;
  notifications: string;
}

type PrimitiveLocale = "zh" | "en" | "ja";

const LABELS: Record<PrimitiveLocale, PrimitiveLabels> = {
  zh: {
    close: "关闭",
    cancel: "取消",
    confirm: "确认",
    save: "保存",
    gotIt: "知道了",
    notice: "提示",
    confirmTitle: "确认操作",
    promptHint: "填写后确认，取消不会修改。",
    copy: "复制",
    copied: "已复制",
    copyImage: "复制图片",
    copyFailed: "复制失败",
    image: "图片",
    zoomIn: "放大 (+)",
    zoomOut: "缩小 (-)",
    zoomReset: "适应窗口 (0)",
    actualSize: "1:1 原始尺寸 (1)",
    rotateImage: "顺时针旋转 90° (R)",
    toggleCheckerboard: "切换透明背景棋盘格",
    downloadImage: "下载图片",
    imageLoading: "图片加载中…",
    imageLoadFailed: "图片加载失败",
    imageUnreadable: "图片内容无法显示",
    imageBadSource: "无法识别的图片地址",
    imageRemote: "加载外部图片",
    prevImage: "上一张 (←)",
    nextImage: "下一张 (→)",
    carousel: "轮播卡片",
    prevSlide: "上一页",
    nextSlide: "下一页",
    previewImage: "放大查看",
    copyTable: "复制表格",
    copyTableMarkdown: "Markdown",
    tableRegion: "数据表格",
    wrapLines: "自动换行",
    unwrapLines: "取消换行",
    diagram: "图表",
    source: "源码",
    previewHtml: "预览 HTML",
    diagramLoading: "正在渲染图表…",
    diagramError: "图表语法有误，已显示源码",
    downloadSvg: "下载 SVG",
    diagramPreview: "图表预览",
    select: "选择",
    filter: "筛选",
    noMatches: "无匹配结果",
    noData: "暂无数据",
    resizeHint: "拖动调整尺寸，双击恢复默认",
    panelFailed: "这部分界面出错了",
    itemFailed: "这一项无法显示",
    retry: "重试",
    copyErrorSummary: "复制错误摘要",
    copiedErrorSummary: "已复制摘要",
    dismissToast: "关闭提示",
    notifications: "通知",
  },
  en: {
    close: "Close",
    cancel: "Cancel",
    confirm: "Confirm",
    save: "Save",
    gotIt: "OK",
    notice: "Notice",
    confirmTitle: "Are you sure?",
    promptHint: "Confirm to apply; cancelling changes nothing.",
    copy: "Copy",
    copied: "Copied",
    copyImage: "Copy image",
    copyFailed: "Copy failed",
    image: "Image",
    zoomIn: "Zoom in (+)",
    zoomOut: "Zoom out (-)",
    zoomReset: "Fit to window (0)",
    actualSize: "Actual size 1:1 (1)",
    rotateImage: "Rotate 90° CW (R)",
    toggleCheckerboard: "Toggle checkerboard background",
    downloadImage: "Download image",
    imageLoading: "Loading image…",
    imageLoadFailed: "Image failed to load",
    imageUnreadable: "This image can't be displayed",
    imageBadSource: "Unrecognized image address",
    imageRemote: "Load external image",
    prevImage: "Previous image (←)",
    nextImage: "Next image (→)",
    carousel: "Carousel",
    prevSlide: "Previous slide",
    nextSlide: "Next slide",
    previewImage: "Zoom preview",
    copyTable: "Copy table",
    copyTableMarkdown: "Markdown",
    tableRegion: "Data table",
    wrapLines: "Wrap lines",
    unwrapLines: "Unwrap lines",
    diagram: "Diagram",
    source: "Source",
    previewHtml: "Preview HTML",
    diagramLoading: "Rendering diagram…",
    diagramError: "Invalid diagram syntax — showing source",
    downloadSvg: "Download SVG",
    diagramPreview: "Diagram preview",
    select: "Select",
    filter: "Filter",
    noMatches: "No matches",
    noData: "Nothing here yet",
    resizeHint: "Drag to resize, double-click to reset",
    panelFailed: "This part of the window ran into a problem",
    itemFailed: "This item can't be shown",
    retry: "Try again",
    copyErrorSummary: "Copy error summary",
    copiedErrorSummary: "Summary copied",
    dismissToast: "Dismiss notification",
    notifications: "Notifications",
  },
  ja: {
    close: "閉じる",
    cancel: "キャンセル",
    confirm: "確認",
    save: "保存",
    gotIt: "OK",
    notice: "お知らせ",
    confirmTitle: "操作の確認",
    promptHint: "入力して確定します。キャンセルしても変更されません。",
    copy: "コピー",
    copied: "コピーしました",
    copyImage: "画像をコピー",
    copyFailed: "コピー失敗",
    image: "画像",
    zoomIn: "拡大 (+)",
    zoomOut: "縮小 (-)",
    zoomReset: "ウィンドウに合わせる (0)",
    actualSize: "原寸 1:1 (1)",
    rotateImage: "90°回転 (R)",
    toggleCheckerboard: "透過背景を切替",
    downloadImage: "画像を保存",
    imageLoading: "画像を読み込み中…",
    imageLoadFailed: "画像を読み込めませんでした",
    imageUnreadable: "この画像は表示できません",
    imageBadSource: "画像の場所を認識できません",
    imageRemote: "外部の画像を読み込む",
    prevImage: "前の画像 (←)",
    nextImage: "次の画像 (→)",
    carousel: "カルーセル",
    prevSlide: "前のスライド",
    nextSlide: "次のスライド",
    previewImage: "拡大表示",
    copyTable: "表をコピー",
    copyTableMarkdown: "Markdown",
    tableRegion: "データテーブル",
    wrapLines: "折り返し",
    unwrapLines: "折り返し解除",
    diagram: "図",
    source: "ソース",
    previewHtml: "HTML をプレビュー",
    diagramLoading: "図を描画中…",
    diagramError: "図の構文エラーのためソースを表示しています",
    downloadSvg: "SVG を保存",
    diagramPreview: "図のプレビュー",
    select: "選択",
    filter: "絞り込み",
    noMatches: "一致する項目がありません",
    noData: "データがありません",
    resizeHint: "ドラッグでサイズ変更、ダブルクリックで元に戻す",
    panelFailed: "この部分の表示で問題が発生しました",
    itemFailed: "この項目を表示できません",
    retry: "再試行",
    copyErrorSummary: "エラー概要をコピー",
    copiedErrorSummary: "概要をコピーしました",
    dismissToast: "通知を閉じる",
    notifications: "通知",
  },
};

let current: PrimitiveLabels = LABELS.zh;
const listeners = new Set<() => void>();

export function setPrimitiveLocale(locale: string): void {
  const next = LABELS[locale as PrimitiveLocale] ?? LABELS.zh;
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

export function getPrimitiveLabels(): PrimitiveLabels {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePrimitiveLabels(): PrimitiveLabels {
  return useSyncExternalStore(subscribe, getPrimitiveLabels, getPrimitiveLabels);
}
