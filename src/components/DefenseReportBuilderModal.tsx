import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  FileDown,
  FileText,
  Film,
  Image as ImageIcon,
  Layers,
  LineChart,
  Plus,
  Table2,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import {
  AnalysisMode,
  Calibration,
  ClipSettings,
  CoordinateAxes,
  GraphConfig,
  Track,
  TriangulationConfig,
} from '../types';
import type { UnifiedFrameMetadata } from '../video/unifiedFrameSource';
import {
  DefenseReportConfig,
  ReportMediaSummary,
  ReportSnapshotItem,
  ReportSnapshotKind,
  ReportSnapshotLayout,
  TelemetryTableMode,
  buildReportNarrativePackage,
  createDefaultDefenseReportConfig,
  getSnapshotKindLabel,
  selectEvenlySpacedFrames,
  selectPhysicalMilestoneFrames,
  selectTelemetryTableRows,
} from '../utils/reportNarrativeBuilder';
import {
  buildDefaultPublicationGraphSnapshots,
  downloadDefenseTechnicalPdf,
} from '../utils/generatePdfReport';
import {
  loadReportConfigDefaults,
  normalizeExternalImageFile,
  saveReportConfigDefaults,
} from '../utils/reportSnapshotUtils';

const CLASSIFICATION_PRESETS = [
  'UNCLASSIFIED // TECHNICAL REPORT',
  'OFFICIAL USE ONLY // TEST DATA',
  'DISTRIBUTION STATEMENT A',
  'RANGE TEST CELL // INTERNAL',
];

const SNAPSHOT_KIND_OPTIONS: Array<{ value: ReportSnapshotKind; label: string }> = [
  { value: 'video-keyframe', label: 'Video Keyframe' },
  { value: 'stereo-pair', label: '3D Stereo Pair' },
  { value: 'trajectory-graph', label: 'Trajectory Graph' },
  { value: 'spatial-3d', label: '3D Spatial Plot' },
  { value: 'fiducial-zoom', label: 'Sub-Pixel Fiducial Zoom' },
  { value: 'external-reference', label: 'Range / CAD Reference' },
];

const SNAPSHOT_LAYOUT_OPTIONS: Array<{ value: ReportSnapshotLayout; label: string }> = [
  { value: 'full-1up', label: 'Full Width (1-up)' },
  { value: 'pair-2up', label: 'Side-by-Side (2-up)' },
  { value: 'grid-2x2', label: 'Contact Sheet (2x2)' },
];

export interface DefenseReportBuilderModalProps {
  isOpen: boolean;
  onClose: () => void;
  experimentTitle: string;
  tracks: Track[];
  activeTrackId: string;
  clip: ClipSettings;
  calibration: Calibration;
  axes: CoordinateAxes;
  analysisMode: AnalysisMode;
  triangulation?: TriangulationConfig;
  graphConfig?: GraphConfig;
  media?: ReportMediaSummary;
  frameMetaCam1?: UnifiedFrameMetadata | null;
  frameMetaCam2?: UnifiedFrameMetadata | null;
  snapshots: ReportSnapshotItem[];
  onAddSnapshots: (items: ReportSnapshotItem[]) => void;
  onUpdateSnapshot: (id: string, patch: Partial<ReportSnapshotItem>) => void;
  onRemoveSnapshot: (id: string) => void;
  onReorderSnapshot: (id: string, direction: 'up' | 'down') => void;
  onClearSnapshots: () => void;
  onApplyLayoutToAllSnapshots: (layout: ReportSnapshotLayout) => void;
  /** Captures the live active video viewport (2D/6DOF or 3D stereo composite) */
  onCaptureCurrentVideo: () => Promise<ReportSnapshotItem | null>;
  /** Extracts an annotated frame at an arbitrary frame index without disrupting playback */
  onExtractFrameAt?: (frameIndex: number) => Promise<string | null>;
  /** Captures active PlotView panel(s) rendered in Publication-Light crisp white theme */
  onCaptureCurrentGraphs?: () => Promise<ReportSnapshotItem[]>;
  /** Captures active 3D trajectory canvas in Publication-Light theme */
  onCapture3DPlot?: () => Promise<ReportSnapshotItem | null>;
  onExportComplete?: (info: { pageCount: number; rowCount: number; snapCount: number }) => void;
}

type BuilderTab = 'info' | 'snapshots' | 'layout';

