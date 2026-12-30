import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Award,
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
  AmbientRangeEnvironment,
  AuditTrailEntry,
  Calibration,
  ClipSettings,
  CoordinateAxes,
  GraphConfig,
  MetrologicalTraceabilityRecord,
  ProvenanceHashRecord,
  ReferenceSensorCsvDataset,
  TestProfileId,
  Track,
  TriangulationConfig,
} from '../types';
import {
  buildTelemetrySnapshot,
  buildTestProfileGraphPatch,
  resolveCoordinateConventionConfig,
  type TelemetryRunSnapshot,
} from '../utils/telemetrySnapshot';
import {
  buildCustomTelemetryChartModel,
  getAvailableCustomReportChannels,
  renderTelemetryChartSVG,
  type CustomReportChannelGroup,
} from '../utils/telemetryChartRenderer';
import {
  NABL141_DEFAULT_PROFILE,
  MetrologyStandardsProfile,
} from '../config/metrologyStandardsProfile';
import {
  DEFAULT_AMBIENT_ENVIRONMENT,
  createDefaultTraceabilityRecord,
} from '../utils/metrologicalTraceability';
import { computeSha256Hex } from '../utils/provenanceHash';
import { nextDeterministicUiId } from '../utils/diagnosticLog';
import { TraceabilityEnvironmentPanel } from './TraceabilityEnvironmentPanel';
import type { UnifiedFrameMetadata } from '../video/unifiedFrameSource';
import {
  CustomReportAxisChannel,
  CustomReportGraphSpec,
  DefenseReportConfig,
  ReportCustomSection,
  ReportCustomSectionPlacement,
  ReportGraphPresetId,
  ReportMediaSummary,
  ReportRevisionEntry,
  ReportSignOffRole,
  ReportSnapshotItem,
  ReportSnapshotKind,
  ReportSnapshotLayout,
  Spatial3DViewPreset,
  TelemetryTableMode,
  buildReportNarrativePackage,
  createDefaultDefenseReportConfig,
  getDefaultReportGraphsForProfile,
  getSnapshotKindLabel,
  selectEvenlySpacedFrames,
  selectPhysicalMilestoneFrames,
  selectTelemetryTableRows,
} from '../utils/reportNarrativeBuilder';
import {
  formatCompactAbsoluteError,
  formatMetrologyGradeDisplay,
} from '../utils/metrologyErrorEngine';
import {
  SPATIAL_3D_VIEW_CATALOG,
  buildDefaultPublicationGraphSnapshots,
  downloadDefenseTechnicalPdf,
  generate3DMultiViewSnapshots,
  generateCustom3DViewSnapshot,
  generateCustomTestGraphs,
  generateSelectedTestGraphs,
  getAvailableReportGraphs,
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
  onUpdateGraphConfig?: (updates: Partial<GraphConfig>) => void;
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
  metrologyProfile?: MetrologyStandardsProfile;
  onProfileChange?: (profile: MetrologyStandardsProfile) => void;
  traceability?: MetrologicalTraceabilityRecord;
  onTraceabilityChange?: (next: MetrologicalTraceabilityRecord) => void;
  ambientEnvironment?: AmbientRangeEnvironment;
  onAmbientEnvironmentChange?: (next: AmbientRangeEnvironment) => void;
  provenanceHashes?: ProvenanceHashRecord;
  hashProgress?: { cam1?: number | null; cam2?: number | null };
  auditTrail?: AuditTrailEntry[];
  telemetrySnapshot?: TelemetryRunSnapshot | null;
  referenceSensor?: ReferenceSensorCsvDataset | null;
  onExportComplete?: (info: {
    pageCount: number;
    rowCount: number;
    snapCount: number;
    pdfSha256?: string;
  }) => void;
}