export const DefenseReportBuilderModal: React.FC<DefenseReportBuilderModalProps> = ({
  isOpen,
  onClose,
  experimentTitle,
  tracks,
  activeTrackId,
  clip,
  calibration,
  axes,
  analysisMode,
  triangulation,
  graphConfig,
  media,
  frameMetaCam1,
  frameMetaCam2,
  snapshots,
  onAddSnapshots,
  onUpdateSnapshot,
  onRemoveSnapshot,
  onReorderSnapshot,
  onClearSnapshots,
  onApplyLayoutToAllSnapshots,
  onCaptureCurrentVideo,
  onExtractFrameAt,
  onCaptureCurrentGraphs,
  onCapture3DPlot,
  onExportComplete,
}) => {
  const [activeTab, setActiveTab] = useState<BuilderTab>('info');
  const [selectedTrackId, setSelectedTrackId] = useState<string>(activeTrackId);
  const [config, setConfig] = useState<DefenseReportConfig>(() => {
    const base = createDefaultDefenseReportConfig(experimentTitle);
    const saved = loadReportConfigDefaults();
    return {
      ...base,
      author: saved.author ?? base.author,
      facility: saved.facility ?? base.facility,
      classification: saved.classification ?? base.classification,
      reviewerName: saved.reviewerName ?? base.reviewerName,
      footerLabel: saved.footerLabel ?? base.footerLabel ?? '',
    };
  });

  // Persist ONLY lightweight text defaults (Author, Facility, Classification, Reviewer, Footer Label) — NEVER snapshots/Base64
  React.useEffect(() => {
    saveReportConfigDefaults({
      author: config.author,
      facility: config.facility,
      classification: config.classification,
      reviewerName: config.reviewerName,
      footerLabel: config.footerLabel,
    });
  }, [
    config.author,
    config.facility,
    config.classification,
    config.reviewerName,
    config.footerLabel,
  ]);
  const [batchMode, setBatchMode] = useState<'milestones' | 'evenly-spaced'>('milestones');
  const [batchCount, setBatchCount] = useState<number>(6);
  const [isExtracting, setIsExtracting] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Sync selected track if active track changes while modal is closed/opened
  React.useEffect(() => {
    if (isOpen) {
      const exists = tracks.some((t) => t.id === selectedTrackId);
      if (!exists && activeTrackId) {
        setSelectedTrackId(activeTrackId);
      } else if (!selectedTrackId && tracks[0]) {
        setSelectedTrackId(tracks[0].id);
      }
      setErrorMessage('');
      setStatusMessage('');
    }
  }, [isOpen, activeTrackId, tracks, selectedTrackId]);

  const activeTrack = useMemo(() => {
    return (
      tracks.find((t) => t.id === selectedTrackId) ||
      tracks.find((t) => t.id === activeTrackId) ||
      tracks[0] || {
        id: 'empty',
        name: 'Mass A',
        color: '#2563EB',
        mass: 1.0,
        steps: [],
        visible: true,
      }
    );
  }, [tracks, selectedTrackId, activeTrackId]);

  const liveNarrative = useMemo(() => {
    return buildReportNarrativePackage({
      track: activeTrack,
      clip,
      calibration,
      axes,
      analysisMode,
      triangulation,
      graphConfig,
      media,
      frameMetaCam1,
      frameMetaCam2,
    });
  }, [
    activeTrack,
    clip,
    calibration,
    axes,
    analysisMode,
    triangulation,
    graphConfig,
    media,
    frameMetaCam1,
    frameMetaCam2,
  ]);

  const selectedRowsPreview = useMemo(() => {
    return selectTelemetryTableRows({
      steps: activeTrack.steps || [],
      mode: config.tableMode,
      sampleStride: config.tableSampleStride,
      errorReport: liveNarrative.errorReport,
      analysisMode,
    });
  }, [activeTrack.steps, config.tableMode, config.tableSampleStride, liveNarrative.errorReport, analysisMode]);

  const includedSnapshots = useMemo(
    () => snapshots.filter((s) => s.included && Boolean(s.dataUrl)),
    [snapshots]
  );

  const estimatedPages = useMemo(() => {
    let pages = config.includeDedicatedCoverPage ? 2 : 1;
    // Narrative sections 1–4 typically occupy ~2 pages
    if (config.sections.section2TestConfiguration || config.sections.section3CalibrationErrorBudget) {
      pages += 1;
    }
    if (config.sections.section4KinematicAnalysis) {
      pages += 1;
    }
    if (config.sections.section5VisualSnapshots && includedSnapshots.length > 0) {
      const visualCount = includedSnapshots.filter(
        (s) => s.kind !== 'trajectory-graph' && s.kind !== 'spatial-3d'
      ).length;
      const perPage =
        config.defaultSnapshotLayout === 'full-1up'
          ? 2
          : config.defaultSnapshotLayout === 'grid-2x2'
          ? 4
          : 2;
      pages += Math.ceil(visualCount / perPage);
    }
    if (config.sections.section6TelemetryTable && selectedRowsPreview.length > 0) {
      pages += Math.max(1, Math.ceil(selectedRowsPreview.length / 34));
    }
    return Math.max(1, pages);
  }, [config, includedSnapshots, selectedRowsPreview.length]);

  if (!isOpen) return null;

  const updateSection = (
    key: keyof DefenseReportConfig['sections'],
    checked: boolean
  ) => {
    setConfig((prev) => ({
      ...prev,
      sections: { ...prev.sections, [key]: checked },
    }));
  };

  /**
   * Extracts physical milestone frames (Safeguard #2: deduplicated + single-frame fallback)
   * or N evenly spaced frames via the active video viewport's offscreen extractor.
   */
  const extractKeyframesInternal = async (
    mode: 'milestones' | 'evenly-spaced',
    count: number,
    layoutOverride?: ReportSnapshotLayout
  ): Promise<ReportSnapshotItem[]> => {
    const fps = Math.max(0.001, clip.fps || 30);
    const totalFrames = Math.max(
      1,
      clip.totalFrames ||
        (clip.endFrame !== undefined ? clip.endFrame - clip.startFrame + 1 : 1)
    );

    const targets =
      mode === 'milestones'
        ? selectPhysicalMilestoneFrames({
            steps: activeTrack.steps || [],
            clipStartFrame: clip.startFrame || 0,
            clipEndFrame: clip.endFrame ?? Math.max(0, totalFrames - 1),
            totalFrames,
            fps,
            errorReport: liveNarrative.errorReport,
            analysisMode,
          })
        : selectEvenlySpacedFrames({
            steps: activeTrack.steps || [],
            clipStartFrame: clip.startFrame || 0,
            clipEndFrame: clip.endFrame ?? Math.max(0, totalFrames - 1),
            totalFrames,
            fps,
            count,
          });

    const extracted: ReportSnapshotItem[] = [];
    const targetLayout = layoutOverride || config.defaultSnapshotLayout;
    const snapKind: ReportSnapshotKind =
      analysisMode === '3D' ? 'stereo-pair' : 'video-keyframe';

    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      setStatusMessage(`Extracting keyframe ${i + 1} of ${targets.length} (Frame ${t.frame})...`);
      let dataUrl: string | null = null;
      if (onExtractFrameAt) {
        try {
          dataUrl = await onExtractFrameAt(t.frame);
        } catch {
          dataUrl = null;
        }
      }
      if (!dataUrl && i === 0) {
        // Fallback to live viewport capture if offscreen extraction unavailable
        const live = await onCaptureCurrentVideo();
        if (live?.dataUrl) {
          extracted.push({
            ...live,
            id: `batch-${Date.now()}-${i}-${t.frame}`,
            title: `${t.label} (Frame ${t.frame})`,
            caption: t.reason,
            frameIndex: t.frame,
            timestampSec: t.timestampSec,
            layout: targetLayout,
            included: true,
          });
          continue;
        }
      }
      if (dataUrl) {
        extracted.push({
          id: `batch-${Date.now()}-${i}-${t.frame}`,
          dataUrl,
          mimeType: dataUrl.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
          kind: snapKind,
          title: `${t.label} (Frame ${t.frame})`,
          caption: t.reason,
          frameIndex: t.frame,
          timestampSec: t.timestampSec,
          included: true,
          layout: targetLayout,
        });
      }
    }

    return extracted;
  };

  const handleBatchExtractClick = async () => {
    setErrorMessage('');
    setIsExtracting(true);
    try {
      const items = await extractKeyframesInternal(batchMode, batchCount);
      if (items.length === 0) {
        setErrorMessage(
          'No video frames could be extracted. Load a video or capture the current viewport directly.'
        );
      } else {
        onAddSnapshots(items);
        setStatusMessage(`Added ${items.length} extracted ${items.length === 1 ? 'keyframe' : 'keyframes'} to report queue.`);
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to extract keyframes from active viewport.'
      );
    } finally {
      setIsExtracting(false);
    }
  };

  const handleCaptureVideoClick = async () => {
    setErrorMessage('');
    setStatusMessage('Capturing active viewport frame...');
    try {
      const snap = await onCaptureCurrentVideo();
      if (snap) {
        onAddSnapshots([{ ...snap, layout: config.defaultSnapshotLayout }]);
        setStatusMessage(`Captured "${snap.title}" into report queue.`);
      } else {
        setErrorMessage('Active video viewport is empty or not yet rendered.');
      }
    } catch {
      setErrorMessage('Could not capture active video viewport.');
    }
  };

  const handleCaptureGraphsClick = async () => {
    setErrorMessage('');
    setStatusMessage('Rendering Publication-Light graphs...');
    try {
      let graphSnaps: ReportSnapshotItem[] = [];
      if (onCaptureCurrentGraphs) {
        graphSnaps = await onCaptureCurrentGraphs();
      }
      if (graphSnaps.length === 0) {
        graphSnaps = buildDefaultPublicationGraphSnapshots({
          track: activeTrack,
          clip,
          calibration,
          axes,
          analysisMode,
          triangulation,
          graphConfig,
        });
      }
      if (graphSnaps.length > 0) {
        onAddSnapshots(graphSnaps);
        setStatusMessage(`Added ${graphSnaps.length} Publication-Light graph snapshot(s).`);
      } else {
        setErrorMessage('Track requires at least 2 recorded frames to generate trajectory plots.');
      }
    } catch {
      setErrorMessage('Failed to render Publication-Light graphs.');
    }
  };

  const handleCapture3DClick = async () => {
    setErrorMessage('');
    setStatusMessage('Capturing 3D spatial trajectory plot...');
    try {
      const snap = onCapture3DPlot ? await onCapture3DPlot() : null;
      if (snap) {
        onAddSnapshots([snap]);
        setStatusMessage(`Captured 3D plot "${snap.title}".`);
      } else {
        const fallback = buildDefaultPublicationGraphSnapshots({
          track: activeTrack,
          clip,
          calibration,
          axes,
          analysisMode: '3D',
          triangulation,
          graphConfig,
        }).find((s) => s.kind === 'spatial-3d');
        if (fallback) {
          onAddSnapshots([fallback]);
          setStatusMessage('Added Publication-Light 3D spatial trajectory plot.');
        } else {
          setErrorMessage('No 3D trajectory points available to plot.');
        }
      }
    } catch {
      setErrorMessage('Failed to capture 3D spatial plot.');
    }
  };

  const handleExternalFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setErrorMessage('');
    setStatusMessage('Normalizing attached external image(s)...');

    const fileList: File[] = Array.from(files);
    const promises = fileList.map(async (file): Promise<ReportSnapshotItem | null> => {
      const normalized = await normalizeExternalImageFile(file, 1600, 0.9);
      if (!normalized) return null;
      const cleanName = file.name.replace(/\.[^.]+$/, '');
      return {
        id: `ext-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        dataUrl: normalized.dataUrl,
        mimeType: normalized.mimeType,
        width: normalized.width,
        height: normalized.height,
        kind: 'external-reference',
        title: cleanName || 'Range Reference Image',
        caption: `Attached external reference image (${file.name}).`,
        included: true,
        layout: config.defaultSnapshotLayout,
      };
    });

    Promise.all(promises).then((results) => {
      const valid = results.filter((r): r is ReportSnapshotItem => r !== null);
      if (valid.length > 0) {
        onAddSnapshots(valid);
        setStatusMessage(`Normalized & attached ${valid.length} external image(s) to report queue.`);
      } else {
        setErrorMessage('Could not decode selected file(s). Please attach valid image files (PNG, JPG, WebP).');
      }
    });

    e.target.value = '';
  };

  /**
   * 1-Click Quick Export (Option 1 Confirmed Defaults):
   * Uses curated snapshots if already present, OR automatically extracts 4 deduplicated
   * physical milestones (1 snap fallback if single-frame media) + Publication-Light graphs
   * + 25-row extrema-marked summary table, then downloads immediately.
   */
  const handleQuickExportNow = async () => {
    setErrorMessage('');
    setIsExporting(true);
    try {
      let workingSnapshots = [...snapshots];
      const hasVisualSnaps = workingSnapshots.some(
        (s) => s.included && s.kind !== 'trajectory-graph' && s.kind !== 'spatial-3d'
      );

      if (!hasVisualSnaps) {
        const autoMilestones = await extractKeyframesInternal('milestones', 4, 'pair-2up');
        if (autoMilestones.length > 0) {
          workingSnapshots = [...workingSnapshots, ...autoMilestones];
          onAddSnapshots(autoMilestones);
        }
      }

      setStatusMessage('Rendering Publication-Light graphs & compiling official PDF...');
      let autoGraphs: ReportSnapshotItem[] = [];
      const hasCuratedGraphs = workingSnapshots.some(
        (s) => s.included && (s.kind === 'trajectory-graph' || s.kind === 'spatial-3d')
      );
      if (!hasCuratedGraphs) {
        if (onCaptureCurrentGraphs) {
          autoGraphs = await onCaptureCurrentGraphs();
        }
        if (autoGraphs.length === 0) {
          autoGraphs = buildDefaultPublicationGraphSnapshots({
            track: activeTrack,
            clip,
            calibration,
            axes,
            analysisMode,
            triangulation,
            graphConfig,
          });
        }
      }

      const result = await downloadDefenseTechnicalPdf({
        config,
        track: activeTrack,
        allTracks: tracks,
        clip,
        calibration,
        axes,
        analysisMode,
        triangulation,
        graphConfig,
        media,
        frameMetaCam1,
        frameMetaCam2,
        snapshots: workingSnapshots,
        autoGraphSnapshots: autoGraphs,
      });

      setStatusMessage(
        `Exported ${result.pageCount}-page official technical PDF (${result.selectedRowCount} telemetry rows, ${result.includedSnapshotCount} snapshots).`
      );
      onExportComplete?.({
        pageCount: result.pageCount,
        rowCount: result.selectedRowCount,
        snapCount: result.includedSnapshotCount,
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'PDF export failed due to an unexpected error.'
      );
    } finally {
      setIsExporting(false);
    }
  };

  /**
   * Standard configured export honoring exact user curation in Tabs 1–3.
   */
  const handleConfiguredExport = async () => {
    setErrorMessage('');
    setIsExporting(true);
    try {
      setStatusMessage('Building official Word-style technical PDF...');
      const hasCuratedGraphs = includedSnapshots.some(
        (s) => s.kind === 'trajectory-graph' || s.kind === 'spatial-3d'
      );
      let autoGraphs: ReportSnapshotItem[] = [];
      if (!hasCuratedGraphs && config.sections.section4KinematicAnalysis) {
        if (onCaptureCurrentGraphs) {
          autoGraphs = await onCaptureCurrentGraphs();
        }
        if (autoGraphs.length === 0) {
          autoGraphs = buildDefaultPublicationGraphSnapshots({
            track: activeTrack,
            clip,
            calibration,
            axes,
            analysisMode,
            triangulation,
            graphConfig,
          });
        }
      }

      const result = await downloadDefenseTechnicalPdf({
        config,
        track: activeTrack,
        allTracks: tracks,
        clip,
        calibration,
        axes,
        analysisMode,
        triangulation,
        graphConfig,
        media,
        frameMetaCam1,
        frameMetaCam2,
        snapshots,
        autoGraphSnapshots: autoGraphs,
      });

      setStatusMessage(
        `Exported ${result.pageCount}-page official technical PDF (${result.selectedRowCount} telemetry rows).`
      );
      onExportComplete?.({
        pageCount: result.pageCount,
        rowCount: result.selectedRowCount,
        snapCount: result.includedSnapshotCount,
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'PDF export failed due to an unexpected error.'
      );
    } finally {
      setIsExporting(false);
    }
  };

  const errRep = liveNarrative.errorReport;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Defense Technical Report Builder"
    >
      <div className="flex max-h-[90vh] w-full max-w-5xl flex-col border border-slate-300 bg-white text-slate-900 shadow-2xl">
        {/* Top Workstation Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-300 bg-slate-50 px-5 py-3">
          <div className="flex items-center gap-3">
            <FileText className="h-5 w-5 text-blue-700" />
            <div>
              <div className="flex items-center gap-2.5">
                <h2 className="text-sm font-bold tracking-tight text-slate-900">
                  Official Technical Report Builder
                </h2>
                <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  {analysisMode === '6DOF'
                    ? 'MONOCULAR 6-DOF'
                    : analysisMode === '3D'
                    ? '3D STEREO DLT'
                    : '2D PLANAR'}{' '}
                  · A4 WORD STANDARD
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-slate-600">
                <span>
                  Verdict:{' '}
                  <strong className="text-slate-900">
                    Grade {errRep.metrologyGrade} ({errRep.metrologyGradeLabel})
                  </strong>
                </span>
                <span>·</span>
                <span>Accuracy {errRep.overallAccuracyPct.toFixed(2)}%</span>
                <span>·</span>
                <span>RMS Err {errRep.rmsErrorPct.toFixed(2)}%</span>
                <span>·</span>
                <span>{activeTrack.steps.length} tracked frames</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {tracks.length > 0 && (
              <div className="flex items-center gap-1.5">
                <label
                  htmlFor="report-track-select"
                  className="text-[11px] font-medium uppercase tracking-wide text-slate-500"
                >
                  Track
                </label>
                <select
                  id="report-track-select"
                  value={activeTrack.id}
                  onChange={(e) => setSelectedTrackId(e.target.value)}
                  className="h-8 border border-slate-300 bg-white px-2 text-xs font-medium text-slate-900 focus:border-blue-600 focus:outline-none"
                >
                  {tracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.steps.length} pts)
                    </option>
                  ))}
                </select>
              </div>
            )}

            <button
              type="button"
              onClick={handleQuickExportNow}
              disabled={isExporting || isExtracting}
              title="Immediately export an Official Word-Style PDF with 4 automatic physical milestones, Publication-Light graphs, and 25 extrema-marked telemetry rows"
              className="inline-flex h-8 items-center gap-1.5 border border-blue-700 bg-blue-600 px-3 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Zap className="h-3.5 w-3.5" />
              {isExporting ? 'Exporting...' : 'Quick Export Now'}
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close Report Builder"
              className="inline-flex h-8 w-8 items-center justify-center border border-slate-300 bg-white text-slate-600 hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 3-Tab Strip */}
        <div className="flex border-b border-slate-300 bg-slate-100 px-5">
          <button
            type="button"
            onClick={() => setActiveTab('info')}
            className={`flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-semibold transition-colors ${
              activeTab === 'info'
                ? 'border-blue-600 bg-white text-blue-700'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            <FileText className="h-3.5 w-3.5" />
            1. Document Info &amp; Sections
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('snapshots')}
            className={`flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-semibold transition-colors ${
              activeTab === 'snapshots'
                ? 'border-blue-600 bg-white text-blue-700'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            <ImageIcon className="h-3.5 w-3.5" />
            2. Snapshots &amp; Figures
            <span className="font-mono text-[11px] tabular-nums text-slate-500">
              ({includedSnapshots.length}/{snapshots.length})
            </span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('layout')}
            className={`flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-semibold transition-colors ${
              activeTab === 'layout'
                ? 'border-blue-600 bg-white text-blue-700'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            <Table2 className="h-3.5 w-3.5" />
            3. Table &amp; Layout
          </button>
        </div>

        {/* Scrollable Tab Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {/* ===============================================================
              TAB 1: DOCUMENT INFO & SECTIONS
             =============================================================== */}
          {activeTab === 'info' && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              {/* Metadata Form (7 cols) */}
              <div className="space-y-3 lg:col-span-7">
                <div className="border-b border-slate-200 pb-1 text-xs font-bold uppercase tracking-wider text-slate-700">
                  Document Control Header
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    Document Title
                  </label>
                  <input
                    type="text"
                    value={config.documentTitle}
                    onChange={(e) =>
                      setConfig((p) => ({ ...p, documentTitle: e.target.value }))
                    }
                    className="h-8 w-full border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Test / Run ID
                    </label>
                    <input
                      type="text"
                      value={config.testId}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, testId: e.target.value }))
                      }
                      className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Revision &amp; Test Date
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={config.revision}
                        onChange={(e) =>
                          setConfig((p) => ({ ...p, revision: e.target.value }))
                        }
                        className="h-8 w-full border border-slate-300 bg-white px-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                      <input
                        type="date"
                        value={config.testDate}
                        onChange={(e) =>
                          setConfig((p) => ({ ...p, testDate: e.target.value }))
                        }
                        className="h-8 w-full border border-slate-300 bg-white px-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Classification / Marking
                    </label>
                    <input
                      type="text"
                      value={config.classification}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, classification: e.target.value }))
                      }
                      className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {CLASSIFICATION_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() =>
                            setConfig((p) => ({ ...p, classification: preset }))
                          }
                          className="border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 hover:border-slate-400 hover:text-slate-900"
                        >
                          {preset.split(' // ')[0]}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Test Facility / Range
                    </label>
                    <input
                      type="text"
                      value={config.facility}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, facility: e.target.value }))
                      }
                      className="h-8 w-full border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Prepared By (Analyst)
                    </label>
                    <input
                      type="text"
                      value={config.author}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, author: e.target.value }))
                      }
                      className="h-8 w-full border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Reviewed By (Range Safety Officer)
                    </label>
                    <input
                      type="text"
                      value={config.reviewerName}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, reviewerName: e.target.value }))
                      }
                      className="h-8 w-full border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    Running Footer Label (Optional)
                  </label>
                  <input
                    type="text"
                    value={config.footerLabel ?? ''}
                    onChange={(e) =>
                      setConfig((p) => ({ ...p, footerLabel: e.target.value }))
                    }
                    placeholder="Optional organization / range label (leave blank for 'Test ID: ... | Generated: YYYY-MM-DD HH:MM')"
                    className="h-8 w-full border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    Range Engineer / Analyst Notes (Appended to Section 1.1)
                  </label>
                  <textarea
                    rows={3}
                    value={config.analystNotes}
                    onChange={(e) =>
                      setConfig((p) => ({ ...p, analystNotes: e.target.value }))
                    }
                    placeholder="Optional test observations, wind/ambient notes, optical anomaly remarks, or store release conditions..."
                    className="w-full border border-slate-300 bg-white p-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>
              </div>

              {/* First Page Mode & Section Toggles (5 cols) */}
              <div className="space-y-4 lg:col-span-5">
                <div>
                  <div className="mb-2 border-b border-slate-200 pb-1 text-xs font-bold uppercase tracking-wider text-slate-700">
                    First Page Structure
                  </div>
                  <div className="space-y-2">
                    <label className="flex cursor-pointer items-start gap-2.5 border border-slate-300 bg-slate-50 p-2.5 hover:border-blue-500">
                      <input
                        type="radio"
                        name="coverStyle"
                        checked={!config.includeDedicatedCoverPage}
                        onChange={() =>
                          setConfig((p) => ({ ...p, includeDedicatedCoverPage: false }))
                        }
                        className="mt-0.5"
                      />
                      <div>
                        <div className="text-xs font-semibold text-slate-900">
                          Compact Title Block on Page 1 (Default)
                        </div>
                        <div className="text-[11px] text-slate-600">
                          Official Word header + 4-column document control grid followed immediately by Section 1.0 on pure white paper.
                        </div>
                      </div>
                    </label>
                    <label className="flex cursor-pointer items-start gap-2.5 border border-slate-300 bg-white p-2.5 hover:border-blue-500">
                      <input
                        type="radio"
                        name="coverStyle"
                        checked={config.includeDedicatedCoverPage}
                        onChange={() =>
                          setConfig((p) => ({ ...p, includeDedicatedCoverPage: true }))
                        }
                        className="mt-0.5"
                      />
                      <div>
                        <div className="text-xs font-semibold text-slate-900">
                          Dedicated Full-Page Cover Sheet
                        </div>
                        <div className="text-[11px] text-slate-600">
                          Standalone formal white-paper title page with certification summary before Section 1.0 starts on Page 2.
                        </div>
                      </div>
                    </label>
                  </div>
                </div>

                <div>
                  <div className="mb-2 border-b border-slate-200 pb-1 text-xs font-bold uppercase tracking-wider text-slate-700">
                    Included Report Sections
                  </div>
                  <div className="space-y-1.5 border border-slate-200 bg-slate-50/70 p-3 text-xs">
                    {[
                      {
                        key: 'section1ExecutiveSummary' as const,
                        label: '1.0 Executive Summary & Metrology Verdict',
                      },
                      {
                        key: 'section2TestConfiguration' as const,
                        label: '2.0 Test Configuration, Media & IRIG-B Timing',
                      },
                      {
                        key: 'section3CalibrationErrorBudget' as const,
                        label: '3.0 Calibration & RSS Uncertainty Error Budget',
                      },
                      {
                        key: 'section4KinematicAnalysis' as const,
                        label: '4.0 Kinematic Analysis & Publication-Light Plots',
                      },
                      {
                        key: 'section5VisualSnapshots' as const,
                        label: '5.0 Visual Evidence & Annotated Frame Snapshots',
                      },
                      {
                        key: 'section6TelemetryTable' as const,
                        label: '6.0 Certified Telemetry Data Tabulation',
                      },
                      {
                        key: 'section7SignOffBlock' as const,
                        label: '7.0 Formal Approval & Range Sign-Off Block',
                      },
                    ].map((sec) => (
                      <label
                        key={sec.key}
                        className="flex cursor-pointer items-center gap-2 py-0.5 text-slate-800"
                      >
                        <input
                          type="checkbox"
                          checked={config.sections[sec.key]}
                          onChange={(e) => updateSection(sec.key, e.target.checked)}
                        />
                        <span>{sec.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ===============================================================
              TAB 2: SNAPSHOTS & FIGURES
             =============================================================== */}
          {activeTab === 'snapshots' && (
            <div className="space-y-4">
              {/* Batch Keyframe Extractor Bar */}
              <div className="border border-slate-300 bg-slate-50 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                      <Film className="h-3.5 w-3.5 text-blue-700" />
                      Batch Keyframe Extractor (Zero-Disturbance Offscreen Capture)
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-600">
                      Extract deduplicated physical milestones or an evenly spaced frame sequence with active trajectory overlays.
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={batchMode}
                      onChange={(e) =>
                        setBatchMode(e.target.value as 'milestones' | 'evenly-spaced')
                      }
                      className="h-8 border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    >
                      <option value="milestones">
                        4 Automatic Physical Milestones (Deduplicated)
                      </option>
                      <option value="evenly-spaced">
                        Evenly Spaced Frame Sequence (1-24)
                      </option>
                    </select>

                    {batchMode === 'evenly-spaced' && (
                      <div className="flex items-center gap-1.5">
                        <label className="text-[11px] font-medium text-slate-600">
                          Count
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={24}
                          value={batchCount}
                          onChange={(e) =>
                            setBatchCount(
                              Math.max(1, Math.min(24, Number(e.target.value) || 1))
                            )
                          }
                          className="h-8 w-14 border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
                        />
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={handleBatchExtractClick}
                      disabled={isExtracting || isExporting}
                      className="inline-flex h-8 items-center gap-1.5 border border-slate-700 bg-slate-800 px-3 text-xs font-semibold text-white hover:bg-slate-900 disabled:opacity-50"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {isExtracting ? 'Extracting...' : 'Extract Keyframes'}
                    </button>
                  </div>
                </div>
              </div>

              {/* Manual Capture & Upload Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCaptureVideoClick}
                    className="inline-flex h-8 items-center gap-1.5 border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-800 hover:border-blue-500 hover:bg-blue-50/40"
                  >
                    <Camera className="h-3.5 w-3.5 text-blue-700" />
                    + Capture Active Video
                  </button>
                  <button
                    type="button"
                    onClick={handleCaptureGraphsClick}
                    className="inline-flex h-8 items-center gap-1.5 border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-800 hover:border-blue-500 hover:bg-blue-50/40"
                  >
                    <LineChart className="h-3.5 w-3.5 text-blue-700" />
                    + Capture Graphs (Light)
                  </button>
                  {(analysisMode === '3D' || analysisMode === '6DOF') && (
                    <button
                      type="button"
                      onClick={handleCapture3DClick}
                      className="inline-flex h-8 items-center gap-1.5 border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-800 hover:border-blue-500 hover:bg-blue-50/40"
                    >
                      <Layers className="h-3.5 w-3.5 text-blue-700" />
                      + Capture 3D Plot
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex h-8 items-center gap-1.5 border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-800 hover:border-blue-500 hover:bg-blue-50/40"
                  >
                    <Upload className="h-3.5 w-3.5 text-slate-700" />
                    + Attach External PNG/JPG
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={handleExternalFileChange}
                    className="hidden"
                  />
                </div>

                {snapshots.length > 0 && (
                  <button
                    type="button"
                    onClick={onClearSnapshots}
                    className="inline-flex h-8 items-center gap-1 border border-red-200 bg-white px-2.5 text-xs font-medium text-red-700 hover:bg-red-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Clear All Snaps ({snapshots.length})
                  </button>
                )}
              </div>

              {/* Snapshot Queue Cards */}
              {snapshots.length === 0 ? (
                <div className="border border-dashed border-slate-300 bg-slate-50/60 px-6 py-8 text-center">
                  <div className="text-xs font-semibold text-slate-800">
                    No Snapshots Queued Yet
                  </div>
                  <p className="mx-auto mt-1 max-w-lg text-[11px] text-slate-600">
                    Use <strong>Extract Keyframes</strong> above, click <strong>+ Snap</strong> in any video, loupe, or graph viewport (or press <span className="font-mono font-semibold">Ctrl+Shift+S</span>), or click <strong>Quick Export Now</strong> to automatically capture 4 deduplicated physical milestones plus Publication-Light graphs.
                  </p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {snapshots.map((snap, idx) => (
                    <div
                      key={snap.id}
                      className={`grid grid-cols-1 gap-3 border p-2.5 sm:grid-cols-12 ${
                        snap.included
                          ? 'border-slate-300 bg-white'
                          : 'border-slate-200 bg-slate-50 opacity-65'
                      }`}
                    >
                      {/* Thumbnail & Include toggle */}
                      <div className="flex items-start gap-2.5 sm:col-span-3">
                        <input
                          type="checkbox"
                          checked={snap.included}
                          onChange={(e) =>
                            onUpdateSnapshot(snap.id, { included: e.target.checked })
                          }
                          title="Include figure in PDF"
                          className="mt-1"
                        />
                        <div className="h-24 w-full overflow-hidden border border-slate-300 bg-white">
                          <img
                            src={snap.dataUrl}
                            alt={snap.title}
                            className="h-full w-full object-contain"
                          />
                        </div>
                      </div>

                      {/* Metadata & Editable Caption */}
                      <div className="space-y-2 sm:col-span-7">
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <input
                            type="text"
                            value={snap.title}
                            onChange={(e) =>
                              onUpdateSnapshot(snap.id, { title: e.target.value })
                            }
                            placeholder="Figure Title"
                            className="h-7 border border-slate-300 bg-white px-2 text-xs font-semibold text-slate-900 focus:border-blue-600 focus:outline-none"
                          />
                          <div className="grid grid-cols-2 gap-1.5">
                            <select
                              value={snap.kind}
                              onChange={(e) =>
                                onUpdateSnapshot(snap.id, {
                                  kind: e.target.value as ReportSnapshotKind,
                                })
                              }
                              className="h-7 border border-slate-300 bg-white px-1.5 text-[11px] text-slate-800 focus:border-blue-600 focus:outline-none"
                            >
                              {SNAPSHOT_KIND_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                            <select
                              value={snap.layout}
                              onChange={(e) =>
                                onUpdateSnapshot(snap.id, {
                                  layout: e.target.value as ReportSnapshotLayout,
                                })
                              }
                              className="h-7 border border-slate-300 bg-white px-1.5 text-[11px] text-slate-800 focus:border-blue-600 focus:outline-none"
                            >
                              {SNAPSHOT_LAYOUT_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <input
                          type="text"
                          value={snap.caption}
                          onChange={(e) =>
                            onUpdateSnapshot(snap.id, { caption: e.target.value })
                          }
                          placeholder="Analyst commentary / figure caption..."
                          className="h-7 w-full border border-slate-300 bg-white px-2 text-[11px] text-slate-700 focus:border-blue-600 focus:outline-none"
                        />

                        <div className="font-mono text-[10px] tabular-nums text-slate-500">
                          #{idx + 1} · {getSnapshotKindLabel(snap.kind)}
                          {snap.frameIndex !== undefined ? ` · Frame ${snap.frameIndex}` : ''}
                          {snap.timestampSec !== undefined
                            ? ` · t = ${snap.timestampSec.toFixed(4)} s`
                            : ''}
                        </div>
                      </div>

                      {/* Reorder & Delete */}
                      <div className="flex items-center justify-end gap-1 sm:col-span-2 sm:flex-col sm:items-end sm:justify-start">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => onReorderSnapshot(snap.id, 'up')}
                            disabled={idx === 0}
                            title="Move Up"
                            className="inline-flex h-7 w-7 items-center justify-center border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-35"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onReorderSnapshot(snap.id, 'down')}
                            disabled={idx === snapshots.length - 1}
                            title="Move Down"
                            className="inline-flex h-7 w-7 items-center justify-center border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-35"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onRemoveSnapshot(snap.id)}
                            title="Remove Snapshot"
                            className="inline-flex h-7 w-7 items-center justify-center border border-red-200 bg-white text-red-600 hover:bg-red-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ===============================================================
              TAB 3: TABLE & LAYOUT
             =============================================================== */}
          {activeTab === 'layout' && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-7">
                <div>
                  <div className="mb-2 border-b border-slate-200 pb-1 text-xs font-bold uppercase tracking-wider text-slate-700">
                    Section 6.0 Certified Telemetry Row Density
                  </div>
                  <div className="space-y-2">
                    {[
                      {
                        mode: 'summary-25' as TelemetryTableMode,
                        title: '25 Key Summary Rows [Extrema Marked] (Default)',
                        desc: 'Evenly sampled across the run with guaranteed inclusion of exact [START], [PEAK], [MIN CLR] (6-DOF), [MAX ERR], and [END] rows.',
                      },
                      {
                        mode: 'every-n' as TelemetryTableMode,
                        title: 'Sampled Every N Frames',
                        desc: 'Fixed frame interval sampling plus exact start and end rows.',
                      },
                      {
                        mode: 'complete' as TelemetryTableMode,
                        title: `Complete Dataset — All ${activeTrack.steps.length} Frames`,
                        desc: 'Exports every recorded frame with automatic multi-page pagination and repeating column headers.',
                      },
                    ].map((opt) => (
                      <label
                        key={opt.mode}
                        className={`flex cursor-pointer items-start gap-2.5 border p-3 ${
                          config.tableMode === opt.mode
                            ? 'border-blue-600 bg-blue-50/40'
                            : 'border-slate-300 bg-white hover:border-slate-400'
                        }`}
                      >
                        <input
                          type="radio"
                          name="tableMode"
                          checked={config.tableMode === opt.mode}
                          onChange={() =>
                            setConfig((p) => ({ ...p, tableMode: opt.mode }))
                          }
                          className="mt-0.5"
                        />
                        <div className="flex-1">
                          <div className="text-xs font-semibold text-slate-900">
                            {opt.title}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-600">
                            {opt.desc}
                          </div>
                          {opt.mode === 'every-n' && config.tableMode === 'every-n' && (
                            <div className="mt-2 flex items-center gap-2">
                              <span className="text-[11px] font-medium text-slate-700">
                                Sample every
                              </span>
                              <input
                                type="number"
                                min={1}
                                max={Math.max(1, activeTrack.steps.length)}
                                value={config.tableSampleStride}
                                onChange={(e) =>
                                  setConfig((p) => ({
                                    ...p,
                                    tableSampleStride: Math.max(
                                      1,
                                      Number(e.target.value) || 1
                                    ),
                                  }))
                                }
                                className="h-7 w-16 border border-slate-300 bg-white px-2 font-mono text-xs tabular-nums text-slate-900"
                              />
                              <span className="text-[11px] text-slate-600">frames</span>
                            </div>
                          )}
                        </div>
                      </label>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="mb-2 border-b border-slate-200 pb-1 text-xs font-bold uppercase tracking-wider text-slate-700">
                    Default Visual Snapshot Placement
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {SNAPSHOT_LAYOUT_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          setConfig((p) => ({
                            ...p,
                            defaultSnapshotLayout: opt.value,
                          }))
                        }
                        className={`h-8 border px-3 text-xs font-medium ${
                          config.defaultSnapshotLayout === opt.value
                            ? 'border-blue-600 bg-blue-50 text-blue-800'
                            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                    {snapshots.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          onApplyLayoutToAllSnapshots(config.defaultSnapshotLayout);
                          setStatusMessage(
                            `Applied ${config.defaultSnapshotLayout} layout to all ${snapshots.length} queued snapshots.`
                          );
                        }}
                        className="h-8 border border-slate-400 bg-slate-100 px-3 text-xs font-semibold text-slate-800 hover:bg-slate-200"
                      >
                        Apply to All Queued
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Right Column: Official Specification Summary */}
              <div className="lg:col-span-5">
                <div className="border border-slate-300 bg-slate-50 p-4">
                  <div className="border-b border-slate-300 pb-2 text-xs font-bold uppercase tracking-wider text-slate-800">
                    Publication Specification Preview
                  </div>
                  <dl className="mt-3 space-y-2 text-xs">
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Page Standard</dt>
                      <dd className="font-mono font-semibold text-slate-900">
                        A4 Portrait (72 pt margins)
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Document Theme</dt>
                      <dd className="font-mono font-semibold text-slate-900">
                        Pure White Word / Arial-Helvetica
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">First Page Mode</dt>
                      <dd className="font-mono font-semibold text-slate-900">
                        {config.includeDedicatedCoverPage
                          ? 'Dedicated Full Cover'
                          : 'Compact Page 1 Block'}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Queued Figures Included</dt>
                      <dd className="font-mono font-semibold tabular-nums text-slate-900">
                        {includedSnapshots.length}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Section 6.0 Table Rows</dt>
                      <dd className="font-mono font-semibold tabular-nums text-slate-900">
                        {selectedRowsPreview.length} / {activeTrack.steps.length}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">Estimated Pages</dt>
                      <dd className="font-mono font-semibold tabular-nums text-blue-700">
                        ~{estimatedPages} pages
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">WinAnsi Compliance</dt>
                      <dd className="font-mono font-semibold text-slate-900">
                        Strict ASCII Sanitized
                      </dd>
                    </div>
                  </dl>

                  {selectedRowsPreview.some((r) => r.markers.length > 0) && (
                    <div className="mt-3 border-t border-slate-200 pt-2.5 text-[11px] text-slate-600">
                      <span className="font-semibold text-slate-800">
                        Guaranteed Extrema Rows Locked:
                      </span>{' '}
                      <span className="font-mono text-[10px]">
                        {selectedRowsPreview
                          .filter((r) => r.markers.length > 0)
                          .map((r) => `F${r.step.frame} [${r.markers.join(',')}]`)
                          .join(' · ')}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Bottom Footer Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-300 bg-slate-50 px-5 py-3">
          <div className="min-h-[18px] text-xs">
            {errorMessage ? (
              <span className="font-medium text-red-700">{errorMessage}</span>
            ) : statusMessage ? (
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-700">
                <Check className="h-3.5 w-3.5 text-emerald-700" />
                {statusMessage}
              </span>
            ) : (
              <span className="font-mono text-[11px] text-slate-500">
                Pure white Word layout · Zero dark boxes · Running headers &amp; Page X of Y footers
              </span>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="h-8 border border-slate-300 bg-white px-4 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Close
            </button>
            <button
              type="button"
              onClick={handleConfiguredExport}
              disabled={isExporting || isExtracting}
              className="inline-flex h-8 items-center gap-1.5 border border-blue-700 bg-blue-600 px-4 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FileDown className="h-3.5 w-3.5" />
              {isExporting ? 'Generating PDF...' : 'Export Official Word-Style PDF'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