type BuilderTab = 'info' | 'snapshots' | 'layout' | 'traceability';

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
  onUpdateGraphConfig,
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
  metrologyProfile = NABL141_DEFAULT_PROFILE,
  onProfileChange,
  traceability,
  onTraceabilityChange,
  ambientEnvironment,
  onAmbientEnvironmentChange,
  provenanceHashes,
  hashProgress,
  auditTrail,
  telemetrySnapshot,
  referenceSensor,
  onExportComplete,
}) => {
  const effectiveTraceability = useMemo(
    () =>
      traceability ?? {
        ...createDefaultTraceabilityRecord(),
        nominalLengthM: calibration?.realLength || calibration?.worldLength || 1.0,
      },
    [traceability, calibration?.realLength, calibration?.worldLength]
  );
  const effectiveAmbient = ambientEnvironment ?? DEFAULT_AMBIENT_ENVIRONMENT;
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
  const hasReferenceSensor = Boolean(referenceSensor?.active);
  const initialTestProfile: TestProfileId =
    graphConfig?.testProfile ?? (analysisMode === '6DOF' ? 'six_dof' : 'drop_test');
  const [activeTestProfile, setActiveTestProfile] = useState<TestProfileId>(initialTestProfile);
  const [selectedGraphPresets, setSelectedGraphPresets] = useState<ReportGraphPresetId[]>(() =>
    getDefaultReportGraphsForProfile(initialTestProfile, analysisMode, hasReferenceSensor)
  );
  const activeCoordConv = useMemo(
    () =>
      telemetrySnapshot?.coordinateConvention ??
      resolveCoordinateConventionConfig(graphConfig, analysisMode),
    [telemetrySnapshot?.coordinateConvention, graphConfig, analysisMode]
  );
  const activeAccelMode =
    telemetrySnapshot?.accelFrameMode ?? graphConfig?.accelFrameMode ?? 'kinematic';

  React.useEffect(() => {
    if (graphConfig?.testProfile && graphConfig.testProfile !== activeTestProfile) {
      setActiveTestProfile(graphConfig.testProfile);
    }
  }, [graphConfig?.testProfile, activeTestProfile]);

  const handleSelectTestProfile = (profile: TestProfileId) => {
    setActiveTestProfile(profile);
    setSelectedGraphPresets(
      getDefaultReportGraphsForProfile(profile, analysisMode, hasReferenceSensor)
    );
    onUpdateGraphConfig?.(buildTestProfileGraphPatch(profile, analysisMode));
    setStatusMessage(
      `Applied ${
        profile === 'drop_test' ? 'Drop Test' : profile === 'ballistic' ? 'Ballistic Trajectory' : '6-DOF Store Separation'
      } profile and updated default verification graphs.`
    );
  };
  const [selected3DViews, setSelected3DViews] = useState<Spatial3DViewPreset[]>([
    'isometric',
    'front-xy',
    'side-zy',
    'top-xz',
  ]);
  const [custom3DAzimuth, setCustom3DAzimuth] = useState<number>(60);
  const [custom3DElevation, setCustom3DElevation] = useState<number>(28);
  const [showCustom3DBuilder, setShowCustom3DBuilder] = useState<boolean>(false);
  const [customGraphs, setCustomGraphs] = useState<CustomReportGraphSpec[]>([]);
  const [showCustomGraphBuilder, setShowCustomGraphBuilder] = useState<boolean>(false);
  const [draftCustomX, setDraftCustomX] = useState<CustomReportAxisChannel>('t');
  const [draftCustomY, setDraftCustomY] = useState<CustomReportAxisChannel[]>(['dx']);
  const [draftCustomTitle, setDraftCustomTitle] = useState<string>('');
  const [draftCustomRawOverlay, setDraftCustomRawOverlay] = useState<boolean>(false);
  const [draftCustomTheoryRef, setDraftCustomTheoryRef] = useState<boolean>(false);
  const [draftCustomLayout, setDraftCustomLayout] = useState<ReportSnapshotLayout>('pair-2up');
  const [draftOverlayChannelToAdd, setDraftOverlayChannelToAdd] = useState<CustomReportAxisChannel>('dy');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const templateInputRef = useRef<HTMLInputElement | null>(null);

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

  const availableGraphs = useMemo(
    () => getAvailableReportGraphs(analysisMode, activeTrack, hasReferenceSensor),
    [analysisMode, activeTrack, hasReferenceSensor]
  );

  const has3DData = useMemo(
    () =>
      analysisMode === '3D' ||
      analysisMode === '6DOF' ||
      (activeTrack.steps || []).some((s) => s.z !== undefined && Number.isFinite(s.z)),
    [analysisMode, activeTrack.steps]
  );

  const has6DofData = useMemo(
    () =>
      analysisMode === '6DOF' ||
      (activeTrack.steps || []).some(
        (s) =>
          (typeof s.rollDeg === 'number' && Number.isFinite(s.rollDeg)) ||
          (typeof s.pitch === 'number' && Number.isFinite(s.pitch))
      ),
    [analysisMode, activeTrack.steps]
  );

  const activeModalSnapshot = useMemo<TelemetryRunSnapshot | null>(() => {
    if (telemetrySnapshot && telemetrySnapshot.trackId === activeTrack.id) {
      return telemetrySnapshot;
    }
    return buildTelemetrySnapshot({
      track: activeTrack,
      graphConfig,
      analysisMode,
      clip,
      calibration,
      referenceSensor,
    });
  }, [telemetrySnapshot, activeTrack, graphConfig, analysisMode, clip, calibration, referenceSensor]);

  const availableCustomChannels = useMemo(
    () =>
      activeModalSnapshot
        ? getAvailableCustomReportChannels(activeModalSnapshot, activeTrack.steps, analysisMode)
        : [],
    [activeModalSnapshot, activeTrack.steps, analysisMode]
  );

  const customChannelsByGroup = useMemo(() => {
    const groups = new Map<CustomReportChannelGroup, typeof availableCustomChannels>();
    for (const ch of availableCustomChannels) {
      const list = groups.get(ch.group) ?? [];
      list.push(ch);
      groups.set(ch.group, list);
    }
    return Array.from(groups.entries());
  }, [availableCustomChannels]);

  const draftCustomSpec = useMemo<CustomReportGraphSpec>(
    () => ({
      id: 'draft-preview',
      xChannel: draftCustomX,
      yChannels: draftCustomY,
      title: draftCustomTitle.trim() || undefined,
      showRawOverlay: draftCustomRawOverlay,
      showTheoreticalRef: draftCustomTheoryRef,
      layout: draftCustomLayout,
      enabled: true,
    }),
    [
      draftCustomX,
      draftCustomY,
      draftCustomTitle,
      draftCustomRawOverlay,
      draftCustomTheoryRef,
      draftCustomLayout,
    ]
  );

  const customGraphPreviewModel = useMemo(() => {
    if (!showCustomGraphBuilder || !activeModalSnapshot) return null;
    return buildCustomTelemetryChartModel(activeModalSnapshot, draftCustomSpec, {
      rawSteps: activeTrack.steps,
    });
  }, [showCustomGraphBuilder, activeModalSnapshot, draftCustomSpec, activeTrack.steps]);

  const customGraphPreviewUrl = useMemo(() => {
    if (!customGraphPreviewModel) return null;
    const svg = renderTelemetryChartSVG(customGraphPreviewModel, 580, 310, 'publication-light');
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }, [customGraphPreviewModel]);

  const custom3DPreviewUrl = useMemo(() => {
    if (!showCustom3DBuilder || !has3DData) return null;
    const snap = generateCustom3DViewSnapshot({
      track: activeTrack,
      triangulation,
      azimuthDeg: custom3DAzimuth,
      elevationDeg: custom3DElevation,
      analysisMode,
      graphConfig,
      width: 560,
      height: 320,
    });
    return snap?.dataUrl || null;
  }, [
    showCustom3DBuilder,
    has3DData,
    activeTrack,
    triangulation,
    custom3DAzimuth,
    custom3DElevation,
    analysisMode,
    graphConfig,
  ]);

  // Auto-enable 6-DOF presets when entering 6-DOF mode and sensor verification graphs when Reference Sensor CSV is loaded
  React.useEffect(() => {
    if (analysisMode === '6DOF' || has6DofData || hasReferenceSensor) {
      setSelectedGraphPresets((prev) => {
        const set = new Set<ReportGraphPresetId>(prev);
        if (analysisMode === '6DOF' || has6DofData) {
          set.add('attitude-rpy-time');
          set.add('angular-rates-time');
          set.add('angular-accel-time');
          set.add('reproj-uncertainty-time');
          set.add('clearance-time');
        }
        if (hasReferenceSensor) {
          set.add('sensor-overlay-time');
          set.add('sensor-residual-time');
        }
        return Array.from(set);
      });
    }
  }, [analysisMode, has6DofData, hasReferenceSensor]);

  const liveNarrative = useMemo(() => {
    return buildReportNarrativePackage({
      track: activeTrack,
      allTracks: tracks,
      clip,
      calibration,
      axes,
      analysisMode,
      triangulation,
      graphConfig,
      media,
      testArticle: config.testArticle,
      frameMetaCam1,
      frameMetaCam2,
      metrologyProfile,
      traceability: effectiveTraceability,
      ambientEnvironment: effectiveAmbient,
      provenanceHashes,
      auditTrail,
      telemetrySnapshot,
      referenceSensor,
    });
  }, [
    activeTrack,
    tracks,
    clip,
    calibration,
    axes,
    analysisMode,
    triangulation,
    graphConfig,
    media,
    config.testArticle,
    frameMetaCam1,
    frameMetaCam2,
    metrologyProfile,
    effectiveTraceability,
    effectiveAmbient,
    provenanceHashes,
    auditTrail,
    telemetrySnapshot,
    referenceSensor,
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

  const updateTestArticle = (
    key: keyof NonNullable<DefenseReportConfig['testArticle']>,
    value: string
  ) => {
    setConfig((prev) => ({
      ...prev,
      testArticle: { ...(prev.testArticle || {}), [key]: value },
    }));
  };

  const handleAddCustomSection = () => {
    const newSec: ReportCustomSection = {
      id: nextDeterministicUiId('custom-sec'),
      title: 'Test Methodology & Special Conditions',
      body: '',
      placement: 'after-exec',
    };
    setConfig((prev) => ({
      ...prev,
      customSections: [...(prev.customSections || []), newSec],
    }));
  };

  const handleUpdateCustomSection = (id: string, patch: Partial<ReportCustomSection>) => {
    setConfig((prev) => ({
      ...prev,
      customSections: (prev.customSections || []).map((cs) =>
        cs.id === id ? { ...cs, ...patch } : cs
      ),
    }));
  };

  const handleRemoveCustomSection = (id: string) => {
    setConfig((prev) => ({
      ...prev,
      customSections: (prev.customSections || []).filter((cs) => cs.id !== id),
    }));
  };

  const handleMoveCustomSection = (id: string, dir: 'up' | 'down') => {
    setConfig((prev) => {
      const list = [...(prev.customSections || [])];
      const idx = list.findIndex((cs) => cs.id === id);
      if (idx < 0) return prev;
      const target = dir === 'up' ? idx - 1 : idx + 1;
      if (target < 0 || target >= list.length) return prev;
      const tmp = list[idx];
      list[idx] = list[target];
      list[target] = tmp;
      return { ...prev, customSections: list };
    });
  };

  const handleAddRevisionEntry = () => {
    const newRev: ReportRevisionEntry = {
      id: nextDeterministicUiId('rev'),
      revision: config.revision || 'Rev 1.0',
      date: config.testDate || new Date().toISOString().slice(0, 10),
      author: config.author || 'Optical Metrology Analyst',
      description: 'Initial official test data release',
    };
    setConfig((prev) => ({
      ...prev,
      revisionHistory: [...(prev.revisionHistory || []), newRev],
    }));
  };

  const handleUpdateRevisionEntry = (id: string, patch: Partial<ReportRevisionEntry>) => {
    setConfig((prev) => ({
      ...prev,
      revisionHistory: (prev.revisionHistory || []).map((r) => (r.id === id ? { ...r, ...patch } : r)),
    }));
  };

  const handleRemoveRevisionEntry = (id: string) => {
    setConfig((prev) => ({
      ...prev,
      revisionHistory: (prev.revisionHistory || []).filter((r) => r.id !== id),
    }));
  };

  const handleLogoFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMessage('');
    normalizeExternalImageFile(file, 480, 0.92).then((normalized) => {
      if (normalized) {
        setConfig((prev) => ({ ...prev, organizationLogoDataUrl: normalized.dataUrl }));
        setStatusMessage(`Loaded organization emblem (${file.name}) for report header/cover.`);
      } else {
        setErrorMessage('Could not decode organization logo file. Use PNG or JPG.');
      }
    });
    e.target.value = '';
  };

  const handleExportTemplateJson = () => {
    const { organizationLogoDataUrl: _omitLogo, ...serializableConfig } = config;
    const payload = {
      format: 'official-report-template-v1',
      exportedAt: new Date().toISOString(),
      config: serializableConfig,
      selectedGraphPresets,
      selected3DViews,
      customGraphs,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(config.testId || 'Official_Report').replace(/[^a-zA-Z0-9_-]/g, '_')}_Template.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatusMessage('Saved reusable official report template (.json).');
  };

  const handleImportTemplateJson = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMessage('');
    file
      .text()
      .then((text) => {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || !parsed.config) {
          throw new Error('Invalid report template file.');
        }
        const loadedCfg = parsed.config as Partial<DefenseReportConfig>;
        setConfig((prev) => ({
          ...prev,
          ...loadedCfg,
          organizationLogoDataUrl: prev.organizationLogoDataUrl,
          sections: { ...prev.sections, ...(loadedCfg.sections || {}) },
          testArticle: { ...(prev.testArticle || {}), ...(loadedCfg.testArticle || {}) },
        }));
        if (Array.isArray(parsed.selectedGraphPresets)) {
          setSelectedGraphPresets(parsed.selectedGraphPresets);
        }
        if (Array.isArray(parsed.selected3DViews)) {
          setSelected3DViews(parsed.selected3DViews);
        }
        if (Array.isArray(parsed.customGraphs)) {
          setCustomGraphs(parsed.customGraphs);
        }
        setStatusMessage(`Loaded official report template "${file.name}".`);
      })
      .catch(() => {
        setErrorMessage('Could not import report template JSON. Verify file format.');
      });
    e.target.value = '';
  };

  const handleAddSignOffRole = () => {
    const newRole: ReportSignOffRole = {
      id: nextDeterministicUiId('sign'),
      role: 'Test Director / Quality Assurance',
      name: '',
      date: config.testDate || '',
    };
    setConfig((prev) => {
      const existing = prev.signOffRoles || [];
      // Seed defaults on first customization so user doesn't lose Analyst/Reviewer
      const base =
        existing.length === 0
          ? [
              { id: 'sign-analyst', role: 'Prepared By (Analyst)', name: prev.author || '', date: prev.testDate || '' },
              { id: 'sign-rso', role: 'Reviewed By (Metrology / QA)', name: prev.reviewerName || '', date: '' },
              { id: 'sign-fac', role: 'Facility / Issuing Authority', name: prev.facility || '', date: '' },
            ]
          : existing;
      return { ...prev, signOffRoles: [...base, newRole] };
    });
  };

  const handleUpdateSignOffRole = (id: string, patch: Partial<ReportSignOffRole>) => {
    setConfig((prev) => ({
      ...prev,
      signOffRoles: (prev.signOffRoles || []).map((r) => (r.id === id ? { ...r, ...patch } : r)),
    }));
  };

  const handleRemoveSignOffRole = (id: string) => {
    setConfig((prev) => ({
      ...prev,
      signOffRoles: (prev.signOffRoles || []).filter((r) => r.id !== id),
    }));
  };

  const toggleGraphPreset = (id: ReportGraphPresetId) => {
    setSelectedGraphPresets((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const toggle3DView = (view: Spatial3DViewPreset) => {
    setSelected3DViews((prev) =>
      prev.includes(view) ? prev.filter((x) => x !== view) : [...prev, view]
    );
  };

  const handleAddCustomGraphToSuite = () => {
    setErrorMessage('');
    if (draftCustomY.length === 0) {
      setErrorMessage('Select at least one Y-axis channel for the custom graph.');
      return;
    }
    const newSpec: CustomReportGraphSpec = {
      id: nextDeterministicUiId('custom-plot'),
      xChannel: draftCustomX,
      yChannels: [...draftCustomY],
      title: draftCustomTitle.trim() || undefined,
      showRawOverlay: draftCustomRawOverlay,
      showTheoreticalRef: draftCustomTheoryRef,
      layout: draftCustomLayout,
      enabled: true,
    };
    setCustomGraphs((prev) => [...prev, newSpec]);
    const label = customGraphPreviewModel?.title ?? `${draftCustomY.join(', ')} vs ${draftCustomX}`;
    setDraftCustomTitle('');
    setStatusMessage(`Added custom graph "${label}" to report suite (auto-included on PDF export).`);
  };

  const handleQueueDraftCustomGraphNow = () => {
    setErrorMessage('');
    if (draftCustomY.length === 0) {
      setErrorMessage('Select at least one Y-axis channel for the custom graph.');
      return;
    }
    const spec: CustomReportGraphSpec = {
      id: nextDeterministicUiId('custom-plot'),
      xChannel: draftCustomX,
      yChannels: [...draftCustomY],
      title: draftCustomTitle.trim() || undefined,
      showRawOverlay: draftCustomRawOverlay,
      showTheoreticalRef: draftCustomTheoryRef,
      layout: draftCustomLayout,
      enabled: true,
    };
    const generated = generateCustomTestGraphs({
      customSpecs: [spec],
      track: activeTrack,
      clip,
      calibration,
      axes,
      analysisMode,
      graphConfig,
      layout: draftCustomLayout,
      telemetrySnapshot: activeModalSnapshot,
      referenceSensor,
    });
    if (generated.length === 0) {
      setErrorMessage('Selected custom axes do not have at least 2 valid finite data points.');
      return;
    }
    onAddSnapshots(generated);
    setStatusMessage(`Queued custom graph "${generated[0].title}" directly into Section 4 snapshot queue.`);
  };

  const handleToggleCustomGraph = (id: string) => {
    setCustomGraphs((prev) =>
      prev.map((g) => (g.id === id ? { ...g, enabled: g.enabled === false ? true : false } : g))
    );
  };

  const handleRemoveCustomGraph = (id: string) => {
    setCustomGraphs((prev) => prev.filter((g) => g.id !== id));
  };

  const handleAddSelectedGraphsClick = (allAvailable: boolean) => {
    setErrorMessage('');
    const targets = allAvailable
      ? availableGraphs.map((g) => g.id)
      : selectedGraphPresets.filter((id) => availableGraphs.some((g) => g.id === id));
    const activeCustomSpecs = customGraphs.filter((g) => g.enabled !== false);
    if (targets.length === 0 && activeCustomSpecs.length === 0) {
      setErrorMessage('Select at least one preset or custom graph from the test graph suite first.');
      return;
    }
    const generatedPresets =
      targets.length > 0
        ? generateSelectedTestGraphs({
            presetIds: targets,
            track: activeTrack,
            clip,
            calibration,
            axes,
            analysisMode,
            triangulation,
            graphConfig,
            layout: config.defaultSnapshotLayout,
            telemetrySnapshot: activeModalSnapshot,
            referenceSensor,
          })
        : [];
    const generatedCustom =
      activeCustomSpecs.length > 0
        ? generateCustomTestGraphs({
            customSpecs: activeCustomSpecs,
            track: activeTrack,
            clip,
            calibration,
            axes,
            analysisMode,
            graphConfig,
            layout: config.defaultSnapshotLayout,
            telemetrySnapshot: activeModalSnapshot,
            referenceSensor,
          })
        : [];
    const generated = [...generatedPresets, ...generatedCustom];
    if (generated.length === 0) {
      setErrorMessage('Active track requires at least 2 valid tracked frames to render test graphs.');
      return;
    }
    onAddSnapshots(generated);
    setStatusMessage(
      `Generated & queued ${generated.length} Publication-Light test ${generated.length === 1 ? 'graph' : 'graphs'} for Section 4.`
    );
  };

  const handleAddSelected3DViewsClick = (mode: 'selected' | 'four-pack' | 'all-seven') => {
    setErrorMessage('');
    const views: Spatial3DViewPreset[] =
      mode === 'four-pack'
        ? ['isometric', 'front-xy', 'side-zy', 'top-xz']
        : mode === 'all-seven'
        ? SPATIAL_3D_VIEW_CATALOG.map((v) => v.id)
        : selected3DViews;
    if (views.length === 0) {
      setErrorMessage('Select at least one 3D camera projection view first.');
      return;
    }
    const generated = generate3DMultiViewSnapshots({
      track: activeTrack,
      triangulation,
      views,
      analysisMode,
      graphConfig,
      layout: mode === 'four-pack' ? 'grid-2x2' : config.defaultSnapshotLayout,
    });
    if (generated.length === 0) {
      setErrorMessage('No valid 3D trajectory points available to render multi-view projections.');
      return;
    }
    onAddSnapshots(generated);
    setStatusMessage(
      `Generated & queued ${generated.length} 3D trajectory ${generated.length === 1 ? 'view' : 'views'}.`
    );
  };

  const handleAddCustom3DAngleClick = () => {
    setErrorMessage('');
    const snap = generateCustom3DViewSnapshot({
      track: activeTrack,
      triangulation,
      azimuthDeg: custom3DAzimuth,
      elevationDeg: custom3DElevation,
      analysisMode,
      graphConfig,
      layout: config.defaultSnapshotLayout,
    });
    if (!snap) {
      setErrorMessage('No valid 3D trajectory points available to render custom angle.');
      return;
    }
    onAddSnapshots([snap]);
    setStatusMessage(`Queued custom 3D view (Az ${custom3DAzimuth} deg, El ${custom3DElevation} deg).`);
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
        id: nextDeterministicUiId('ext'),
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
   * Builds auto-included Section 4 graphs & 3D views strictly honoring user checkbox selections
   * whenever those figure kinds have not already been manually curated in the snapshot queue.
   */
  const resolveAutoSection4Figures = async (
    currentSnaps: ReportSnapshotItem[]
  ): Promise<ReportSnapshotItem[]> => {
    const activeSnaps = currentSnaps.filter((s) => s.included && Boolean(s.dataUrl));
    const hasCurated2DGraphs = activeSnaps.some((s) => s.kind === 'trajectory-graph');
    const hasCurated3DPlots = activeSnaps.some((s) => s.kind === 'spatial-3d');
    const autoList: ReportSnapshotItem[] = [];

    if (has3DData && !hasCurated3DPlots && selected3DViews.length > 0) {
      const views3D = generate3DMultiViewSnapshots({
        track: activeTrack,
        triangulation,
        views: selected3DViews,
        analysisMode,
        graphConfig,
        layout: config.defaultSnapshotLayout,
      });
      autoList.push(...views3D);
    }

    if (!hasCurated2DGraphs) {
      const checkedPresets = selectedGraphPresets.filter((id) =>
        availableGraphs.some((g) => g.id === id)
      );
      const activeCustomSpecs = customGraphs.filter((g) => g.enabled !== false);
      if (checkedPresets.length > 0 || activeCustomSpecs.length > 0) {
        if (checkedPresets.length > 0) {
          const graphs2D = generateSelectedTestGraphs({
            presetIds: checkedPresets,
            track: activeTrack,
            clip,
            calibration,
            axes,
            analysisMode,
            triangulation,
            graphConfig,
            layout: config.defaultSnapshotLayout,
            telemetrySnapshot: activeModalSnapshot,
            referenceSensor,
          });
          autoList.push(...graphs2D);
        }
        if (activeCustomSpecs.length > 0) {
          const custom2D = generateCustomTestGraphs({
            customSpecs: activeCustomSpecs,
            track: activeTrack,
            clip,
            calibration,
            axes,
            analysisMode,
            graphConfig,
            layout: config.defaultSnapshotLayout,
            telemetrySnapshot: activeModalSnapshot,
            referenceSensor,
          });
          autoList.push(...custom2D);
        }
      } else {
        let fallback: ReportSnapshotItem[] = [];
        if (onCaptureCurrentGraphs) {
          fallback = await onCaptureCurrentGraphs();
        }
        if (fallback.length === 0) {
          fallback = buildDefaultPublicationGraphSnapshots({
            track: activeTrack,
            clip,
            calibration,
            axes,
            analysisMode,
            triangulation,
            graphConfig,
          });
        }
        autoList.push(...fallback.filter((s) => s.kind === 'trajectory-graph'));
      }
    }

    return autoList;
  };

  /**
   * 1-Click Quick Export:
   * Uses curated snapshots if already present, OR automatically extracts 4 deduplicated
   * physical milestones + checked Publication-Light test graphs & 3D multi-view plots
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

      setStatusMessage('Rendering Publication-Light graphs, 3D views & compiling official PDF...');
      const autoGraphs = config.sections.section4KinematicAnalysis
        ? await resolveAutoSection4Figures(workingSnapshots)
        : [];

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
        metrologyProfile,
        traceability: effectiveTraceability,
        ambientEnvironment: effectiveAmbient,
        provenanceHashes,
        auditTrail,
        telemetrySnapshot,
        referenceSensor,
      });

      const pdfSha256 = computeSha256Hex(result.pdfBytes);
      setStatusMessage(
        `Exported ${result.pageCount}-page official technical PDF (${result.selectedRowCount} telemetry rows, ${result.section4FigureCount} plots, ${result.section5FigureCount} frame snaps).`
      );
      onExportComplete?.({
        pageCount: result.pageCount,
        rowCount: result.selectedRowCount,
        snapCount: result.section4FigureCount + result.section5FigureCount,
        pdfSha256,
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
   * Standard configured export honoring exact user curation in Tabs 1–4
   * AND automatically rendering checked graphs & 3D views from Tab 2 if not manually queued.
   */
  const handleConfiguredExport = async () => {
    setErrorMessage('');
    setIsExporting(true);
    try {
      setStatusMessage('Rendering selected test graphs, 3D views & building official PDF...');
      const autoGraphs = config.sections.section4KinematicAnalysis
        ? await resolveAutoSection4Figures(snapshots)
        : [];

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
        metrologyProfile,
        traceability: effectiveTraceability,
        ambientEnvironment: effectiveAmbient,
        provenanceHashes,
        auditTrail,
        telemetrySnapshot,
        referenceSensor,
      });

      const pdfSha256 = computeSha256Hex(result.pdfBytes);
      setStatusMessage(
        `Exported ${result.pageCount}-page official technical PDF (${result.selectedRowCount} telemetry rows, ${result.section4FigureCount} plots, ${result.section5FigureCount} frame snaps).`
      );
      onExportComplete?.({
        pageCount: result.pageCount,
        rowCount: result.selectedRowCount,
        snapCount: result.section4FigureCount + result.section5FigureCount,
        pdfSha256,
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
                    {formatMetrologyGradeDisplay(errRep.metrologyGrade, errRep.metrologyGradeLabel)}
                  </strong>
                </span>
                <span>·</span>
                {errRep.isMicroDisplacementRegime ? (
                  <>
                    <span>
                      U_95.45{' '}
                      {formatCompactAbsoluteError(
                        errRep.expandedUncertaintyAbs ?? errRep.absoluteRMSE * (errRep.coverageFactorK ?? 2),
                        errRep.unit
                      )}
                    </span>
                    <span>·</span>
                    <span>Accuracy N/A (Micro-Displacement Regime)</span>
                  </>
                ) : (
                  <>
                    <span>Accuracy {errRep.overallAccuracyPct.toFixed(2)}%</span>
                    <span>·</span>
                    <span>NRMSE {(errRep.spanNormalizedNrmsePct ?? errRep.nrmsePct).toFixed(2)}%</span>
                  </>
                )}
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
              onClick={handleExportTemplateJson}
              title="Save current document control fields, custom sections, references, sign-off roles, and graph/3D presets as a reusable JSON template"
              className="inline-flex h-8 items-center gap-1 border border-slate-300 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
            >
              <FileDown className="h-3.5 w-3.5" />
              Save Template
            </button>

            <button
              type="button"
              onClick={() => templateInputRef.current?.click()}
              title="Load a previously saved official report JSON template"
              className="inline-flex h-8 items-center gap-1 border border-slate-300 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
            >
              <Upload className="h-3.5 w-3.5" />
              Load Template
            </button>
            <input
              ref={templateInputRef}
              type="file"
              accept=".json,application/json"
              onChange={handleImportTemplateJson}
              className="hidden"
            />

            <button
              type="button"
              onClick={handleQuickExportNow}
              disabled={isExporting || isExtracting}
              title="Immediately export an Official Word-Style PDF with 4 automatic physical milestones, selected Publication-Light graphs & 3D views, and 25 extrema-marked telemetry rows"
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
            1. Document Info &amp; Writing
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
            2. Graphs, 3D Views &amp; Snapshots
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
            3. Tables, Sign-Off &amp; Layout
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('traceability')}
            className={`flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-semibold transition-colors ${
              activeTab === 'traceability'
                ? 'border-blue-600 bg-white text-blue-700'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            <Award className="h-3.5 w-3.5" />
            4. Traceability, Env &amp; Audit
            {errRep.certificateExpired && (
              <span className="font-mono text-[10px] font-bold text-red-700">[EXP]</span>
            )}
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
                      Reviewed By (Metrology / QA)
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
                    Document Subtitle (Optional)
                  </label>
                  <input
                    type="text"
                    value={config.documentSubtitle ?? ''}
                    onChange={(e) =>
                      setConfig((p) => ({ ...p, documentSubtitle: e.target.value }))
                    }
                    placeholder="Leave blank for automatic Analysis Mode | Track | Metrology Grade subtitle"
                    className="h-8 w-full border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Program / Contract Ref. (Optional)
                    </label>
                    <input
                      type="text"
                      value={config.programOrContract ?? ''}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, programOrContract: e.target.value }))
                      }
                      placeholder="e.g., PRG-SEP-2026 / W911QX-26-C-001"
                      className="h-8 w-full border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Organization Crest / Emblem (Optional)
                    </label>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => logoInputRef.current?.click()}
                        className="inline-flex h-8 items-center gap-1.5 border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-800 hover:border-blue-500"
                      >
                        <Upload className="h-3.5 w-3.5 text-slate-600" />
                        {config.organizationLogoDataUrl ? 'Replace Logo' : 'Upload PNG/JPG'}
                      </button>
                      {config.organizationLogoDataUrl && (
                        <>
                          <img
                            src={config.organizationLogoDataUrl}
                            alt="Organization Logo"
                            className="h-8 max-w-[64px] border border-slate-200 bg-white object-contain p-0.5"
                          />
                          <button
                            type="button"
                            onClick={() => setConfig((p) => ({ ...p, organizationLogoDataUrl: '' }))}
                            title="Remove Logo"
                            className="inline-flex h-7 w-7 items-center justify-center border border-red-200 text-red-600 hover:bg-red-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                      <input
                        ref={logoInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        onChange={handleLogoFileChange}
                        className="hidden"
                      />
                    </div>
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    Distribution Statement / Handling Notice (Optional)
                  </label>
                  <input
                    type="text"
                    value={config.distributionStatement ?? ''}
                    onChange={(e) =>
                      setConfig((p) => ({ ...p, distributionStatement: e.target.value }))
                    }
                    placeholder="e.g., Distribution Statement A: Approved for public release; distribution is unlimited."
                    className="h-8 w-full border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>

                {/* Defense Drop-Test Article & Release Conditions */}
                <div className="border border-slate-200 bg-slate-50/70 p-3 space-y-2.5">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-slate-700">
                    Defense Drop-Test Article &amp; Release Conditions (Optional Table 2.2)
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      value={config.testArticle?.storeDesignation ?? ''}
                      onChange={(e) => updateTestArticle('storeDesignation', e.target.value)}
                      placeholder="Store / Test Article (e.g., Inert Mk-82 / Pod #04)"
                      className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={config.testArticle?.releaseHeightM ?? ''}
                      onChange={(e) => updateTestArticle('releaseHeightM', e.target.value)}
                      placeholder="Release Height / Altitude (e.g., 12.5 m AGL)"
                      className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={config.testArticle?.carrierPlatform ?? ''}
                      onChange={(e) => updateTestArticle('carrierPlatform', e.target.value)}
                      placeholder="Carrier Platform / Drop Rig (e.g., Tower Rig B)"
                      className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={config.testArticle?.ejectorSystem ?? ''}
                      onChange={(e) => updateTestArticle('ejectorSystem', e.target.value)}
                      placeholder="Release / Ejector System (e.g., BRU-32 / Gravity)"
                      className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={config.testArticle?.ambientConditions ?? ''}
                      onChange={(e) => updateTestArticle('ambientConditions', e.target.value)}
                      placeholder="Ambient / Wind Conditions (e.g., 24 C, 3 kt headwind)"
                      className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={config.testArticle?.targetSpec ?? ''}
                      onChange={(e) => updateTestArticle('targetSpec', e.target.value)}
                      placeholder="Acceptance / Clearance Spec (e.g., Min Clr >= 50 mm)"
                      className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                </div>

                {/* Official Narrative Writing Fields */}
                <div className="space-y-2.5">
                  <div className="border-b border-slate-200 pb-1 text-xs font-bold uppercase tracking-wider text-slate-700">
                    Official Document Narrative &amp; Authoring
                  </div>

                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <label className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                        Executive Summary Override (Section 1.0 — Optional)
                      </label>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setConfig((p) => ({
                              ...p,
                              executiveSummaryOverride: liveNarrative.section1Paragraphs.join('\n\n'),
                            }))
                          }
                          className="border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-[10px] font-medium text-slate-700 hover:border-blue-500 hover:text-blue-700"
                        >
                          Load Auto Narrative to Edit
                        </button>
                        {config.executiveSummaryOverride && (
                          <button
                            type="button"
                            onClick={() => setConfig((p) => ({ ...p, executiveSummaryOverride: '' }))}
                            className="border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] text-slate-500 hover:text-red-600"
                          >
                            Reset Auto
                          </button>
                        )}
                      </div>
                    </div>
                    <textarea
                      rows={2}
                      value={config.executiveSummaryOverride ?? ''}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, executiveSummaryOverride: e.target.value }))
                      }
                      placeholder="Leave blank to use automatic quantitative metrology narrative, or click 'Load Auto Narrative to Edit' to write custom official wording..."
                      className="w-full border border-slate-300 bg-white p-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Test Objective &amp; Scope (Section 1.1)
                    </label>
                    <textarea
                      rows={2}
                      value={config.testObjective ?? ''}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, testObjective: e.target.value }))
                      }
                      placeholder="State the official purpose of this drop test, store separation verification criteria, and evaluation scope..."
                      className="w-full border border-slate-300 bg-white p-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Range Engineer &amp; Analyst Observations (Section 1.x)
                    </label>
                    <textarea
                      rows={2}
                      value={config.analystNotes}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, analystNotes: e.target.value }))
                      }
                      placeholder="Test observations, optical tracking behavior, release dynamics, or anomaly remarks..."
                      className="w-full border border-slate-300 bg-white p-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                      Conclusions &amp; Engineering Recommendations (Before Sign-Off)
                    </label>
                    <textarea
                      rows={2}
                      value={config.conclusionsAndRecommendations ?? ''}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, conclusionsAndRecommendations: e.target.value }))
                      }
                      placeholder="Formal pass/fail engineering conclusion, clearance margin assessment, and follow-up test recommendations..."
                      className="w-full border border-slate-300 bg-white p-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <label className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                        Governing Standards &amp; Technical References (One Per Line)
                      </label>
                      <button
                        type="button"
                        onClick={() =>
                          setConfig((p) => ({
                            ...p,
                            referencesAndStandards:
                              'NABL-141 Issue 04: Guidelines for Estimation and Expression of Uncertainty in Measurement\nJCGM 100:2008 (GUM): Evaluation of Measurement Data\nIS/ISO/IEC 17025:2017 (Clause 7.8.6): General Requirements for the Competence of Testing and Calibration Laboratories\nILAC-G8:09/2019: Guidelines on Decision Rules and Statements of Conformity',
                          }))
                        }
                        className="border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-[10px] font-medium text-slate-700 hover:border-blue-500 hover:text-blue-700"
                      >
                        Insert NABL / ISO Standards
                      </button>
                    </div>
                    <textarea
                      rows={2}
                      value={config.referencesAndStandards ?? ''}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, referencesAndStandards: e.target.value }))
                      }
                      placeholder="NABL-141 Issue 04, JCGM 100 (GUM), IS/ISO/IEC 17025:2017, Test Plan Ref..."
                      className="w-full border border-slate-300 bg-white p-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                    />
                  </div>

                  {/* Custom User-Authored Official Sections */}
                  <div className="border border-slate-200 bg-slate-50/70 p-2.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700">
                        Custom Official Sections ({(config.customSections || []).length})
                      </span>
                      <button
                        type="button"
                        onClick={handleAddCustomSection}
                        className="inline-flex h-7 items-center gap-1 border border-blue-600 bg-white px-2 text-[11px] font-semibold text-blue-700 hover:bg-blue-50"
                      >
                        <Plus className="h-3 w-3" />
                        Add Custom Section
                      </button>
                    </div>
                    {(config.customSections || []).length === 0 ? (
                      <p className="text-[11px] text-slate-500">
                        Add custom titled sections (e.g., Instrumentation Layout, Safety Constraints, Post-Drop Inspection) placed anywhere in the report.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {(config.customSections || []).map((cs, csIdx) => (
                          <div key={cs.id} className="border border-slate-300 bg-white p-2 space-y-1.5">
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={cs.title}
                                onChange={(e) =>
                                  handleUpdateCustomSection(cs.id, { title: e.target.value })
                                }
                                placeholder="Section Heading"
                                className="h-7 flex-1 border border-slate-300 px-2 text-xs font-semibold text-slate-900 focus:border-blue-600 focus:outline-none"
                              />
                              <select
                                value={cs.placement}
                                onChange={(e) =>
                                  handleUpdateCustomSection(cs.id, {
                                    placement: e.target.value as ReportCustomSectionPlacement,
                                  })
                                }
                                className="h-7 border border-slate-300 bg-slate-50 px-1.5 text-[11px] text-slate-800"
                              >
                                <option value="after-exec">After Executive Summary</option>
                                <option value="after-config">After Test Configuration</option>
                                <option value="after-calibration">After Calibration &amp; Error</option>
                                <option value="after-kinematics">After Kinematic Analysis</option>
                                <option value="before-signoff">Before Sign-Off</option>
                              </select>
                              <button
                                type="button"
                                onClick={() => handleMoveCustomSection(cs.id, 'up')}
                                disabled={csIdx === 0}
                                title="Move Section Up"
                                className="inline-flex h-7 w-7 items-center justify-center border border-slate-300 text-slate-600 hover:bg-slate-100 disabled:opacity-35"
                              >
                                <ArrowUp className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleMoveCustomSection(cs.id, 'down')}
                                disabled={csIdx === (config.customSections || []).length - 1}
                                title="Move Section Down"
                                className="inline-flex h-7 w-7 items-center justify-center border border-slate-300 text-slate-600 hover:bg-slate-100 disabled:opacity-35"
                              >
                                <ArrowDown className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleRemoveCustomSection(cs.id)}
                                title="Remove Section"
                                className="inline-flex h-7 w-7 items-center justify-center border border-red-200 text-red-600 hover:bg-red-50"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                            <textarea
                              rows={2}
                              value={cs.body}
                              onChange={(e) =>
                                handleUpdateCustomSection(cs.id, { body: e.target.value })
                              }
                              placeholder="Write formal engineering prose (use blank lines to separate paragraphs)..."
                              className="w-full border border-slate-300 p-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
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
                        label: '1.0 Executive Summary, Objective & Verdict',
                      },
                      {
                        key: 'section2TestConfiguration' as const,
                        label: '2.0 Test Configuration, Article & IRIG-B Timing',
                      },
                      {
                        key: 'section3CalibrationErrorBudget' as const,
                        label: '3.0 Calibration & RSS Uncertainty Error Budget',
                      },
                      {
                        key: 'section4KinematicAnalysis' as const,
                        label: '4.0 Kinematics, Drop-Test Metrics & All Plots',
                      },
                      {
                        key: 'section5VisualSnapshots' as const,
                        label: '5.0 Visual Evidence & Annotated Frame Snapshots',
                      },
                      {
                        key: 'section6TelemetryTable' as const,
                        label: '6.0 Certified Telemetry & Velocity/Accel Tables',
                      },
                      {
                        key: 'section7SignOffBlock' as const,
                        label: '7.0/8.0 Formal Approval & Range Sign-Off Block',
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

                <div>
                  <div className="mb-2 border-b border-slate-200 pb-1 text-xs font-bold uppercase tracking-wider text-slate-700">
                    Defense Drop-Test Data Tables
                  </div>
                  <div className="space-y-1.5 border border-slate-200 bg-white p-3 text-xs">
                    <label className="flex cursor-pointer items-center gap-2 py-0.5 text-slate-800">
                      <input
                        type="checkbox"
                        checked={config.includeDropTestSummary !== false}
                        onChange={(e) =>
                          setConfig((p) => ({ ...p, includeDropTestSummary: e.target.checked }))
                        }
                      />
                      <span>Include Table 4.2 Drop-Test &amp; Ballistic Summary</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 py-0.5 text-slate-800">
                      <input
                        type="checkbox"
                        checked={config.includeExtendedVelocityTable !== false}
                        onChange={(e) =>
                          setConfig((p) => ({
                            ...p,
                            includeExtendedVelocityTable: e.target.checked,
                          }))
                        }
                      />
                      <span>Include Table 6.2 Full Vx/Vy/Vz, Ax/Ay/Az, G, Mach &amp; KE</span>
                    </label>
                    {has6DofData && (
                      <label className="flex cursor-pointer items-center gap-2 py-0.5 text-slate-800">
                        <input
                          type="checkbox"
                          checked={config.includeSixDofExtendedTable !== false}
                          onChange={(e) =>
                            setConfig((p) => ({
                              ...p,
                              includeSixDofExtendedTable: e.target.checked,
                            }))
                          }
                        />
                        <span>Include Table 6.3 6-DOF Angular Rates, Accel, RMSE &amp; Clearance</span>
                      </label>
                    )}
                    {tracks.length > 1 && (
                      <label className="flex cursor-pointer items-center gap-2 py-0.5 text-slate-800">
                        <input
                          type="checkbox"
                          checked={config.includeMultiTrackComparison !== false}
                          onChange={(e) =>
                            setConfig((p) => ({
                              ...p,
                              includeMultiTrackComparison: e.target.checked,
                            }))
                          }
                        />
                        <span>Include Multi-Track Comparison Table ({tracks.length} tracks)</span>
                      </label>
                    )}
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

              {/* Respective Test Graph Suite Generator (All Test Graphs) */}
              <div className="border border-slate-300 bg-white p-3.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-slate-900">
                      <LineChart className="h-3.5 w-3.5 text-blue-700" />
                      <span>Respective Test Graph Suite (Publication-Light White Paper)</span>
                      <span className="border border-slate-300 bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                        {activeCoordConv.shortTag} · {activeAccelMode === 'specific_force_imu' ? 'IMU (a−g)' : 'Kinematic'}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-600">
                      Checked graphs are <strong>auto-included on PDF export</strong> with exact coordinate sign &amp; filter parity.
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="flex items-center border border-slate-300 bg-slate-50 p-0.5">
                      {(
                        [
                          { id: 'drop_test', label: 'Drop Test' },
                          { id: 'ballistic', label: 'Ballistic' },
                          { id: 'six_dof', label: '6-DOF' },
                        ] as const
                      ).map((prof) => (
                        <button
                          key={prof.id}
                          type="button"
                          onClick={() => handleSelectTestProfile(prof.id)}
                          className={`px-2 py-0.5 text-[10.5px] font-semibold transition-colors ${
                            activeTestProfile === prof.id
                              ? 'bg-slate-900 text-white'
                              : 'text-slate-700 hover:bg-white'
                          }`}
                        >
                          {prof.label}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleAddSelectedGraphsClick(false)}
                      className="inline-flex h-7 items-center gap-1 border border-blue-600 bg-blue-600 px-2.5 text-[11px] font-semibold text-white hover:bg-blue-700"
                    >
                      <Plus className="h-3 w-3" />
                      Queue Selected (
                      {selectedGraphPresets.filter((id) => availableGraphs.some((g) => g.id === id)).length +
                        customGraphs.filter((g) => g.enabled !== false).length}
                      )
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAddSelectedGraphsClick(true)}
                      className="inline-flex h-7 items-center gap-1 border border-slate-700 bg-slate-800 px-2.5 text-[11px] font-semibold text-white hover:bg-slate-900"
                    >
                      <Plus className="h-3 w-3" />
                      Queue All {availableGraphs.length} Graphs
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowCustomGraphBuilder((v) => !v)}
                      title="Build any custom single-axis (e.g. ΔX vs t, Vx vs t, Gz vs t) or custom multi-channel X-vs-Y graph"
                      className={`inline-flex h-7 items-center gap-1 border px-2.5 text-[11px] font-semibold ${
                        showCustomGraphBuilder
                          ? 'border-blue-700 bg-blue-600 text-white'
                          : 'border-blue-600 bg-white text-blue-700 hover:bg-blue-50'
                      }`}
                    >
                      <Plus className="h-3 w-3" />
                      Custom Graph (Any Axis)
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-4">
                  {availableGraphs.map((g) => {
                    const checked = selectedGraphPresets.includes(g.id);
                    return (
                      <label
                        key={g.id}
                        title={g.description}
                        className={`flex cursor-pointer items-center gap-2 border px-2 py-1.5 text-[11px] ${
                          checked
                            ? 'border-blue-600 bg-blue-50/50 font-semibold text-blue-900'
                            : 'border-slate-200 bg-slate-50/50 text-slate-700 hover:border-slate-300'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleGraphPreset(g.id)}
                        />
                        <span className="truncate">{g.shortLabel}</span>
                      </label>
                    );
                  })}
                </div>

                {/* User-Added Custom Graphs Strip (auto-exported alongside presets & saved in templates) */}
                {customGraphs.length > 0 && (
                  <div className="border-t border-slate-200 pt-2.5 space-y-1.5">
                    <div className="flex items-center justify-between text-[10.5px] font-bold uppercase tracking-wider text-slate-600">
                      <span>
                        Custom Report Graphs ({customGraphs.filter((g) => g.enabled !== false).length}/{customGraphs.length} active)
                      </span>
                      <span className="font-normal normal-case text-slate-500">
                        Auto-included on PDF export &amp; saved in Report Templates
                      </span>
                    </div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                      {customGraphs.map((cg) => {
                        const checked = cg.enabled !== false;
                        const label =
                          cg.title ||
                          `${cg.yChannels
                            .map(
                              (id) =>
                                availableCustomChannels.find((c) => c.id === id)?.shortLabel ?? id
                            )
                            .join(', ')} vs ${
                            availableCustomChannels.find((c) => c.id === cg.xChannel)?.shortLabel ??
                            cg.xChannel
                          }`;
                        return (
                          <div
                            key={cg.id}
                            className={`flex items-center justify-between gap-1.5 border px-2 py-1.5 text-[11px] ${
                              checked
                                ? 'border-emerald-600 bg-emerald-50/50 font-semibold text-emerald-950'
                                : 'border-slate-200 bg-slate-50 text-slate-500'
                            }`}
                          >
                            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => handleToggleCustomGraph(cg.id)}
                              />
                              <span className="truncate" title={label}>
                                {label}
                              </span>
                            </label>
                            <button
                              type="button"
                              onClick={() => handleRemoveCustomGraph(cg.id)}
                              title="Remove custom graph"
                              className="inline-flex h-5 w-5 shrink-0 items-center justify-center text-slate-400 hover:text-red-600"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Extensible Custom Graph Composer (Single-Axis or Multi-Channel X-vs-Y + Live Preview) */}
                {showCustomGraphBuilder && (
                  <div className="grid grid-cols-1 gap-3 border border-blue-200 bg-slate-50/80 p-3 sm:grid-cols-12">
                    <div className="space-y-2.5 sm:col-span-6">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-slate-800">
                          Custom Graph Builder (Any Single Axis or X-vs-Y)
                        </span>
                      </div>

                      {/* 1-Click Single-Axis Quick Picks */}
                      <div>
                        <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                          1-Click Single-Axis Presets (vs. Time)
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {(
                            [
                              { ch: 'dx', label: 'ΔX(t)' },
                              { ch: 'dy', label: 'ΔY(t)' },
                              ...(has3DData ? [{ ch: 'dz' as const, label: 'ΔZ(t)' }] : []),
                              { ch: 'vx', label: 'Vx(t)' },
                              { ch: 'vy', label: 'Vy(t)' },
                              ...(has3DData ? [{ ch: 'vz' as const, label: 'Vz(t)' }] : []),
                              { ch: 'ax', label: 'Ax(t)' },
                              { ch: 'ay', label: 'Ay(t)' },
                              ...(has3DData ? [{ ch: 'az' as const, label: 'Az(t)' }] : []),
                              ...(has3DData ? [{ ch: 'gz' as const, label: 'Gz(t)' }] : []),
                              { ch: 'dropDepth', label: 'Drop(t)' },
                              { ch: 'pathLength', label: 'Path s(t)' },
                            ] as Array<{ ch: CustomReportAxisChannel; label: string }>
                          ).map((qp) => {
                            const isActive =
                              draftCustomX === 't' &&
                              draftCustomY.length === 1 &&
                              draftCustomY[0] === qp.ch;
                            return (
                              <button
                                key={qp.ch}
                                type="button"
                                onClick={() => {
                                  setDraftCustomX('t');
                                  setDraftCustomY([qp.ch]);
                                  setDraftCustomTitle('');
                                }}
                                className={`border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold ${
                                  isActive
                                    ? 'border-blue-700 bg-blue-600 text-white'
                                    : 'border-slate-300 bg-white text-slate-700 hover:border-blue-500'
                                }`}
                              >
                                {qp.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Primary Y-Axis & X-Axis Selectors */}
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[10.5px] font-semibold uppercase tracking-wide text-slate-600">
                            Y-Axis (Primary Channel)
                          </label>
                          <select
                            value={draftCustomY[0] ?? 'dx'}
                            onChange={(e) => {
                              const nextPrimary = e.target.value as CustomReportAxisChannel;
                              setDraftCustomY((prev) => [
                                nextPrimary,
                                ...prev.slice(1).filter((c) => c !== nextPrimary),
                              ]);
                            }}
                            className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                          >
                            {customChannelsByGroup
                              .filter(([grp]) => grp !== 'Time')
                              .map(([grp, items]) => (
                                <optgroup key={grp} label={grp}>
                                  {items.map((c) => (
                                    <option key={c.id} value={c.id}>
                                      {c.label} ({c.unit})
                                    </option>
                                  ))}
                                </optgroup>
                              ))}
                          </select>
                        </div>

                        <div>
                          <label className="mb-1 block text-[10.5px] font-semibold uppercase tracking-wide text-slate-600">
                            X-Axis (Independent)
                          </label>
                          <select
                            value={draftCustomX}
                            onChange={(e) =>
                              setDraftCustomX(e.target.value as CustomReportAxisChannel)
                            }
                            className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                          >
                            {customChannelsByGroup.map(([grp, items]) => (
                              <optgroup key={grp} label={grp}>
                                {items.map((c) => (
                                  <option key={c.id} value={c.id}>
                                    {c.label} ({c.unit})
                                  </option>
                                ))}
                              </optgroup>
                            ))}
                          </select>
                        </div>
                      </div>

                      {/* Optional Multi-Trace Overlay Selector */}
                      <div>
                        <label className="mb-1 block text-[10.5px] font-semibold uppercase tracking-wide text-slate-600">
                          Optional Overlay Trace(s) on Same Plot
                        </label>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {draftCustomY.map((chId, idx) => {
                            const meta = availableCustomChannels.find((c) => c.id === chId);
                            return (
                              <span
                                key={chId}
                                className="inline-flex items-center gap-1 border border-slate-300 bg-white px-2 py-0.5 font-mono text-[10.5px] font-semibold text-slate-800"
                              >
                                <span
                                  className="inline-block h-2 w-2"
                                  style={{ backgroundColor: meta?.color ?? '#2563EB' }}
                                />
                                {meta?.shortLabel ?? chId}
                                {idx > 0 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setDraftCustomY((prev) => prev.filter((x) => x !== chId))
                                    }
                                    className="ml-0.5 text-slate-400 hover:text-red-600"
                                    title="Remove overlay trace"
                                  >
                                    ×
                                  </button>
                                )}
                              </span>
                            );
                          })}
                          {draftCustomY.length < 4 && (
                            <div className="flex items-center gap-1">
                              <select
                                value={draftOverlayChannelToAdd}
                                onChange={(e) =>
                                  setDraftOverlayChannelToAdd(
                                    e.target.value as CustomReportAxisChannel
                                  )
                                }
                                className="h-7 border border-slate-300 bg-white px-1.5 text-[11px] text-slate-800"
                              >
                                {customChannelsByGroup
                                  .filter(([grp]) => grp !== 'Time')
                                  .map(([grp, items]) => (
                                    <optgroup key={grp} label={grp}>
                                      {items.map((c) => (
                                        <option key={c.id} value={c.id}>
                                          + {c.shortLabel} ({c.unit})
                                        </option>
                                      ))}
                                    </optgroup>
                                  ))}
                              </select>
                              <button
                                type="button"
                                onClick={() => {
                                  if (!draftCustomY.includes(draftOverlayChannelToAdd)) {
                                    setDraftCustomY((prev) => [...prev, draftOverlayChannelToAdd]);
                                  }
                                }}
                                className="inline-flex h-7 items-center border border-slate-300 bg-white px-2 text-[11px] font-semibold text-slate-700 hover:border-blue-500 hover:text-blue-700"
                              >
                                + Overlay
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Optional Custom Title & Layout */}
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                        <div className="sm:col-span-2">
                          <label className="mb-1 block text-[10.5px] font-semibold uppercase tracking-wide text-slate-600">
                            Custom Figure Title (Optional)
                          </label>
                          <input
                            type="text"
                            value={draftCustomTitle}
                            onChange={(e) => setDraftCustomTitle(e.target.value)}
                            placeholder={customGraphPreviewModel?.title ?? 'Auto-generated from selected axes'}
                            className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[10.5px] font-semibold uppercase tracking-wide text-slate-600">
                            PDF Layout
                          </label>
                          <select
                            value={draftCustomLayout}
                            onChange={(e) =>
                              setDraftCustomLayout(e.target.value as ReportSnapshotLayout)
                            }
                            className="h-8 w-full border border-slate-300 bg-white px-2 text-xs text-slate-900"
                          >
                            <option value="pair-2up">2-Up Pair</option>
                            <option value="full-1up">1-Up Full Width</option>
                          </select>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-700">
                        <label className="flex cursor-pointer items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={draftCustomRawOverlay}
                            onChange={(e) => setDraftCustomRawOverlay(e.target.checked)}
                          />
                          <span>Show Raw Unfiltered Overlay</span>
                        </label>
                        <label className="flex cursor-pointer items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={draftCustomTheoryRef}
                            onChange={(e) => setDraftCustomTheoryRef(e.target.checked)}
                          />
                          <span>Vacuum Ref (½gt² / √2gh)</span>
                        </label>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <button
                          type="button"
                          onClick={handleAddCustomGraphToSuite}
                          disabled={!customGraphPreviewModel}
                          className="inline-flex h-8 items-center gap-1.5 border border-blue-700 bg-blue-600 px-3 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-45"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          Add to Report Suite
                        </button>
                        <button
                          type="button"
                          onClick={handleQueueDraftCustomGraphNow}
                          disabled={!customGraphPreviewModel}
                          className="inline-flex h-8 items-center gap-1.5 border border-slate-700 bg-slate-800 px-3 text-xs font-semibold text-white hover:bg-slate-900 disabled:opacity-45"
                        >
                          Queue into Snapshots Now
                        </button>
                      </div>
                    </div>

                    {/* Live Publication-Light Vector Preview */}
                    <div className="flex flex-col justify-between sm:col-span-6">
                      <div className="mb-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wide text-slate-500">
                        <span>Live Publication-Light Preview</span>
                        {customGraphPreviewModel && (
                          <span className="font-mono text-[10px] text-slate-600">
                            N = {customGraphPreviewModel.points.length} pts
                          </span>
                        )}
                      </div>
                      {customGraphPreviewUrl ? (
                        <img
                          src={customGraphPreviewUrl}
                          alt={customGraphPreviewModel?.title ?? 'Custom Graph Preview'}
                          className="h-56 w-full border border-slate-300 bg-white object-contain"
                        />
                      ) : (
                        <div className="flex h-56 items-center justify-center border border-dashed border-slate-300 bg-white text-xs text-slate-500">
                          Track requires at least 2 valid finite frames for the selected axes.
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Multi-View 3D Spatial Trajectory Generator + Custom Camera Angle */}
              {has3DData && (
                <div className="border border-slate-300 bg-slate-50/80 p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                        <Layers className="h-3.5 w-3.5 text-blue-700" />
                        3D Spatial Trajectory Multi-View Projections &amp; Custom Angle
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-600">
                        Checked views are <strong>auto-included on PDF export</strong>. Choose from 7 standard 3D/orthographic angles or dial any custom camera Azimuth/Elevation.
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleAddSelected3DViewsClick('selected')}
                        className="inline-flex h-7 items-center gap-1 border border-blue-600 bg-white px-2.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-50"
                      >
                        <Plus className="h-3 w-3" />
                        Queue Selected ({selected3DViews.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAddSelected3DViewsClick('four-pack')}
                        className="inline-flex h-7 items-center gap-1 border border-slate-700 bg-slate-800 px-2.5 text-[11px] font-semibold text-white hover:bg-slate-900"
                      >
                        <Layers className="h-3 w-3" />
                        4-View Pack (2x2)
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowCustom3DBuilder((v) => !v)}
                        className={`inline-flex h-7 items-center gap-1 border px-2.5 text-[11px] font-semibold ${
                          showCustom3DBuilder
                            ? 'border-blue-700 bg-blue-600 text-white'
                            : 'border-slate-300 bg-white text-slate-700 hover:border-blue-500'
                        }`}
                      >
                        Custom Angle
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-7">
                    {SPATIAL_3D_VIEW_CATALOG.map((v) => {
                      const checked = selected3DViews.includes(v.id);
                      return (
                        <label
                          key={v.id}
                          title={v.description}
                          className={`flex cursor-pointer items-center gap-1.5 border px-2 py-1.5 text-[11px] ${
                            checked
                              ? 'border-blue-600 bg-white font-semibold text-blue-900'
                              : 'border-slate-200 bg-white/70 text-slate-700 hover:border-slate-300'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggle3DView(v.id)}
                          />
                          <span className="truncate">{v.shortLabel}</span>
                        </label>
                      );
                    })}
                  </div>

                  {showCustom3DBuilder && (
                    <div className="grid grid-cols-1 gap-3 border border-slate-300 bg-white p-3 sm:grid-cols-12">
                      <div className="space-y-2.5 sm:col-span-5">
                        <div className="text-[11px] font-bold uppercase tracking-wider text-slate-700">
                          Custom 3D Camera Orbit
                        </div>
                        <div>
                          <div className="flex justify-between font-mono text-[11px] text-slate-700">
                            <span>Azimuth (Yaw)</span>
                            <span className="font-semibold">{custom3DAzimuth} deg</span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={360}
                            step={5}
                            value={custom3DAzimuth}
                            onChange={(e) => setCustom3DAzimuth(Number(e.target.value))}
                            className="w-full"
                          />
                        </div>
                        <div>
                          <div className="flex justify-between font-mono text-[11px] text-slate-700">
                            <span>Elevation (Pitch)</span>
                            <span className="font-semibold">{custom3DElevation} deg</span>
                          </div>
                          <input
                            type="range"
                            min={-45}
                            max={85}
                            step={5}
                            value={custom3DElevation}
                            onChange={(e) => setCustom3DElevation(Number(e.target.value))}
                            className="w-full"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={handleAddCustom3DAngleClick}
                          className="inline-flex h-8 w-full items-center justify-center gap-1.5 border border-blue-700 bg-blue-600 px-3 text-xs font-semibold text-white hover:bg-blue-700"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          Queue Custom 3D Angle ({custom3DAzimuth} deg / {custom3DElevation} deg)
                        </button>
                      </div>
                      <div className="sm:col-span-7">
                        {custom3DPreviewUrl ? (
                          <img
                            src={custom3DPreviewUrl}
                            alt="Custom 3D Angle Preview"
                            className="h-44 w-full border border-slate-200 bg-white object-contain"
                          />
                        ) : (
                          <div className="flex h-44 items-center justify-center border border-dashed border-slate-300 text-xs text-slate-500">
                            No valid 3D trajectory points to preview
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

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
                    + Capture Active Plot View
                  </button>
                  {has3DData && (
                    <button
                      type="button"
                      onClick={handleCapture3DClick}
                      className="inline-flex h-8 items-center gap-1.5 border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-800 hover:border-blue-500 hover:bg-blue-50/40"
                    >
                      <Layers className="h-3.5 w-3.5 text-blue-700" />
                      + Capture Live 3D Viewport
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
                {/* Editable Approval & Sign-Off Authorities */}
                <div>
                  <div className="mb-2 flex items-center justify-between border-b border-slate-200 pb-1">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                      Approval &amp; Sign-Off Signatories
                    </span>
                    <button
                      type="button"
                      onClick={handleAddSignOffRole}
                      className="inline-flex h-6 items-center gap-1 border border-blue-600 bg-white px-2 text-[11px] font-semibold text-blue-700 hover:bg-blue-50"
                    >
                      <Plus className="h-3 w-3" />
                      Add Signatory
                    </button>
                  </div>
                  {(config.signOffRoles || []).length === 0 ? (
                    <p className="text-[11px] text-slate-600">
                      Using default 3-row official sign-off block (Prepared By Analyst, Metrology / QA Reviewer, Issuing Facility). Click <strong>+ Add Signatory</strong> to customize roles or add Test Director / QA approvers.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {(config.signOffRoles || []).map((sr) => (
                        <div key={sr.id} className="grid grid-cols-12 gap-1.5">
                          <input
                            type="text"
                            value={sr.role}
                            onChange={(e) => handleUpdateSignOffRole(sr.id, { role: e.target.value })}
                            placeholder="Role / Authority"
                            className="col-span-5 h-7 border border-slate-300 bg-white px-2 text-[11px] text-slate-900"
                          />
                          <input
                            type="text"
                            value={sr.name}
                            onChange={(e) => handleUpdateSignOffRole(sr.id, { name: e.target.value })}
                            placeholder="Name / Title"
                            className="col-span-4 h-7 border border-slate-300 bg-white px-2 text-[11px] text-slate-900"
                          />
                          <input
                            type="text"
                            value={sr.date ?? ''}
                            onChange={(e) => handleUpdateSignOffRole(sr.id, { date: e.target.value })}
                            placeholder="Date"
                            className="col-span-2 h-7 border border-slate-300 bg-white px-1.5 font-mono text-[11px] text-slate-900"
                          />
                          <button
                            type="button"
                            onClick={() => handleRemoveSignOffRole(sr.id)}
                            title="Remove Signatory"
                            className="col-span-1 inline-flex h-7 items-center justify-center border border-red-200 bg-white text-red-600 hover:bg-red-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Formal Document Revision History Log */}
                <div>
                  <div className="mb-2 flex items-center justify-between border-b border-slate-200 pb-1">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                      Document Revision History (Optional)
                    </span>
                    <button
                      type="button"
                      onClick={handleAddRevisionEntry}
                      className="inline-flex h-6 items-center gap-1 border border-blue-600 bg-white px-2 text-[11px] font-semibold text-blue-700 hover:bg-blue-50"
                    >
                      <Plus className="h-3 w-3" />
                      Add Revision Entry
                    </button>
                  </div>
                  {(config.revisionHistory || []).length === 0 ? (
                    <p className="text-[11px] text-slate-600">
                      Optional revision control table (Rev, Date, Author, Change Description) printed before Sign-Off.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {(config.revisionHistory || []).map((rv) => (
                        <div key={rv.id} className="grid grid-cols-12 gap-1.5">
                          <input
                            type="text"
                            value={rv.revision}
                            onChange={(e) => handleUpdateRevisionEntry(rv.id, { revision: e.target.value })}
                            placeholder="Rev 1.0"
                            className="col-span-2 h-7 border border-slate-300 bg-white px-1.5 font-mono text-[11px] text-slate-900"
                          />
                          <input
                            type="text"
                            value={rv.date}
                            onChange={(e) => handleUpdateRevisionEntry(rv.id, { date: e.target.value })}
                            placeholder="YYYY-MM-DD"
                            className="col-span-2 h-7 border border-slate-300 bg-white px-1.5 font-mono text-[11px] text-slate-900"
                          />
                          <input
                            type="text"
                            value={rv.author}
                            onChange={(e) => handleUpdateRevisionEntry(rv.id, { author: e.target.value })}
                            placeholder="Author"
                            className="col-span-3 h-7 border border-slate-300 bg-white px-1.5 text-[11px] text-slate-900"
                          />
                          <input
                            type="text"
                            value={rv.description}
                            onChange={(e) => handleUpdateRevisionEntry(rv.id, { description: e.target.value })}
                            placeholder="Description of change"
                            className="col-span-4 h-7 border border-slate-300 bg-white px-1.5 text-[11px] text-slate-900"
                          />
                          <button
                            type="button"
                            onClick={() => handleRemoveRevisionEntry(rv.id)}
                            title="Remove Revision"
                            className="col-span-1 inline-flex h-7 items-center justify-center border border-red-200 bg-white text-red-600 hover:bg-red-50"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Right Column: Official Specification & Drop-Test Metrics Preview */}
              <div className="space-y-3 lg:col-span-5">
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
                        {config.includeExtendedVelocityTable !== false ? ' (+ Table 6.2)' : ''}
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

                {/* Live Calculated Drop-Test & Ballistic Telemetry Summary */}
                {liveNarrative.summary && (
                  <div className="border border-slate-300 bg-white p-3.5">
                    <div className="border-b border-slate-200 pb-1.5 text-xs font-bold uppercase tracking-wider text-slate-800">
                      Calculated Drop-Test Values Included
                    </div>
                    <dl className="mt-2.5 space-y-1.5 font-mono text-[11px] tabular-nums">
                      <div className="flex justify-between">
                        <dt className="text-slate-600">Time of Flight (dt)</dt>
                        <dd className="font-semibold text-slate-900">
                          {liveNarrative.summary.deltaTime.toFixed(4)} s
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-600">Vertical Drop / Net Disp.</dt>
                        <dd className="font-semibold text-slate-900">
                          {(liveNarrative.summary.dropHeight ?? 0).toFixed(3)} m / {liveNarrative.summary.totalDisplacement.toFixed(3)} m
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-600">Release / Peak / Term |v|</dt>
                        <dd className="font-semibold text-slate-900">
                          {(liveNarrative.summary.releaseVelocity ?? 0).toFixed(2)} / {liveNarrative.summary.maxVelocity.toFixed(2)} / {(liveNarrative.summary.terminalVelocity ?? 0).toFixed(2)} m/s
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-600">Peak Load / Mach</dt>
                        <dd className="font-semibold text-slate-900">
                          {liveNarrative.summary.maxGForce.toFixed(2)} G / M {(liveNarrative.summary.machNumber ?? 0).toFixed(3)}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-600">Peak KE / Delta PE</dt>
                        <dd className="font-semibold text-slate-900">
                          {(liveNarrative.summary.peakKineticEnergy ?? 0).toFixed(1)} J / {(liveNarrative.summary.potentialEnergyChange ?? 0).toFixed(1)} J
                        </dd>
                      </div>
                      {liveNarrative.section4ClearanceEnvelopeRows && (
                        <div className="flex justify-between">
                          <dt className="text-slate-600">6-DOF Critical Points</dt>
                          <dd className="font-semibold text-slate-900">
                            {liveNarrative.section4ClearanceEnvelopeRows.length} tracked (Table 4.4)
                          </dd>
                        </div>
                      )}
                      {liveNarrative.minClearanceMeters !== null && (
                        <div className="flex justify-between">
                          <dt className="text-slate-600">6-DOF Min Clearance</dt>
                          <dd className="font-semibold text-blue-700">
                            {(liveNarrative.minClearanceMeters * 1000).toFixed(1)} mm ({liveNarrative.minClearanceLabel} · F{liveNarrative.minClearanceFrame})
                          </dd>
                        </div>
                      )}
                    </dl>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ===============================================================
              TAB 4: CSIR-NPL TRACEABILITY, AMBIENT PHYSICS & IST AUDIT TRAIL
             =============================================================== */}
          {activeTab === 'traceability' && (
            <TraceabilityEnvironmentPanel
              metrologyProfile={metrologyProfile}
              onProfileChange={onProfileChange}
              traceability={effectiveTraceability}
              onTraceabilityChange={onTraceabilityChange}
              ambientEnvironment={effectiveAmbient}
              onAmbientEnvironmentChange={onAmbientEnvironmentChange}
              provenanceHashes={provenanceHashes}
              hashProgress={hashProgress}
              auditTrail={auditTrail}
              nominalCalibrationLengthM={calibration?.realLength || calibration?.worldLength}
            />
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
