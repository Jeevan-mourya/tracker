import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Navbar, RecentProjectItem } from './components/Navbar';
import {
  ProjectFileErrorModal,
  ProjectFileErrorModalState,
} from './components/ProjectFileErrorModal';
import { Toolbar, ViewLayout } from './components/Toolbar';
import { VideoPlayerView } from './components/VideoPlayerView';
import { DualVideoPlayerView } from './components/DualVideoPlayerView';
import { ThreeDTrajectoryView } from './components/ThreeDTrajectoryView';
import { PlotView } from './components/PlotView';
import { TableView, buildCertifiedDefenseTelemetryCSV } from './components/TableView';
import { CalibrationModal } from './components/CalibrationModal';
import { ClipSettingsModal } from './components/ClipSettingsModal';
import { TrackManagerModal } from './components/TrackManagerModal';
import { TriangulationModal } from './components/TriangulationModal';
import { HelpModal } from './components/HelpModal';
import { SupportedFormatsModal, FormatsModalTab } from './components/SupportedFormatsModal';
import { FormatWarningToast } from './components/FormatWarningToast';
import { DownloadExeModal } from './components/DownloadExeModal';
import { KeyboardShortcutsModal } from './components/KeyboardShortcutsModal';
import { DefenseReportBuilderModal } from './components/DefenseReportBuilderModal';
import type {
  ReportMediaSummary,
  ReportSnapshotItem,
  ReportSnapshotLayout,
} from './utils/reportNarrativeBuilder';
import { Monocular6DoFModal } from './components/Monocular6DoFModal';
import { AutoTrackerModal, AutoTrackerCommitPayload } from './components/AutoTrackerModal';
import { MetrologyAuditModal } from './components/MetrologyAuditModal';
import { BistVerificationModal } from './components/BistVerificationModal';
import { PanelErrorBoundary } from './components/PanelErrorBoundary';
import type { BistSuiteReport } from './utils/bistVerificationSuite';
import type {
  UnifiedFrameSource,
  CodecDiagnosticNotice,
  PendingMrawDescriptor,
} from './video/unifiedFrameSource';
import {
  loadUniversalVideoFile,
  loadUnifiedMediaFiles,
  UniversalVideoLoadResult,
} from './video/universalVideoDecoder';
import { ImageSequenceLoader } from './video/imageSequenceLoader';
import { PhotronMrawLoader, PhotronHeaderSpec } from './video/photronMrawLoader';
import { TiffSequenceLoader } from './video/tiffSequenceLoader';
import { SAMPLE_EXPERIMENTS } from './data/samples';
import {
  Track,
  Calibration,
  CoordinateAxes,
  ClipSettings,
  PointStep,
  CameraObservationStep,
  CameraMetricCalibration,
  LayoutSplitRatios,
  SampleExperiment,
  TriangulationConfig,
  GraphConfig,
  SavedProjectData,
  AmbientRangeEnvironment,
  AuditActionCategory,
  AuditTrailEntry,
  MetrologicalTraceabilityRecord,
  ProvenanceHashRecord,
  ReferenceSensorCsvDataset,
} from './types';
import { DEFAULT_GRAPH_CONFIG, deriveSixChannelSeries } from './utils/sixChannelGraphing';
import { buildTelemetrySnapshot } from './utils/telemetrySnapshot';
import {
  applyContainerProbeToClip,
  probeVideoFramerate,
} from './utils/videoFramerateProbe';
import { computeKinematics, pixelToWorld } from './utils/physics';
import {
  computeKinematics3D,
  resolveCalibratedDLTMatrices,
  triangulateDLT,
} from './utils/triangulation';
import {
  MetrologyStandardsProfile,
  resolveMetrologyStandardsProfile,
} from './config/metrologyStandardsProfile';
import {
  DEFAULT_AMBIENT_ENVIRONMENT,
  computeLocalSpeedOfSoundMps,
  createDefaultTraceabilityRecord,
  evaluateThermalScaleCorrection,
  sanitizeAmbientEnvironment,
  sanitizeTraceabilityRecord,
} from './utils/metrologicalTraceability';
import {
  computeCanonicalObjectSha256Hex,
  computeFileSha256Hex,
  computeSha256Hex,
  sanitizeProvenanceHashes,
} from './utils/provenanceHash';
import { appendAuditTrailEntry, sanitizeAuditTrail } from './utils/auditTrail';
import {
  createIndependentDefaultClip,
  normalizeStereoSyncConfig,
  resolveEffectiveClipCam2,
} from './utils/stereoSync';
import {
  fuseStereoCameraStreams,
  autoAlignCam2OriginToCam1AtTau0,
  buildCameraMetricFromLegacy,
} from './utils/stereoTemporalFusion';
import {
  commitStereoSyncState,
  refuseTracksForStereoConfig,
} from './utils/stereoAnchorCommit';
import {
  extractPtsFromUnifiedSource,
  extractMp4PtsFromFile,
} from './utils/videoPtsExtractor';
import { nextDeterministicUiId } from './utils/diagnosticLog';
import {
  ACCEPTED_VIDEO_ACCEPT_STRING,
  extractVideoFromArchive,
  probeVideoMetadata,
  VideoMetadataProbeResult,
} from './utils/videoFormats';
import {
  serializeProject,
  serializeAndValidateTrk,
  exportProjectToOspXml,
  buildProjectDiagnosticReport,
  formatProjectStageError,
  validateAndParseProject,
  ingestWorkstationFile,
  saveProjectToFolderOrBundle,
  saveSessionToLocalStorage,
  loadSynchronousSessionSnapshot,
  saveWorkspaceToIndexedDB,
  loadWorkspaceFromIndexedDB,
  saveWorkspaceMediaToIndexedDB,
  findCachedVideoForProject,
  clearSavedWorkspaceSession,
  shouldBypassIndexedDBCache,
} from './utils/projectPersistence';
import { mediaDiagnostics } from './utils/mediaDiagnostics';
import { performanceWatchdog } from './utils/performanceWatchdog';
import {
  IDLE_AUTOSAVE_DEBOUNCE_MS,
  applyProjectMutationEvent,
  createInitialProjectRevisionState,
  hasUnsavedProjectChanges,
  markProjectRevisionSaved,
  shouldScheduleIdleAutoSave,
  type ProjectRevisionState,
} from './utils/projectRevision';
import {
  CheckCircle2,
  AlertTriangle,
  Maximize2,
  Minimize2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  ArrowLeftRight,
  GripVertical,
  GripHorizontal,
  Video,
  Activity,
  Compass,
  Table as TableIcon,
} from 'lucide-react';

interface ElectronProjectBridgeApi {
  isAvailable: boolean;
  saveProjectAtomic: (payload: {
    content: string;
    defaultFileName?: string;
    targetPath?: string;
    forceSaveAs?: boolean;
    formatKind?: 'json' | 'xml';
  }) => Promise<{
    success: boolean;
    cancelled?: boolean;
    filePath?: string;
    fileName?: string;
    byteLength?: number;
    fileSha256?: string;
    error?: string;
  }>;
  openProjectDialog: () => Promise<{
    success: boolean;
    cancelled?: boolean;
    filePath?: string;
    fileName?: string;
    arrayBuffer?: ArrayBuffer;
    error?: string;
  }>;
  readRecentProject: (filePath: string) => Promise<{
    success: boolean;
    filePath?: string;
    fileName?: string;
    arrayBuffer?: ArrayBuffer;
    error?: string;
  }>;
  setProjectDirtyState?: (payload: {
    dirty: boolean;
    recoveryJson?: string;
    defaultFileName?: string;
  }) => void;
  onBeforeCloseSaveRequest?: (callback: () => void) => () => void;
  respondCloseSaveResult?: (payload: { saved: boolean }) => void;
  writeCrashLog?: (payload: { category: string; detail: unknown }) => void;
}

const RECENT_PROJECTS_STORAGE_KEY = 'tracker_recent_projects_v1';

function getElectronProjectBridge(): ElectronProjectBridgeApi | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as Window & { electronProjectBridge?: ElectronProjectBridgeApi };
  return w.electronProjectBridge?.isAvailable ? w.electronProjectBridge : undefined;
}

function loadRecentProjectsFromStorage(): RecentProjectItem[] {
  try {
    const raw = localStorage.getItem(RECENT_PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is RecentProjectItem => Boolean(item && typeof item.fileName === 'string'))
      .slice(0, 8);
  } catch {
    return [];
  }
}

export const App: React.FC = () => {
  // Strict hydration lock: prevents any auto-save useEffect from overwriting user work
  // before synchronous LocalStorage + asynchronous IndexedDB restoration finishes.
  const isHydratedRef = useRef<boolean>(false);
  const [isRestoringSession, setIsRestoringSession] = useState<boolean>(true);
  const [pendingRelinkCam1Name, setPendingRelinkCam1Name] = useState<string | null>(null);
  const [pendingRelinkCam2Name, setPendingRelinkCam2Name] = useState<string | null>(null);
  const relinkCam1InputRef = useRef<HTMLInputElement | null>(null);
  const relinkCam2InputRef = useRef<HTMLInputElement | null>(null);
  const hiddenOpenProjectInputRef = useRef<HTMLInputElement | null>(null);
  const currentProjectFilePathRef = useRef<string | null>(null);
  const [projectFileError, setProjectFileError] = useState<ProjectFileErrorModalState | null>(null);
  const [recentProjects, setRecentProjects] = useState<RecentProjectItem[]>(() =>
    loadRecentProjectsFromStorage()
  );

  const recordRecentProject = useCallback((item: RecentProjectItem) => {
    setRecentProjects((prev) => {
      const key = item.filePath || item.fileName;
      const next = [
        item,
        ...prev.filter((p) => (p.filePath || p.fileName) !== key),
      ].slice(0, 8);
      try {
        localStorage.setItem(RECENT_PROJECTS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota
      }
      return next;
    });
  }, []);

  // Synchronously load any auto-saved session from localStorage so refreshing or reopening
  // never wipes user work or overwrites it with SAMPLE_EXPERIMENTS[0].
  const initialRestoredSessionRef = useRef<ReturnType<typeof loadSynchronousSessionSnapshot> | undefined>(undefined);
  if (initialRestoredSessionRef.current === undefined) {
    initialRestoredSessionRef.current = loadSynchronousSessionSnapshot();
  }
  const initialSession = initialRestoredSessionRef.current;

  const resolveInitialExperiment = (): SampleExperiment => {
    if (initialSession) {
      const matchedSample = SAMPLE_EXPERIMENTS.find(
        (s) => s.id === initialSession.currentExpId
      );
      if (matchedSample) {
        return {
          ...matchedSample,
          title: initialSession.experimentTitle || matchedSample.title,
          calibration: initialSession.calibration || matchedSample.calibration,
          axes: initialSession.axes || matchedSample.axes,
          clip: initialSession.clip || matchedSample.clip,
          triangulation: initialSession.triangulation || matchedSample.triangulation,
        };
      }
      return {
        ...SAMPLE_EXPERIMENTS[0],
        id: initialSession.currentExpId || 'restored-session',
        title: initialSession.experimentTitle || 'Restored Project',
        description: `Restored workspace (${initialSession.experimentTitle || 'Session'})`,
        category: 'custom',
        videoUrl: initialSession.camera1?.videoUrl || '',
        videoUrlCam2: initialSession.camera2?.videoUrl || '',
        syntheticType: initialSession.syntheticType ?? (initialSession.camera1?.videoUrl ? undefined : SAMPLE_EXPERIMENTS[0].syntheticType),
        is3D: initialSession.analysisMode === '3D',
        calibration: initialSession.calibration || SAMPLE_EXPERIMENTS[0].calibration,
        axes: initialSession.axes || SAMPLE_EXPERIMENTS[0].axes,
        clip: initialSession.clip || SAMPLE_EXPERIMENTS[0].clip,
        triangulation: initialSession.triangulation || SAMPLE_EXPERIMENTS[0].triangulation,
      };
    }
    return SAMPLE_EXPERIMENTS[0];
  };

  const initialExpObj = resolveInitialExperiment();

  // Current experiment
  const [currentExp, setCurrentExp] = useState<SampleExperiment>(initialExpObj);
  const [videoUrl, setVideoUrl] = useState<string>(
    initialSession?.camera1?.videoUrl ?? initialExpObj.videoUrl
  );
  const [videoUrlCam2, setVideoUrlCam2] = useState<string>(
    initialSession?.camera2?.videoUrl ?? (initialExpObj.videoUrlCam2 || '')
  );
  const [isSynthetic, setIsSynthetic] = useState<boolean>(
    initialSession?.isSynthetic !== undefined
      ? initialSession.isSynthetic
      : Boolean(initialExpObj.syntheticType)
  );

  // Active uploaded local video File references (persisted in IndexedDB & bundled into .zip exports)
  const activeVideoFileCam1Ref = useRef<File | null>(null);
  const activeVideoFileCam2Ref = useRef<File | null>(null);
  const lastProbedVideoUrlCam1Ref = useRef<string>('');
  const lastProbedVideoUrlCam2Ref = useRef<string>('');

  // Analysis mode: 2D Single Video, 3D Stereo Video, or Monocular 6-DOF Store Separation
  const [analysisMode, setAnalysisMode] = useState<'2D' | '3D' | '6DOF'>(
    initialSession?.analysisMode ?? (SAMPLE_EXPERIMENTS[0].is3D ? '3D' : '2D')
  );
  const [aviLoader, setAviLoader] = useState<UnifiedFrameSource | null>(null);
  const [aviLoaderCam2, setAviLoaderCam2] = useState<UnifiedFrameSource | null>(null);
  const aviLoaderRef = useRef<UnifiedFrameSource | null>(null);
  const aviLoaderCam2Ref = useRef<UnifiedFrameSource | null>(null);
  const [codecDiagnosticCam1, setCodecDiagnosticCam1] = useState<CodecDiagnosticNotice | null>(null);
  const [codecDiagnosticCam2, setCodecDiagnosticCam2] = useState<CodecDiagnosticNotice | null>(null);
  const [pendingMrawCam1, setPendingMrawCam1] = useState<PendingMrawDescriptor | null>(null);
  const [pendingMrawCam2, setPendingMrawCam2] = useState<PendingMrawDescriptor | null>(null);
  const [active3DPasteCam, setActive3DPasteCam] = useState<'cam1' | 'cam2'>('cam1');
  const [transcodeProgress, setTranscodeProgress] = useState<{ percent: number; text: string } | null>(null);
  // Revision #4: Abort handle for any active DualFrameDecodeBarrier playback loop before loading a new project
  const activeDualPlaybackAbortRef = useRef<(() => void) | null>(null);
  // Revision #2: Unified event-time seek request dispatched from PlotView / TableView to DualVideoPlayerView
  const stereoSeekSeqRef = useRef<number>(1);
  const [stereoSeekRequest, setStereoSeekRequest] = useState<{
    id: number;
    tauSec: number;
    cam1Frame?: number;
    cam2Frame?: number;
  } | null>(null);

  const replaceFrameLoader = useCallback(
    (slot: 'cam1' | 'cam2', next: UnifiedFrameSource | null) => {
      if (slot === 'cam1') {
        if (aviLoaderRef.current && aviLoaderRef.current !== next) {
          aviLoaderRef.current.dispose();
        }
        aviLoaderRef.current = next;
        setAviLoader(next);
      } else {
        if (aviLoaderCam2Ref.current && aviLoaderCam2Ref.current !== next) {
          aviLoaderCam2Ref.current.dispose();
        }
        aviLoaderCam2Ref.current = next;
        setAviLoaderCam2(next);
      }
    },
    []
  );

  // Calibration
  const [calibration, setCalibration] = useState<Calibration>(
    initialSession?.calibration || SAMPLE_EXPERIMENTS[0].calibration
  );

  // Coordinate Axes
  const [axes, setAxes] = useState<CoordinateAxes>(
    initialSession?.axes || SAMPLE_EXPERIMENTS[0].axes
  );

  // 3D Triangulation Config
  const [triangulation, setTriangulation] = useState<TriangulationConfig>(
    initialSession?.triangulation ||
      SAMPLE_EXPERIMENTS[0].triangulation || {
        method: 'orthogonal-front-side',
        pixelsPerMeterCam1: 240,
        pixelsPerMeterCam2: 240,
        originCam1: { x: 120, y: 380 },
        originCam2: { x: 120, y: 380 },
        baselineMeters: 1.2,
        convergenceAngleDeg: 90,
        calibrated: true,
        meanResidualMeters: 0.002,
      }
  );

  // Clip settings
  const [clip, setClip] = useState<ClipSettings>(
    initialSession?.clip || SAMPLE_EXPERIMENTS[0].clip
  );

  // Lifted Monocular 6-DOF Leica ACS Survey State (persisted in .trk / .zip / Auto-Save)
  const [sixDofState, setSixDofState] = useState<SavedProjectData['sixDofState']>(
    initialSession?.sixDofState
  );
  const [sixDofHydrationRevision, setSixDofHydrationRevision] = useState<number>(0);

  // Versioned Metrology Standards Profile (persisted in ProjectSchemaV2)
  const [metrologyProfile, setMetrologyProfile] = useState<MetrologyStandardsProfile>(() =>
    resolveMetrologyStandardsProfile(initialSession?.metrologyProfile)
  );

  // Batch II: CSIR-NPL Traceability, Ambient Range Physics, SHA-256 Provenance & IST Audit Trail
  const [traceability, setTraceability] = useState<MetrologicalTraceabilityRecord>(
    () =>
      sanitizeTraceabilityRecord(initialSession?.traceability) ?? {
        ...createDefaultTraceabilityRecord(),
        nominalLengthM:
          initialSession?.calibration?.realLength ?? SAMPLE_EXPERIMENTS[0].calibration.realLength,
      }
  );
  const [ambientEnvironment, setAmbientEnvironment] = useState<AmbientRangeEnvironment>(
    () =>
      sanitizeAmbientEnvironment(initialSession?.ambientEnvironment) ?? {
        ...DEFAULT_AMBIENT_ENVIRONMENT,
      }
  );
  const [provenanceHashes, setProvenanceHashes] = useState<ProvenanceHashRecord>(
    () => sanitizeProvenanceHashes(initialSession?.provenanceHashes) ?? {}
  );
  const [hashProgress, setHashProgress] = useState<{ cam1?: number | null; cam2?: number | null }>({});
  const [auditTrail, setAuditTrail] = useState<AuditTrailEntry[]>(
    () => sanitizeAuditTrail(initialSession?.auditTrail) ?? []
  );
  const cam1HashAbortRef = useRef<AbortController | null>(null);
  const cam2HashAbortRef = useRef<AbortController | null>(null);

  const localSoundSpeedMps = React.useMemo(
    () => computeLocalSpeedOfSoundMps(ambientEnvironment),
    [ambientEnvironment]
  );

  const thermalScaleFactor = React.useMemo(
    () =>
      evaluateThermalScaleCorrection({
        nominalLengthM: 1.0,
        ambientTempC: ambientEnvironment.ambientTempC,
        scaleBarMaterial: traceability.scaleBarMaterial,
        profile: metrologyProfile,
      }).thermalScaleFactor,
    [ambientEnvironment.ambientTempC, traceability.scaleBarMaterial, metrologyProfile]
  );

  const appendAuditEntry = useCallback(
    (category: AuditActionCategory, summary: string, statePayload: unknown) => {
      const stateHash = computeCanonicalObjectSha256Hex(statePayload);
      setAuditTrail((prev) =>
        appendAuditTrailEntry(prev, {
          analystId: 'Range Analyst',
          category,
          summary,
          statePayload,
        })
      );
      setProvenanceHashes((prev) => ({
        ...prev,
        projectCanonicalSha256: stateHash,
      }));
    },
    []
  );

  const handleBistExecuted = useCallback(
    (report: BistSuiteReport) => {
      appendAuditEntry(
        'SOLVER_RUN',
        `Executed On-Site BIST (${report.passedCount}/${report.totalCount} PASS, ${report.profileId})`,
        {
          suiteVersion: report.suiteVersion,
          profileId: report.profileId,
          overallPassed: report.overallPassed,
          canonicalReportSha256: report.canonicalReportSha256,
        }
      );
    },
    [appendAuditEntry]
  );

  const handleBistExported = useCallback(
    (format: 'json' | 'html', fileName: string, report: BistSuiteReport) => {
      appendAuditEntry(
        'EXPORT',
        `Exported BIST Qualification ${format.toUpperCase()} (${fileName})`,
        {
          format,
          fileName,
          canonicalReportSha256: report.canonicalReportSha256,
        }
      );
    },
    [appendAuditEntry]
  );

  const startBackgroundVideoHash = useCallback((slot: 'cam1' | 'cam2', file: File) => {
    const abortRef = slot === 'cam1' ? cam1HashAbortRef : cam2HashAbortRef;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setHashProgress((prev) => ({ ...prev, [slot]: 0 }));
    void computeFileSha256Hex(file, {
      signal: controller.signal,
      onProgress: (fraction) => {
        if (!controller.signal.aborted) {
          setHashProgress((prev) => ({ ...prev, [slot]: Math.round(fraction * 100) }));
        }
      },
    })
      .then((digest) => {
        if (controller.signal.aborted) return;
        setHashProgress((prev) => ({ ...prev, [slot]: 100 }));
        setProvenanceHashes((prev) => ({
          ...prev,
          ...(slot === 'cam1'
            ? {
                cam1VideoSha256: digest,
                cam1VideoFilename: file.name,
                cam1VideoBytes: file.size,
              }
            : {
                cam2VideoSha256: digest,
                cam2VideoFilename: file.name,
                cam2VideoBytes: file.size,
              }),
        }));
      })
      .catch((err) => {
        if (err && (err.name === 'AbortError' || controller.signal.aborted)) {
          return;
        }
        setHashProgress((prev) => ({ ...prev, [slot]: null }));
      });
  }, []);

  useEffect(() => {
    return () => {
      cam1HashAbortRef.current?.abort();
      cam2HashAbortRef.current?.abort();
    };
  }, []);

  // Playback / scrubber frame (Cam 1 & persisted Cam 2)
  const [currentFrame, setCurrentFrame] = useState<number>(
    initialSession?.currentFrame ?? initialSession?.clip?.startFrame ?? 0
  );
  const [currentFrameCam2, setCurrentFrameCam2] = useState<number>(
    initialSession?.currentFrameCam2 ?? initialSession?.triangulation?.clipCam2?.startFrame ?? 0
  );
  const currentFrameRef = useRef<number>(currentFrame);
  currentFrameRef.current = currentFrame;
  const currentFrameCam2Ref = useRef<number>(currentFrameCam2);
  currentFrameCam2Ref.current = currentFrameCam2;

  const [isVideoPlaying, setIsVideoPlaying] = useState<boolean>(false);
  const [isPointerDragging, setIsPointerDragging] = useState<boolean>(false);

  // Dirty-state revision tracking: increments ONLY on real data mutations, NEVER on currentFrame ticks
  const [revisionState, setRevisionState] = useState<ProjectRevisionState>(() =>
    createInitialProjectRevisionState()
  );
  const revisionStateRef = useRef<ProjectRevisionState>(revisionState);
  revisionStateRef.current = revisionState;
  const skipNextRevisionBumpRef = useRef<boolean>(true);
  const lastAutoSavedRevisionRef = useRef<number>(0);
  const hasUnsavedChanges = hasUnsavedProjectChanges(revisionState);

  useEffect(() => {
    performanceWatchdog.start();
    return () => {
      performanceWatchdog.stop();
    };
  }, []);

  const [restoredFrameCam2, setRestoredFrameCam2] = useState<{ id: number; frame: number } | null>(
    initialSession?.currentFrameCam2 !== undefined
      ? { id: 0, frame: initialSession.currentFrameCam2 }
      : null
  );

  // Tracks / Point Masses
  const [tracks, setTracks] = useState<Track[]>(() => {
    if (initialSession && Array.isArray(initialSession.tracks) && initialSession.tracks.length > 0) {
      return initialSession.tracks;
    }

    const defaultExp = SAMPLE_EXPERIMENTS[0];
    const initialSteps: PointStep[] = (defaultExp.samplePoints || []).map((pt) => {
      const world = pixelToWorld(pt.px, pt.py, defaultExp.axes, defaultExp.calibration);
      const time = (pt.frame - defaultExp.clip.startFrame) * (1 / defaultExp.clip.fps);
      const fps2 = defaultExp.triangulation?.fpsCam2 || defaultExp.clip.fps;
      const offset = defaultExp.triangulation?.timeOffsetCam2Sec || 0;
      return {
        frame: pt.frame,
        time,
        px: pt.px,
        py: pt.py,
        cam1: { px: pt.px, py: pt.py },
        cam2: pt.cam2Px !== undefined && pt.cam2Py !== undefined ? { px: pt.cam2Px, py: pt.cam2Py } : undefined,
        cam1Px: pt.px,
        cam1Py: pt.py,
        cam2Px: pt.cam2Px,
        cam2Py: pt.cam2Py,
        cam1Time: time,
        cam2Time: time - offset,
        cam2Frame: Math.round((time - offset) * fps2),
        isInterpolatedCam1: false,
        isInterpolatedCam2: (pt as any).isInterpolatedCam2 ?? false,
        temporalDeltaSeconds: (pt as any).temporalDeltaSeconds ?? 0,
        x: world.x,
        y: world.y,
        z: pt.z,
      };
    });

    const computed = defaultExp.is3D
      ? computeKinematics3D(initialSteps, 0.1)
      : computeKinematics(initialSteps, 0.1);

    return [
      {
        id: 'track-1',
        name: 'Mass A',
        color: '#3b82f6',
        mass: 0.1,
        footprint: 'circle',
        steps: computed,
        visible: true,
        showVectors: true,
        showTrails: true,
        showLabels: true,
      },
    ];
  });

  const [activeTrackId, setActiveTrackId] = useState<string>(
    initialSession?.activeTrackId || initialSession?.tracks?.[0]?.id || 'track-1'
  );

  // Six-Channel Graphing Configuration State (Requirement 9: Full Persistence)
  const [graphConfig, setGraphConfig] = useState<GraphConfig>(() => {
    if (initialSession?.graphConfig) {
      return { ...DEFAULT_GRAPH_CONFIG, ...initialSession.graphConfig };
    }
    try {
      const saved = localStorage.getItem('tracker_graph_config_v2');
      if (saved) {
        return { ...DEFAULT_GRAPH_CONFIG, ...JSON.parse(saved) };
      }
    } catch {
      // ignore
    }
    return { ...DEFAULT_GRAPH_CONFIG };
  });

  // Reference Sensor CSV Overlay state (shared across PlotView, TableView & PDF export)
  const [referenceSensorCsv, setReferenceSensorCsv] = useState<ReferenceSensorCsvDataset | null>(
    () => initialSession?.referenceSensorCsv ?? null
  );

  const handleUpdateGraphConfig = useCallback(
    (updates: Partial<GraphConfig>) => {
      setGraphConfig((prev) => {
        const next = { ...prev, ...updates };
        try {
          localStorage.setItem('tracker_graph_config_v2', JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
      if (updates.filterConfig) {
        appendAuditEntry(
          'FILTER_CHANGE',
          `Filter updated: ${updates.filterConfig.type} (win=${updates.filterConfig.windowSize ?? 7}, fc=${updates.filterConfig.cutoffHz ?? 45} Hz)`,
          { filterConfig: updates.filterConfig }
        );
      }
    },
    [appendAuditEntry]
  );

  // Display toggles
  const [showTrails, setShowTrails] = useState<boolean>(true);
  const [showVectors, setShowVectors] = useState<boolean>(true);
  const [showLoupe, setShowLoupe] = useState<boolean>(false);
  const [autoAdvance, setAutoAdvance] = useState<boolean>(true);

  // Layout switcher: default to split-3d when 3D is active
  const [layout, setLayout] = useState<ViewLayout>(() => {
    const mode = initialSession?.analysisMode ?? (SAMPLE_EXPERIMENTS[0].is3D ? '3D' : '2D');
    return mode === '3D' ? 'split-3d' : 'split';
  });

  // Interactive Draggable Split-Pane State (persisted to localStorage)
  const [leftPaneWidthPct, setLeftPaneWidthPct] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('tracker_split_left_width_pct');
      if (saved) return Math.max(18, Math.min(85, Number(saved) || 50));
    } catch {
      // ignore
    }
    return 50;
  });

  const [topRightHeightPct, setTopRightHeightPct] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('tracker_split_top_right_height_pct');
      if (saved) return Math.max(15, Math.min(85, Number(saved) || 55));
    } catch {
      // ignore
    }
    return 55;
  });

  const [leftTopHeightPct, setLeftTopHeightPct] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('tracker_split_left_top_height_pct');
      if (saved) return Math.max(15, Math.min(85, Number(saved) || 55));
    } catch {
      // ignore
    }
    return 55;
  });

  const [maximizedPanel, setMaximizedPanel] = useState<
    'none' | 'video' | '3d' | 'graph' | 'table'
  >('none');
  const [isTableCollapsed, setIsTableCollapsed] = useState<boolean>(false);
  const [isLeftPaneCollapsed, setIsLeftPaneCollapsed] = useState<boolean>(false);
  const [isRightPaneCollapsed, setIsRightPaneCollapsed] = useState<boolean>(false);
  const [isPanesSwapped, setIsPanesSwapped] = useState<boolean>(false);

  const mainStageRef = useRef<HTMLElement | null>(null);
  const rightPaneRef = useRef<HTMLDivElement | null>(null);
  const leftPaneRef = useRef<HTMLDivElement | null>(null);

  const updateLeftPaneWidth = useCallback((pct: number) => {
    const clamped = Math.max(18, Math.min(85, Math.round(pct * 10) / 10));
    setLeftPaneWidthPct(clamped);
    try {
      localStorage.setItem('tracker_split_left_width_pct', String(clamped));
    } catch {
      // ignore
    }
  }, []);

  const updateTopRightHeight = useCallback((pct: number) => {
    const clamped = Math.max(15, Math.min(85, Math.round(pct * 10) / 10));
    setTopRightHeightPct(clamped);
    try {
      localStorage.setItem('tracker_split_top_right_height_pct', String(clamped));
    } catch {
      // ignore
    }
  }, []);

  const updateLeftTopHeight = useCallback((pct: number) => {
    const clamped = Math.max(15, Math.min(85, Math.round(pct * 10) / 10));
    setLeftTopHeightPct(clamped);
    try {
      localStorage.setItem('tracker_split_left_top_height_pct', String(clamped));
    } catch {
      // ignore
    }
  }, []);

  // One-Click Workflow Focus Preset Switcher
  const handleLayoutChange = useCallback(
    (nextLayout: ViewLayout) => {
      setLayout(nextLayout);
      setMaximizedPanel('none');
      setIsLeftPaneCollapsed(false);
      setIsRightPaneCollapsed(false);

      if (nextLayout === 'video-only') {
        // Video Tracking Focus: 100% Video Canvas (or 85% when mini inspector expanded)
        updateLeftPaneWidth(85);
      } else if (nextLayout === 'video-plot') {
        // Graph & Telemetry Focus: 24% Live Video Reference Monitor + 76% Graph Inspector + Collapsed Table Status Bar
        updateLeftPaneWidth(24);
        setIsTableCollapsed(true);
        handleUpdateGraphConfig({ showSettingsDrawer: false });
      } else if (nextLayout === 'split') {
        // Balanced Split View: 50% / 50%
        updateLeftPaneWidth(50);
        updateTopRightHeight(55);
        setIsTableCollapsed(false);
      } else if (nextLayout === 'split-3d') {
        // Quad Telemetry Grid: 50% / 50%
        updateLeftPaneWidth(50);
        updateLeftTopHeight(55);
        updateTopRightHeight(55);
        setIsTableCollapsed(false);
      } else if (nextLayout === 'trajectory-3d') {
        updateLeftPaneWidth(55);
        updateTopRightHeight(55);
        setIsTableCollapsed(false);
      } else if (nextLayout === 'video-table') {
        updateLeftPaneWidth(50);
        setIsTableCollapsed(false);
      }
    },
    [updateLeftPaneWidth, updateTopRightHeight, updateLeftTopHeight, handleUpdateGraphConfig]
  );

  // Vertical Splitter Drag Handler (18% Left / 82% Right to 85% Left / 15% Right)
  const handleStartVerticalSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsPointerDragging(true);
    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!mainStageRef.current) return;
      const rect = mainStageRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const relX = moveEvent.clientX - rect.left;
      const rawPct = (relX / rect.width) * 100;
      const targetPct = isPanesSwapped ? 100 - rawPct : rawPct;
      updateLeftPaneWidth(targetPct);
    };
    const handleMouseUp = () => {
      setIsPointerDragging(false);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  // Horizontal Splitter Drag Handler (Right Telemetry Pane: Graph vs Table)
  const handleStartRightHorizontalDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsPointerDragging(true);
    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!rightPaneRef.current) return;
      const rect = rightPaneRef.current.getBoundingClientRect();
      if (rect.height <= 0) return;
      const relY = moveEvent.clientY - rect.top;
      updateTopRightHeight((relY / rect.height) * 100);
    };
    const handleMouseUp = () => {
      setIsPointerDragging(false);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  // Horizontal Splitter Drag Handler (Left Visual Pane in Quad Mode: Video vs 3D Viewport)
  const handleStartLeftHorizontalDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsPointerDragging(true);
    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!leftPaneRef.current) return;
      const rect = leftPaneRef.current.getBoundingClientRect();
      if (rect.height <= 0) return;
      const relY = moveEvent.clientY - rect.top;
      updateLeftTopHeight((relY / rect.height) * 100);
    };
    const handleMouseUp = () => {
      setIsPointerDragging(false);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  // Tracker OSP Safety: require Shift+Click to mark points (prevents accidental clicks from adding points)
  const [requireShiftToMark, setRequireShiftToMark] = useState<boolean>(true);

  // Modals
  const [isCalModalOpen, setIsCalModalOpen] = useState(false);
  const [isClipModalOpen, setIsClipModalOpen] = useState(false);
  const [isTrackManagerOpen, setIsTrackManagerOpen] = useState(false);
  const [isTriModalOpen, setIsTriModalOpen] = useState(false);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const [isFormatsModalOpen, setIsFormatsModalOpen] = useState(false);
  const [formatsModalInitialTab, setFormatsModalInitialTab] = useState<FormatsModalTab>('catalog');
  const [formatWarningProbe, setFormatWarningProbe] = useState<VideoMetadataProbeResult | null>(null);
  const [isDownloadExeOpen, setIsDownloadExeOpen] = useState(false);
  const [isShortcutsModalOpen, setIsShortcutsModalOpen] = useState(false);
  const [isReportModalOpen, setIsReportModalOpen] = useState(false);
  const [isMonocular6DoFOpen, setIsMonocular6DoFOpen] = useState(false);
  const [isAutoTrackerOpen, setIsAutoTrackerOpen] = useState(false);
  const [isMetrologyAuditOpen, setIsMetrologyAuditOpen] = useState(false);
  const [isBistModalOpen, setIsBistModalOpen] = useState(false);
  const [metrologyAuditPanel, setMetrologyAuditPanel] = useState<'panel1' | 'panel2'>('panel1');
  const [videoSnapshotUrl, setVideoSnapshotUrl] = useState<string | null>(null);
  const snapshotGetterRef = useRef<(() => string | null) | null>(null);
  const batchFrameExtractorRef = useRef<((frameIndex: number) => Promise<string | null>) | null>(null);
  const graphSnapshotGetterRef = useRef<(() => Promise<ReportSnapshotItem[]>) | null>(null);
  const spatial3DSnapshotGetterRef = useRef<(() => Promise<ReportSnapshotItem | null>) | null>(null);
  const [reportSnapshots, setReportSnapshots] = useState<ReportSnapshotItem[]>([]);

  // Save / project notification toast
  const [saveToast, setSaveToast] = useState<{
    message: string;
    sub?: string;
    variant?: 'info' | 'warning';
  } | null>(null);
  const saveToastTimerRef = useRef<NodeJS.Timeout | null>(null);

  const showToast = useCallback(
    (message: string, sub?: string, variant: 'info' | 'warning' = 'info') => {
      setSaveToast({ message, sub, variant });
      if (saveToastTimerRef.current) clearTimeout(saveToastTimerRef.current);
      saveToastTimerRef.current = setTimeout(
        () => setSaveToast(null),
        variant === 'warning' ? 5500 : 3500
      );
    },
    []
  );

  // Object URL lifecycle management to prevent memory leaks and dangling media streams
  const activeBlobUrlCam1Ref = useRef<string | null>(null);
  const activeBlobUrlCam2Ref = useRef<string | null>(null);
  const pendingRevokeUrlsRef = useRef<Set<string>>(new Set());

  const registerBlobUrl = useCallback((newUrl: string, target: 'cam1' | 'cam2' = 'cam1') => {
    const oldUrl = target === 'cam1' ? activeBlobUrlCam1Ref.current : activeBlobUrlCam2Ref.current;
    if (oldUrl && oldUrl.startsWith('blob:') && oldUrl !== newUrl) {
      pendingRevokeUrlsRef.current.add(oldUrl);
      setTimeout(() => {
        if (pendingRevokeUrlsRef.current.has(oldUrl)) {
          pendingRevokeUrlsRef.current.delete(oldUrl);
          try {
            URL.revokeObjectURL(oldUrl);
          } catch {
            // ignore
          }
        }
      }, 2500);
    }

    if (target === 'cam1') {
      activeBlobUrlCam1Ref.current = newUrl.startsWith('blob:') ? newUrl : null;
    } else {
      activeBlobUrlCam2Ref.current = newUrl.startsWith('blob:') ? newUrl : null;
    }
  }, []);

  // Cleanup object URLs on unmount
  useEffect(() => {
    return () => {
      pendingRevokeUrlsRef.current.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      });
      pendingRevokeUrlsRef.current.clear();
      if (activeBlobUrlCam1Ref.current && activeBlobUrlCam1Ref.current.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(activeBlobUrlCam1Ref.current);
        } catch {
          // ignore
        }
      }
      if (activeBlobUrlCam2Ref.current && activeBlobUrlCam2Ref.current.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(activeBlobUrlCam2Ref.current);
        } catch {
          // ignore
        }
      }
      if (aviLoaderRef.current) {
        aviLoaderRef.current.dispose();
        aviLoaderRef.current = null;
      }
      if (aviLoaderCam2Ref.current) {
        aviLoaderCam2Ref.current.dispose();
        aviLoaderCam2Ref.current = null;
      }
    };
  }, []);

  const handleAddReportSnapshots = useCallback(
    (items: ReportSnapshotItem[]) => {
      if (!items || items.length === 0) return;
      setReportSnapshots((prev) => [...prev, ...items]);
    },
    []
  );

  const handleSnapToReport = useCallback(
    (snap: Omit<ReportSnapshotItem, 'id' | 'included' | 'layout'>) => {
      const item: ReportSnapshotItem = {
        ...snap,
        id: nextDeterministicUiId('snap'),
        included: true,
        layout:
          snap.kind === 'trajectory-graph' || snap.kind === 'spatial-3d'
            ? 'full-1up'
            : 'pair-2up',
      };
      setReportSnapshots((prev) => [...prev, item]);
      showToast(
        `Queued Snapshot: ${item.title}`,
        `Open PDF Report Builder to curate & export (${item.kind}).`
      );
    },
    [showToast]
  );

  const handleUpdateReportSnapshot = useCallback(
    (id: string, patch: Partial<ReportSnapshotItem>) => {
      setReportSnapshots((prev) =>
        prev.map((s) => (s.id === id ? { ...s, ...patch } : s))
      );
    },
    []
  );

  const handleRemoveReportSnapshot = useCallback((id: string) => {
    setReportSnapshots((prev) => prev.filter((s) => s.id !== id));
  }, []);

  const handleReorderReportSnapshot = useCallback(
    (id: string, direction: 'up' | 'down') => {
      setReportSnapshots((prev) => {
        const idx = prev.findIndex((s) => s.id === id);
        if (idx < 0) return prev;
        const target = direction === 'up' ? idx - 1 : idx + 1;
        if (target < 0 || target >= prev.length) return prev;
        const copy = [...prev];
        const [moved] = copy.splice(idx, 1);
        copy.splice(target, 0, moved);
        return copy;
      });
    },
    []
  );

  const handleClearReportSnapshots = useCallback(() => {
    setReportSnapshots([]);
  }, []);

  const handleApplyLayoutToAllSnapshots = useCallback(
    (layoutVal: ReportSnapshotLayout) => {
      setReportSnapshots((prev) => prev.map((s) => ({ ...s, layout: layoutVal })));
    },
    []
  );

  const handleCaptureCurrentVideoSnapshotItem = useCallback(async (): Promise<ReportSnapshotItem | null> => {
    const dataUrl = snapshotGetterRef.current ? snapshotGetterRef.current() : null;
    if (!dataUrl) return null;
    const tSec =
      Math.max(0, currentFrame - (clip.startFrame || 0)) /
      Math.max(0.001, clip.fps || 30);
    return {
      id: nextDeterministicUiId('video-snap'),
      dataUrl,
      mimeType: dataUrl.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
      kind: analysisMode === '3D' ? 'stereo-pair' : 'video-keyframe',
      title:
        analysisMode === '3D'
          ? `Stereo Pair Frame ${currentFrame}`
          : `Annotated Frame ${currentFrame}`,
      caption: `Captured live ${
        analysisMode === '3D' ? 'synchronized stereo' : 'optical'
      } viewport at Frame ${currentFrame} (t = ${tSec.toFixed(4)} s).`,
      frameIndex: currentFrame,
      timestampSec: tSec,
      included: true,
      layout: 'pair-2up',
    };
  }, [analysisMode, clip.fps, clip.startFrame, currentFrame]);

  const handleOpenReportModal = () => {
    if (snapshotGetterRef.current) {
      const snap = snapshotGetterRef.current();
      setVideoSnapshotUrl(snap);
    }
    setIsReportModalOpen(true);
  };

  const handleOpenFormatsModal = (tab: FormatsModalTab = 'catalog') => {
    setFormatsModalInitialTab(tab);
    setIsFormatsModalOpen(true);
  };

  // Recompute world coordinates and kinematics for all tracks when axes or calibration changes (2D).
  // Strictly non-mutating thermal scale evaluation: never alters stored calibration.realLength (L_0).
  const refreshAllTrackKinematics = useCallback(
    (
      currentTracks: Track[],
      currentAxes: CoordinateAxes,
      currentCal: Calibration,
      scaleFactorOverride?: number,
      soundSpeedOverride?: number
    ) => {
      const factor = scaleFactorOverride ?? thermalScaleFactor;
      const evalCal: Calibration =
        Math.abs(factor - 1.0) > 1e-12
          ? { ...currentCal, realLength: currentCal.realLength * factor }
          : currentCal;
      const aLocal = soundSpeedOverride ?? localSoundSpeedMps;
      return currentTracks.map((trk) => {
        const updatedSteps: PointStep[] = trk.steps.map((step) => {
          const world = pixelToWorld(step.px, step.py, currentAxes, evalCal);
          return {
            ...step,
            x: world.x,
            y: world.y,
          };
        });
        return {
          ...trk,
          steps: computeKinematics(updatedSteps, trk.mass, 9.81, aLocal),
        };
      });
    },
    [thermalScaleFactor, localSoundSpeedMps]
  );

  // Toggle or switch analysis mode
  const handleChangeAnalysisMode = (mode: '2D' | '3D' | '6DOF') => {
    setAnalysisMode(mode);
    if (mode === '3D') {
      if (layout === 'split') setLayout('split-3d');
    } else if (mode === '6DOF') {
      if (layout === 'video-only') setLayout('split');
    } else {
      if (layout === 'split-3d' || layout === 'trajectory-3d') setLayout('split');
    }
  };

  // Handle Experiment Selection
  const handleSelectExperiment = (exp: SampleExperiment) => {
    skipNextRevisionBumpRef.current = true;
    setRevisionState((prev) => markProjectRevisionSaved(prev));
    mediaDiagnostics.setSession(exp.id);
    replaceFrameLoader('cam1', null);
    replaceFrameLoader('cam2', null);
    setCodecDiagnosticCam1(null);
    setCodecDiagnosticCam2(null);
    registerBlobUrl('', 'cam1');
    registerBlobUrl('', 'cam2');
    setPendingRelinkCam1Name(null);
    setPendingRelinkCam2Name(null);
    setCurrentExp(exp);
    setVideoUrl(exp.videoUrl);
    setVideoUrlCam2(exp.videoUrlCam2 || '');
    lastProbedVideoUrlCam1Ref.current = '';
    lastProbedVideoUrlCam2Ref.current = '';
    activeVideoFileCam1Ref.current = null;
    activeVideoFileCam2Ref.current = null;
    setIsSynthetic(Boolean(exp.syntheticType));
    setCalibration(exp.calibration);
    setAxes(exp.axes);
    setClip(exp.clip);
    setCurrentFrame(exp.clip.startFrame);

    if (exp.is3D) {
      setAnalysisMode('3D');
      setLayout('split-3d');
      if (exp.triangulation) {
        setTriangulation(exp.triangulation);
      }
    } else {
      setAnalysisMode('2D');
      setLayout('split');
      setTriangulation((prev) => ({
        ...prev,
        clipCam2: undefined,
      }));
    }

    const initialSteps: PointStep[] = (exp.samplePoints || []).map((pt) => {
      const world = pixelToWorld(pt.px, pt.py, exp.axes, exp.calibration);
      const time = (pt.frame - exp.clip.startFrame) * (1 / exp.clip.fps);
      const fps2 = exp.triangulation?.fpsCam2 || exp.clip.fps;
      const offset = exp.triangulation?.timeOffsetCam2Sec || 0;
      return {
        frame: pt.frame,
        time,
        px: pt.px,
        py: pt.py,
        cam1: { px: pt.px, py: pt.py },
        cam2: pt.cam2Px !== undefined && pt.cam2Py !== undefined ? { px: pt.cam2Px, py: pt.cam2Py } : undefined,
        cam1Px: pt.px,
        cam1Py: pt.py,
        cam2Px: pt.cam2Px,
        cam2Py: pt.cam2Py,
        cam1Time: time,
        cam2Time: time - offset,
        cam2Frame: Math.round((time - offset) * fps2),
        isInterpolatedCam1: false,
        isInterpolatedCam2: (pt as any).isInterpolatedCam2 ?? false,
        temporalDeltaSeconds: (pt as any).temporalDeltaSeconds ?? 0,
        x: world.x,
        y: world.y,
        z: pt.z,
      };
    });

    const computed = exp.is3D
      ? computeKinematics3D(initialSteps, 0.1)
      : computeKinematics(initialSteps, 0.1);

    setTracks([
      {
        id: 'track-1',
        name: 'Mass A',
        color: '#3b82f6',
        mass: 0.1,
        footprint: 'circle',
        steps: computed,
        visible: true,
        showVectors: true,
        showTrails: true,
        showLabels: true,
      },
    ]);
    setActiveTrackId('track-1');
    setUndoStack([]);
    setRedoStack([]);
  };

  // Helper to extract video from .trz / .zip archives or pass through regular videos
  const resolveUploadedFile = async (rawFile: File): Promise<File> => {
    const ext = rawFile.name.toLowerCase();
    if (ext.endsWith('.trz') || ext.endsWith('.zip')) {
      try {
        const extracted = await extractVideoFromArchive(rawFile);
        return extracted.videoFile;
      } catch (err) {
        console.warn('Could not extract archive as zip/trz, attempting native loading:', err);
      }
    }
    return rawFile;
  };

  // Handle Custom Media Upload with Unified Multi-Format Engine
  // (.MP4, .MOV, .OGG, .WEBM, .MKV, .AVI, .WMV, .FLV, .GIF, PNG/JPG/BMP/WebP images & numbered sequences, .ZIP, .TRZ, .TRK)
  const commitUnifiedResultToPrimary = (
    result: UniversalVideoLoadResult,
    displayName: string,
    preserveExistingTracks: boolean,
    preserveClipTrims = false
  ) => {
    if (result.pendingMraw) {
      replaceFrameLoader('cam1', null);
      registerBlobUrl('', 'cam1');
      setVideoUrl('');
      setIsSynthetic(false);
      setFormatWarningProbe(null);
      setCodecDiagnosticCam1(null);
      setPendingMrawCam1(result.pendingMraw);
      showToast(
        `Photron .MRAW Awaiting Header (${displayName})`,
        'Attach the matching .cih / .cihx sidecar or enter dimensions in the viewport card.',
        'warning'
      );
      return;
    }

    if (result.requiresDesktopFfmpegBridge && result.diagnostic) {
      replaceFrameLoader('cam1', null);
      registerBlobUrl('', 'cam1');
      setVideoUrl('');
      setIsSynthetic(false);
      setFormatWarningProbe(null);
      setPendingMrawCam1(null);
      setCodecDiagnosticCam1(result.diagnostic);
      showToast(
        `${result.container} (${result.diagnostic.codecFourCC}) Requires FFmpeg`,
        'Browser cannot decode this codec — use the inline FFmpeg command to transcode locally.',
        'warning'
      );
      return;
    }

    const fpsVal = Math.max(1, result.fps && Number.isFinite(result.fps) ? result.fps : 30);
    const totalFramesVal = Math.max(1, result.totalFrames || 1);
    const maxIdx = Math.max(0, totalFramesVal - 1);
    const keepTrims = preserveClipTrims || (preserveExistingTracks && clip.userTrimmed === true);
    const universalClip: ClipSettings = keepTrims
      ? {
          ...clip,
          startFrame: Math.max(0, Math.min(clip.startFrame, maxIdx)),
          endFrame: Math.max(
            Math.max(0, Math.min(clip.startFrame, maxIdx)),
            Math.min(clip.endFrame, maxIdx)
          ),
          totalFrames: totalFramesVal,
          userTrimmed: clip.userTrimmed ?? true,
        }
      : {
          startFrame: preserveExistingTracks ? clip.startFrame : 0,
          endFrame: preserveExistingTracks
            ? Math.max(clip.endFrame, maxIdx)
            : maxIdx,
          stepSize: preserveExistingTracks ? clip.stepSize : 1,
          fps: preserveExistingTracks ? clip.fps : fpsVal,
          captureFps: preserveExistingTracks ? clip.captureFps ?? clip.fps : fpsVal,
          captureFpsManual: preserveExistingTracks ? Boolean(clip.captureFpsManual) : false,
          playbackFps: preserveExistingTracks ? clip.playbackFps ?? clip.containerFps ?? fpsVal : fpsVal,
          containerFps: preserveExistingTracks ? clip.containerFps ?? clip.playbackFps ?? fpsVal : fpsVal,
          containerFpsAuto: preserveExistingTracks ? clip.containerFpsAuto !== false : true,
          containerFpsSource: preserveExistingTracks
            ? clip.containerFpsSource
            : result.frameLoader
              ? 'avi-strh'
              : 'default',
          startTime: preserveExistingTracks ? clip.startTime : 0.0,
          frameDt: preserveExistingTracks ? clip.frameDt : 1 / fpsVal,
          dt: preserveExistingTracks ? clip.dt : 1 / fpsVal,
          totalFrames: preserveExistingTracks ? Math.max(clip.totalFrames, totalFramesVal) : totalFramesVal,
        };

    setPendingRelinkCam1Name(null);
    setPendingMrawCam1(null);
    setCodecDiagnosticCam1(null);
    replaceFrameLoader('cam1', result.frameLoader);
    setFormatWarningProbe(null);
    registerBlobUrl(result.videoUrl, 'cam1');
    setVideoUrl(result.videoUrl);
    setIsSynthetic(false);
    if (!preserveExistingTracks) {
      setCurrentFrame(0);
    } else if (keepTrims) {
      setCurrentFrame((curr) =>
        Math.max(universalClip.startFrame, Math.min(universalClip.endFrame, curr))
      );
    }
    setClip(universalClip);

    if (analysisMode !== '3D' && analysisMode !== '6DOF') {
      setAnalysisMode('2D');
      if (layout === 'split-3d' || layout === 'trajectory-3d') {
        setLayout('split');
      }
    }

    if (!preserveExistingTracks) {
      const uploadSessionId = `custom-${result.container.toLowerCase()}-${Date.now()}`;
      mediaDiagnostics.setSession(uploadSessionId, displayName);
      setCurrentExp({
        id: uploadSessionId,
        title: displayName,
        description: `${result.tierDescription} • ${result.diagnosticsSummary}`,
        category: 'custom',
        videoUrl: result.videoUrl,
        syntheticType: undefined,
        is3D: analysisMode === '3D',
        calibration: { ...calibration },
        axes: { ...axes },
        clip: universalClip,
      });
    } else {
      setCurrentExp((prev) => ({
        ...prev,
        videoUrl: result.videoUrl,
        syntheticType: undefined,
        clip: universalClip,
      }));
    }

    setTracks((prev) => {
      if (prev.some((t) => t.steps && t.steps.length > 0)) {
        return prev;
      }
      return [
        {
          id: 'track-1',
          name: 'Mass A',
          color: '#3b82f6',
          mass: 0.1,
          footprint: 'circle',
          steps: [],
          visible: true,
          showVectors: true,
          showTrails: true,
          showLabels: true,
        },
      ];
    });

    const diskBackedSuffix =
      result.frameLoader?.metadata?.diskBacked ||
      shouldBypassIndexedDBCache(activeVideoFileCam1Ref.current)
        ? ' • Large raw file streaming directly from disk (>250 MB — not copied into browser cache)'
        : '';

    if (result.container === 'IMAGE_SEQUENCE') {
      showToast(
        preserveExistingTracks
          ? `Sequence Relinked: ${displayName} (${totalFramesVal} frames @ ${universalClip.fps} fps)`
          : `Image Sequence Loaded (${totalFramesVal} frames @ ${fpsVal} fps)`,
        `Default 30 fps — customize frame rate in Clip Settings • ${result.width}×${result.height}${diskBackedSuffix}`
      );
    } else if (result.container === 'IMAGE') {
      showToast(
        preserveExistingTracks
          ? `Image Relinked: ${displayName}`
          : `Static Image Loaded (${result.width}×${result.height})`,
        `Single-frame calibration & measurement mode (1 frame)${diskBackedSuffix}`
      );
    } else {
      showToast(
        preserveExistingTracks
          ? `Video Relinked: ${displayName} (${totalFramesVal} frames @ ${universalClip.fps} fps)`
          : `${result.container} Loaded (${totalFramesVal} frames @ ${fpsVal} fps)`,
        `${result.tierDescription} • ${result.width}×${result.height}${diskBackedSuffix}`
      );
    }
  };

  const handleUploadVideo = async (
    rawInput: File | File[],
    preserveExistingTracks = false,
    preserveClipTrims = false
  ) => {
    const fileList = Array.isArray(rawInput) ? rawInput : [rawInput];
    if (fileList.length === 0) return;

    // Multi-file selection (e.g. numbered PNG/JPG/BMP/WebP image sequence)
    if (fileList.length > 1) {
      replaceFrameLoader('cam1', null);
      setCodecDiagnosticCam1(null);
      try {
        const result = await loadUnifiedMediaFiles(
          fileList,
          (percent, statusText) => setTranscodeProgress({ percent, text: statusText }),
          30
        );
        setTranscodeProgress(null);
        commitUnifiedResultToPrimary(
          result,
          `${fileList[0].name} (+${fileList.length - 1} frames)`,
          preserveExistingTracks,
          preserveClipTrims
        );
      } catch (err: any) {
        setTranscodeProgress(null);
        showToast('Media Load Notice', err?.message || 'Could not load selected files.', 'warning');
      }
      return;
    }

    const rawFile = fileList[0];

    // Route .trk / .json / project .zip / zipped image sequences via Universal Magic-Byte Router
    // Always route project files regardless of preserveExistingTracks so relink pickers never feed .trk JSON into video decoders.
    const routed = await ingestWorkstationFile(rawFile);
    if (routed.kind === 'project') {
      if (routed.valid && routed.data) {
        await applyRestoredProjectData(
          routed.data,
          routed.videoFileCam1,
          routed.videoFileCam2,
          rawFile.name
        );
      } else {
        showToast(
          'Project Load Failed',
          routed.error ||
            formatProjectStageError(
              routed.stage || 'Schema Validation',
              routed.errors?.join('; ') || 'Could not parse .trk / .zip project file'
            ),
          'warning'
        );
      }
      return;
    }

    if (routed.kind === 'image-sequence' && routed.zipImageEntries && routed.zipImageEntries.length > 0) {
      replaceFrameLoader('cam1', null);
      setCodecDiagnosticCam1(null);
      activeVideoFileCam1Ref.current = rawFile;
      void saveWorkspaceMediaToIndexedDB('cam1', rawFile, rawFile.name);
      try {
        setTranscodeProgress({ percent: 25, text: `Indexing ${routed.zipImageEntries.length} zipped frames...` });
        const seqLoader = ImageSequenceLoader.fromLazyZipEntries(
          routed.zipImageEntries,
          routed.archiveFileName || rawFile.name,
          preserveClipTrims ? clip.fps || 30 : 30
        );
        const meta = await seqLoader.initialize();
        setTranscodeProgress(null);
        commitUnifiedResultToPrimary(
          {
            tier: 1,
            tierDescription: `Tier 1 Lazy ZIP Image Sequence (${meta.totalFrames} frames @ ${meta.fps} fps)`,
            container: 'IMAGE_SEQUENCE',
            codecFourCC: 'ZIP_IMG',
            videoUrl: '',
            frameLoader: seqLoader,
            usedCodecBridge: false,
            width: meta.width,
            height: meta.height,
            fps: meta.fps,
            totalFrames: meta.totalFrames,
            durationSec: meta.durationSec,
            diagnosticsSummary: `ZIP sequence (${meta.totalFrames} frames, ${meta.width}×${meta.height}, default 30 fps)`,
          },
          rawFile.name,
          preserveExistingTracks,
          preserveClipTrims
        );
      } catch (err: any) {
        setTranscodeProgress(null);
        showToast('Image Sequence Error', err?.message || 'Failed to index zipped image sequence.', 'warning');
      }
      return;
    }

    if (routed.kind === 'tiff-sequence' && routed.zipTiffEntries && routed.zipTiffEntries.length > 0) {
      replaceFrameLoader('cam1', null);
      setCodecDiagnosticCam1(null);
      setPendingMrawCam1(null);
      activeVideoFileCam1Ref.current = rawFile;
      void saveWorkspaceMediaToIndexedDB('cam1', rawFile, rawFile.name);
      try {
        setTranscodeProgress({ percent: 25, text: `Indexing ${routed.zipTiffEntries.length} zipped TIFF frames...` });
        const tiffLoader = TiffSequenceLoader.fromZipEntries(
          routed.zipTiffEntries,
          routed.archiveFileName || rawFile.name,
          preserveClipTrims ? clip.fps || 30 : 30
        );
        const meta = await tiffLoader.initialize();
        setTranscodeProgress(null);
        commitUnifiedResultToPrimary(
          {
            tier: 1,
            tierDescription: `Tier 1E Scientific TIFF ZIP Sequence (${meta.totalFrames} frames @ ${meta.fps} fps, ${meta.bitDepth ?? 16}-bit)`,
            container: 'TIFF',
            codecFourCC: `TIFF${meta.bitDepth ?? 16}`,
            videoUrl: '',
            frameLoader: tiffLoader,
            usedCodecBridge: false,
            width: meta.width,
            height: meta.height,
            fps: meta.fps,
            totalFrames: meta.totalFrames,
            durationSec: meta.durationSec,
            diagnosticsSummary: `ZIP TIFF sequence (${meta.totalFrames} frames, ${meta.width}×${meta.height}, ${meta.bitDepth ?? 16}-bit)`,
          },
          rawFile.name,
          preserveExistingTracks,
          preserveClipTrims
        );
      } catch (err: any) {
        setTranscodeProgress(null);
        showToast('TIFF Sequence Error', err?.message || 'Failed to index zipped TIFF sequence.', 'warning');
      }
      return;
    }

    if (routed.kind === 'photron-pair' && routed.photronPair) {
      replaceFrameLoader('cam1', null);
      setCodecDiagnosticCam1(null);
      setPendingMrawCam1(null);
      activeVideoFileCam1Ref.current = routed.photronPair.mrawFile;
      void saveWorkspaceMediaToIndexedDB('cam1', routed.photronPair.mrawFile, routed.photronPair.mrawFile.name);
      try {
        setTranscodeProgress({ percent: 25, text: `Parsing Photron .CIH & .MRAW (${routed.photronPair.mrawFile.name})...` });
        const mrawLoader = new PhotronMrawLoader(
          routed.photronPair.mrawFile,
          routed.photronPair.cihFile,
          routed.photronPair.mrawFile.name
        );
        const meta = await mrawLoader.initialize();
        setTranscodeProgress(null);
        commitUnifiedResultToPrimary(
          {
            tier: 1,
            tierDescription: `Tier 1F Photron FASTCAM .MRAW (${meta.totalFrames} frames @ ${meta.fps} fps, ${meta.bitDepth ?? 12}-bit)`,
            container: 'MRAW',
            codecFourCC: `MRAW${meta.bitDepth ?? 12}`,
            videoUrl: '',
            frameLoader: mrawLoader,
            usedCodecBridge: false,
            width: meta.width,
            height: meta.height,
            fps: meta.fps,
            totalFrames: meta.totalFrames,
            durationSec: meta.durationSec,
            diagnosticsSummary: `Photron .MRAW + sidecar (${meta.totalFrames} frames, ${meta.width}×${meta.height}, ${meta.fps} fps)`,
          },
          routed.photronPair.mrawFile.name,
          preserveExistingTracks,
          preserveClipTrims
        );
      } catch (err: any) {
        setTranscodeProgress(null);
        showToast('Photron MRAW Error', err?.message || 'Failed to parse Photron .mraw/.cih pair.', 'warning');
      }
      return;
    }

    const file = await resolveUploadedFile(rawFile);
    activeVideoFileCam1Ref.current = file;
    startBackgroundVideoHash('cam1', file);
    void saveWorkspaceMediaToIndexedDB('cam1', file, file.name);

    // Synchronously dispose prior frame source & reset any prior diagnostic card immediately
    replaceFrameLoader('cam1', null);
    setCodecDiagnosticCam1(null);

    // Launch deterministic Tier-1 (Electron ffprobe) -> Tier-2 (MP4/AVI/WebM binary header) container FPS probe
    const triggerPrimaryContainerProbe = (targetFile: File): void => {
      void probeVideoFramerate(targetFile).then((probe) => {
        if (activeVideoFileCam1Ref.current !== targetFile) return;
        setClip((prev) => applyContainerProbeToClip(prev, probe));
      });
    };

    try {
      const result = await loadUniversalVideoFile(file, (percent, statusText) => {
        setTranscodeProgress({ percent, text: statusText });
      });
      setTranscodeProgress(null);
      commitUnifiedResultToPrimary(result, file.name, preserveExistingTracks, preserveClipTrims);
      if (!result.frameLoader || result.container === 'AVI') {
        triggerPrimaryContainerProbe(file);
      }
      return;
    } catch (universalErr) {
      setTranscodeProgress(null);
      console.warn('Universal video loader fallback to standard probe:', universalErr);
      triggerPrimaryContainerProbe(file);
    }

    // Fallback native probe only if loadUniversalVideoFile threw unexpectedly
    probeVideoMetadata(file)
      .then((result) => {
        if (result.warningLevel !== 'none') {
          setFormatWarningProbe(result);
        } else {
          setFormatWarningProbe(null);
        }
      })
      .catch((err) => {
        console.warn('Metadata probe check error:', err);
      });

    const url = URL.createObjectURL(file);
    registerBlobUrl(url, 'cam1');
    setVideoUrl(url);
    setIsSynthetic(false);
    setPendingRelinkCam1Name(null);
    if (!preserveExistingTracks) {
      setCurrentFrame(0);
    }
    if (analysisMode !== '3D' && analysisMode !== '6DOF') {
      setAnalysisMode('2D');
      if (layout === 'split-3d' || layout === 'trajectory-3d') {
        setLayout('split');
      }
    }

    const keepTrims = preserveClipTrims || (preserveExistingTracks && clip.userTrimmed === true);
    const initialClip: ClipSettings = keepTrims
      ? { ...clip, userTrimmed: clip.userTrimmed ?? true }
      : {
          startFrame: 0,
          endFrame: 9999,
          stepSize: 1,
          fps: 30,
          startTime: 0.0,
          frameDt: 1 / 30,
          dt: 1 / 30,
          totalFrames: 10000,
        };
    if (!keepTrims) {
      setClip(initialClip);
    }

    const uploadSessionId = 'custom-upload-' + Date.now();
    mediaDiagnostics.setSession(uploadSessionId, file.name);

    if (!preserveExistingTracks) {
      setCurrentExp({
        id: uploadSessionId,
        title: file.name,
        description: `Custom video analysis (${file.name})`,
        category: 'custom',
        videoUrl: url,
        syntheticType: undefined,
        is3D: analysisMode === '3D',
        calibration: { ...calibration },
        axes: { ...axes },
        clip: initialClip,
      });
    } else {
      setCurrentExp((prev) => ({
        ...prev,
        videoUrl: url,
        syntheticType: undefined,
        clip: initialClip,
      }));
    }

    const probe = document.createElement('video');
    probe.preload = 'metadata';
    probe.muted = true;
    probe.src = url;
    const cleanupProbe = () => {
      probe.onloadedmetadata = null;
      probe.ondurationchange = null;
      probe.onerror = null;
      try {
        probe.removeAttribute('src');
        probe.load();
      } catch {
        // ignore
      }
    };
    const onProbeMeta = () => {
      const dur = probe.duration;
      if (Number.isFinite(dur) && dur > 0) {
        const calculatedFrames = Math.max(1, Math.round(dur * 30));
        const maxIdx = Math.max(0, calculatedFrames - 1);
        const updatedClip: ClipSettings = keepTrims
          ? {
              ...initialClip,
              startFrame: Math.max(0, Math.min(initialClip.startFrame, maxIdx)),
              endFrame: Math.max(
                Math.max(0, Math.min(initialClip.startFrame, maxIdx)),
                Math.min(initialClip.endFrame, maxIdx)
              ),
              totalFrames: calculatedFrames,
            }
          : {
              startFrame: 0,
              endFrame: maxIdx,
              stepSize: 1,
              fps: 30,
              startTime: 0.0,
              frameDt: 1 / 30,
              dt: 1 / 30,
              totalFrames: calculatedFrames,
            };
        setClip(updatedClip);
        setCurrentExp((prev) => ({
          ...prev,
          clip: updatedClip,
        }));
        cleanupProbe();
      }
    };
    probe.onloadedmetadata = onProbeMeta;
    probe.ondurationchange = onProbeMeta;
    probe.onerror = cleanupProbe;
    setTimeout(cleanupProbe, 5000);

    setTracks((prev) => {
      if (prev.some((t) => t.steps && t.steps.length > 0)) {
        return prev;
      }
      return [
        {
          id: 'track-1',
          name: 'Mass A',
          color: '#3b82f6',
          mass: 0.1,
          footprint: 'circle',
          steps: [],
          visible: true,
          showVectors: true,
          showTrails: true,
          showLabels: true,
        },
      ];
    });
  };

  const commitUnifiedResultToStereoSlot = (
    slot: 'cam1' | 'cam2',
    result: UniversalVideoLoadResult,
    displayName: string,
    preserveExistingTracks = false,
    preserveClipTrims = false
  ) => {
    const camLabel = slot === 'cam1' ? 'Camera 1' : 'Camera 2';
    const setDiag = slot === 'cam1' ? setCodecDiagnosticCam1 : setCodecDiagnosticCam2;
    const setUrl = slot === 'cam1' ? setVideoUrl : setVideoUrlCam2;

    const setPendingMraw = slot === 'cam1' ? setPendingMrawCam1 : setPendingMrawCam2;

    if (result.pendingMraw) {
      replaceFrameLoader(slot, null);
      registerBlobUrl('', slot);
      setUrl('');
      setIsSynthetic(false);
      setDiag(null);
      setPendingMraw(result.pendingMraw);
      showToast(
        `${camLabel}: Photron .MRAW Awaiting Header`,
        'Attach the matching .cih / .cihx sidecar or enter dimensions in the camera viewport.',
        'warning'
      );
      return;
    }

    if (result.requiresDesktopFfmpegBridge && result.diagnostic) {
      replaceFrameLoader(slot, null);
      registerBlobUrl('', slot);
      setUrl('');
      setIsSynthetic(false);
      setPendingMraw(null);
      setDiag(result.diagnostic);
      showToast(
        `${camLabel}: ${result.container} (${result.diagnostic.codecFourCC}) Requires FFmpeg`,
        'Browser cannot decode this codec — use the inline FFmpeg command to transcode locally.',
        'warning'
      );
      return;
    }

    setDiag(null);
    setPendingMraw(null);
    replaceFrameLoader(slot, result.frameLoader);
    setFormatWarningProbe(null);
    registerBlobUrl(result.videoUrl, slot);
    setUrl(result.videoUrl);
    setIsSynthetic(false);
    if (slot === 'cam1') {
      setPendingRelinkCam1Name(null);
    } else {
      setPendingRelinkCam2Name(null);
    }

    const uploadSessionId = `custom-${slot}-${Date.now()}`;
    mediaDiagnostics.setSession(uploadSessionId, displayName);
    const calculatedFrames = Math.max(1, result.totalFrames || 1);
    const maxIdx = Math.max(0, calculatedFrames - 1);
    const fpsVal = Math.max(1, Math.round(result.fps || 30));
    const containerPlaybackFps = result.frameLoader ? fpsVal : Math.min(60, fpsVal);

    if (slot === 'cam1') {
      const keepTrims = preserveClipTrims || (preserveExistingTracks && clip.userTrimmed === true);
      setClip((prev) => {
        if (keepTrims) {
          const clampedStart = Math.max(0, Math.min(prev.startFrame, maxIdx));
          const clampedEnd = Math.max(clampedStart, Math.min(prev.endFrame, maxIdx));
          return {
            ...prev,
            startFrame: clampedStart,
            endFrame: clampedEnd,
            totalFrames: calculatedFrames,
            playbackFps: containerPlaybackFps,
            userTrimmed: prev.userTrimmed ?? true,
          };
        }
        return {
          ...prev,
          startFrame: 0,
          endFrame: maxIdx,
          totalFrames: calculatedFrames,
          fps: fpsVal,
          playbackFps: containerPlaybackFps,
          frameDt: 1 / fpsVal,
          dt: 1 / fpsVal,
        };
      });
      if (!keepTrims) {
        setTriangulation((prev) => {
          const prevSync = normalizeStereoSyncConfig(
            prev.syncConfig,
            fpsVal,
            prev.fpsCam2 || fpsVal
          );
          return {
            ...prev,
            fpsCam1: fpsVal,
            syncConfig: {
              ...prevSync,
              fpsCam1: fpsVal,
            },
          };
        });
        setCurrentFrame(0);
      }
    } else {
      // Strictly isolate Cam 2 metadata into triangulation.clipCam2 — never overwrite Cam 1 clip bounds
      setTriangulation((prev) => {
        const prevClip2 = prev.clipCam2;
        const keepTrims =
          preserveClipTrims || (preserveExistingTracks && prevClip2?.userTrimmed === true);
        const prevFps1 = prev.fpsCam1 || clip.fps || 30;
        const effectiveFps2 = keepTrims ? prevClip2?.fps || prev.fpsCam2 || fpsVal : fpsVal;
        const prevSync = normalizeStereoSyncConfig(prev.syncConfig, prevFps1, effectiveFps2);
        const clampedStart = keepTrims && prevClip2
          ? Math.max(0, Math.min(prevClip2.startFrame, maxIdx))
          : 0;
        const clampedEnd = keepTrims && prevClip2
          ? Math.max(clampedStart, Math.min(prevClip2.endFrame, maxIdx))
          : maxIdx;
        const nextClipCam2: ClipSettings = {
          ...(prevClip2 || {}),
          startFrame: clampedStart,
          endFrame: clampedEnd,
          totalFrames: calculatedFrames,
          stepSize: prevClip2?.stepSize ?? 1,
          fps: effectiveFps2,
          startTime: prevClip2?.startTime ?? 0,
          frameDt: 1 / effectiveFps2,
          dt: 1 / effectiveFps2,
          playbackFps: containerPlaybackFps,
          ...(keepTrims ? { userTrimmed: prevClip2?.userTrimmed ?? true } : {}),
        };
        return {
          ...prev,
          fpsCam2: effectiveFps2,
          clipCam2: nextClipCam2,
          syncConfig: {
            ...prevSync,
            fpsCam2: effectiveFps2,
          },
        };
      });
    }

    if (!preserveExistingTracks) {
      setCurrentExp((prev) => ({
        ...prev,
        id: uploadSessionId,
        title: 'Stereo: ' + displayName,
        description: `${camLabel} ${result.diagnosticsSummary}`,
        category: 'custom',
      }));
    }

    const activeSlotFile =
      slot === 'cam1' ? activeVideoFileCam1Ref.current : activeVideoFileCam2Ref.current;

    // Extract hardware IRIG-B / TIME64 PTS synchronously if available, or ISO BMFF MP4/MOV stts PTS asynchronously
    const hardwarePts = extractPtsFromUnifiedSource(result.frameLoader);
    if (hardwarePts && hardwarePts.timestampsSec.length >= 2) {
      if (slot === 'cam1') {
        setClip((prev) => ({
          ...prev,
          frameTimestampsSec: hardwarePts.timestampsSec,
          ptsSource: hardwarePts.source,
        }));
      } else {
        setTriangulation((prev) => {
          const baseClip2 = resolveEffectiveClipCam2(prev);
          return {
            ...prev,
            clipCam2: {
              ...baseClip2,
              frameTimestampsSec: hardwarePts.timestampsSec,
              ptsSource: hardwarePts.source,
            },
          };
        });
      }
    } else if (
      activeSlotFile &&
      /\.(mp4|m4v|mov)$/i.test(activeSlotFile.name) &&
      !result.frameLoader
    ) {
      const targetFile = activeSlotFile;
      void probeVideoFramerate(targetFile).then((probe) => {
        if (slot === 'cam1') {
          if (activeVideoFileCam1Ref.current !== targetFile) return;
          setClip((prev) => applyContainerProbeToClip(prev, probe));
        } else {
          if (activeVideoFileCam2Ref.current !== targetFile) return;
          setTriangulation((prev) => {
            const baseClip2 = prev.clipCam2;
            if (!baseClip2) return prev;
            const updated = applyContainerProbeToClip(baseClip2, probe);
            return {
              ...prev,
              fpsCam2: updated.fps,
              clipCam2: updated,
            };
          });
        }
      });
      void extractMp4PtsFromFile(targetFile).then((mp4Pts) => {
        if (!mp4Pts || mp4Pts.timestampsSec.length < 2) return;
        if (slot === 'cam1') {
          if (activeVideoFileCam1Ref.current !== targetFile) return;
          setClip((prev) => ({
            ...prev,
            frameTimestampsSec: mp4Pts.timestampsSec,
            ptsSource: mp4Pts.source,
          }));
        } else {
          if (activeVideoFileCam2Ref.current !== targetFile) return;
          setTriangulation((prev) => {
            const baseClip2 = prev.clipCam2;
            if (!baseClip2) return prev;
            return {
              ...prev,
              clipCam2: {
                ...baseClip2,
                frameTimestampsSec: mp4Pts.timestampsSec,
                ptsSource: mp4Pts.source,
              },
            };
          });
        }
      });
    } else if (activeSlotFile && !result.frameLoader) {
      const targetFile = activeSlotFile;
      void probeVideoFramerate(targetFile).then((probe) => {
        if (slot === 'cam1') {
          if (activeVideoFileCam1Ref.current !== targetFile) return;
          setClip((prev) => applyContainerProbeToClip(prev, probe));
        } else {
          if (activeVideoFileCam2Ref.current !== targetFile) return;
          setTriangulation((prev) => {
            const baseClip2 = prev.clipCam2;
            if (!baseClip2) return prev;
            const updated = applyContainerProbeToClip(baseClip2, probe);
            return {
              ...prev,
              fpsCam2: updated.fps,
              clipCam2: updated,
            };
          });
        }
      });
    }

    const diskBackedSuffix =
      result.frameLoader?.metadata?.diskBacked || shouldBypassIndexedDBCache(activeSlotFile)
        ? ' • Large raw file streaming directly from disk (>250 MB — not copied into browser cache)'
        : '';

    if (result.container === 'IMAGE_SEQUENCE') {
      showToast(
        preserveExistingTracks
          ? `${camLabel} Sequence Relinked: ${displayName} (${calculatedFrames} frames)`
          : `${camLabel} Image Sequence Loaded (${calculatedFrames} frames @ ${fpsVal} fps)`,
        `Default 30 fps — adjust in Clip Settings • ${result.width}×${result.height}${diskBackedSuffix}`
      );
    } else if (result.container === 'IMAGE') {
      showToast(
        preserveExistingTracks
          ? `${camLabel} Image Relinked: ${displayName}`
          : `${camLabel} Image Loaded (${result.width}×${result.height})`,
        `Single-frame calibration / stereo reference${diskBackedSuffix}`
      );
    } else {
      showToast(
        preserveExistingTracks
          ? `${camLabel} Relinked: ${displayName} (${calculatedFrames} frames)`
          : `${camLabel} ${result.container} Loaded (${calculatedFrames} frames @ ${fpsVal} fps)`,
        `${result.tierDescription} • ${result.width}×${result.height}${diskBackedSuffix}`
      );
    }
  };

  const handleUploadStereoSlot = async (
    slot: 'cam1' | 'cam2',
    rawInput: File | File[],
    preserveExistingTracks = false,
    preserveClipTrims = false
  ) => {
    const fileList = Array.isArray(rawInput) ? rawInput : [rawInput];
    if (fileList.length === 0) return;
    const camLabel = slot === 'cam1' ? 'Camera 1' : 'Camera 2';
    const setDiag = slot === 'cam1' ? setCodecDiagnosticCam1 : setCodecDiagnosticCam2;

    if (fileList.length > 1) {
      replaceFrameLoader(slot, null);
      setDiag(null);
      try {
        const result = await loadUnifiedMediaFiles(
          fileList,
          (percent, statusText) => setTranscodeProgress({ percent, text: `${camLabel}: ${statusText}` }),
          30
        );
        setTranscodeProgress(null);
        commitUnifiedResultToStereoSlot(
          slot,
          result,
          `${fileList[0].name} (+${fileList.length - 1} frames)`,
          preserveExistingTracks,
          preserveClipTrims
        );
      } catch (err: any) {
        setTranscodeProgress(null);
        showToast(`${camLabel} Load Notice`, err?.message || 'Could not load selected files.', 'warning');
      }
      return;
    }

    const rawFile = fileList[0];
    const routed = await ingestWorkstationFile(rawFile);
    if (routed.kind === 'project') {
      if (routed.valid && routed.data) {
        await applyRestoredProjectData(
          routed.data,
          routed.videoFileCam1,
          routed.videoFileCam2,
          rawFile.name
        );
      } else {
        showToast(
          'Project Load Failed',
          routed.error ||
            formatProjectStageError(
              routed.stage || 'Schema Validation',
              routed.errors?.join('; ') || 'Could not parse .trk / .zip project file'
            ),
          'warning'
        );
      }
      return;
    }

    if (routed.kind === 'image-sequence' && routed.zipImageEntries && routed.zipImageEntries.length > 0) {
      replaceFrameLoader(slot, null);
      setDiag(null);
      if (slot === 'cam1') {
        activeVideoFileCam1Ref.current = rawFile;
      } else {
        activeVideoFileCam2Ref.current = rawFile;
      }
      void saveWorkspaceMediaToIndexedDB(slot, rawFile, rawFile.name);
      try {
        setTranscodeProgress({ percent: 25, text: `${camLabel}: Indexing ${routed.zipImageEntries.length} zipped frames...` });
        const seqLoader = ImageSequenceLoader.fromLazyZipEntries(
          routed.zipImageEntries,
          routed.archiveFileName || rawFile.name,
          30
        );
        const meta = await seqLoader.initialize();
        setTranscodeProgress(null);
        commitUnifiedResultToStereoSlot(
          slot,
          {
            tier: 1,
            tierDescription: `Tier 1 Lazy ZIP Image Sequence (${meta.totalFrames} frames @ ${meta.fps} fps)`,
            container: 'IMAGE_SEQUENCE',
            codecFourCC: 'ZIP_IMG',
            videoUrl: '',
            frameLoader: seqLoader,
            usedCodecBridge: false,
            width: meta.width,
            height: meta.height,
            fps: meta.fps,
            totalFrames: meta.totalFrames,
            durationSec: meta.durationSec,
            diagnosticsSummary: `ZIP sequence (${meta.totalFrames} frames, ${meta.width}×${meta.height}, default 30 fps)`,
          },
          rawFile.name,
          preserveExistingTracks,
          preserveClipTrims
        );
      } catch (err: any) {
        setTranscodeProgress(null);
        showToast(`${camLabel} Sequence Error`, err?.message || 'Failed to index zipped image sequence.', 'warning');
      }
      return;
    }

    if (routed.kind === 'tiff-sequence' && routed.zipTiffEntries && routed.zipTiffEntries.length > 0) {
      replaceFrameLoader(slot, null);
      setDiag(null);
      if (slot === 'cam1') {
        setPendingMrawCam1(null);
        activeVideoFileCam1Ref.current = rawFile;
      } else {
        setPendingMrawCam2(null);
        activeVideoFileCam2Ref.current = rawFile;
      }
      void saveWorkspaceMediaToIndexedDB(slot, rawFile, rawFile.name);
      try {
        setTranscodeProgress({ percent: 25, text: `${camLabel}: Indexing ${routed.zipTiffEntries.length} zipped TIFF frames...` });
        const tiffLoader = TiffSequenceLoader.fromZipEntries(
          routed.zipTiffEntries,
          routed.archiveFileName || rawFile.name,
          30
        );
        const meta = await tiffLoader.initialize();
        setTranscodeProgress(null);
        commitUnifiedResultToStereoSlot(
          slot,
          {
            tier: 1,
            tierDescription: `Tier 1E Scientific TIFF ZIP Sequence (${meta.totalFrames} frames @ ${meta.fps} fps, ${meta.bitDepth ?? 16}-bit)`,
            container: 'TIFF',
            codecFourCC: `TIFF${meta.bitDepth ?? 16}`,
            videoUrl: '',
            frameLoader: tiffLoader,
            usedCodecBridge: false,
            width: meta.width,
            height: meta.height,
            fps: meta.fps,
            totalFrames: meta.totalFrames,
            durationSec: meta.durationSec,
            diagnosticsSummary: `ZIP TIFF sequence (${meta.totalFrames} frames, ${meta.width}×${meta.height}, ${meta.bitDepth ?? 16}-bit)`,
          },
          rawFile.name,
          preserveExistingTracks,
          preserveClipTrims
        );
      } catch (err: any) {
        setTranscodeProgress(null);
        showToast(`${camLabel} TIFF Sequence Error`, err?.message || 'Failed to index zipped TIFF sequence.', 'warning');
      }
      return;
    }

    if (routed.kind === 'photron-pair' && routed.photronPair) {
      replaceFrameLoader(slot, null);
      setDiag(null);
      if (slot === 'cam1') {
        setPendingMrawCam1(null);
        activeVideoFileCam1Ref.current = routed.photronPair.mrawFile;
      } else {
        setPendingMrawCam2(null);
        activeVideoFileCam2Ref.current = routed.photronPair.mrawFile;
      }
      void saveWorkspaceMediaToIndexedDB(slot, routed.photronPair.mrawFile, routed.photronPair.mrawFile.name);
      try {
        setTranscodeProgress({ percent: 25, text: `${camLabel}: Parsing Photron .CIH & .MRAW...` });
        const mrawLoader = new PhotronMrawLoader(
          routed.photronPair.mrawFile,
          routed.photronPair.cihFile,
          routed.photronPair.mrawFile.name
        );
        const meta = await mrawLoader.initialize();
        setTranscodeProgress(null);
        commitUnifiedResultToStereoSlot(
          slot,
          {
            tier: 1,
            tierDescription: `Tier 1F Photron FASTCAM .MRAW (${meta.totalFrames} frames @ ${meta.fps} fps, ${meta.bitDepth ?? 12}-bit)`,
            container: 'MRAW',
            codecFourCC: `MRAW${meta.bitDepth ?? 12}`,
            videoUrl: '',
            frameLoader: mrawLoader,
            usedCodecBridge: false,
            width: meta.width,
            height: meta.height,
            fps: meta.fps,
            totalFrames: meta.totalFrames,
            durationSec: meta.durationSec,
            diagnosticsSummary: `Photron .MRAW + sidecar (${meta.totalFrames} frames, ${meta.width}×${meta.height}, ${meta.fps} fps)`,
          },
          routed.photronPair.mrawFile.name,
          preserveExistingTracks,
          preserveClipTrims
        );
      } catch (err: any) {
        setTranscodeProgress(null);
        showToast(`${camLabel} Photron MRAW Error`, err?.message || 'Failed to parse Photron .mraw/.cih pair.', 'warning');
      }
      return;
    }

    const file = await resolveUploadedFile(rawFile);
    if (slot === 'cam1') {
      activeVideoFileCam1Ref.current = file;
    } else {
      activeVideoFileCam2Ref.current = file;
    }
    startBackgroundVideoHash(slot, file);
    void saveWorkspaceMediaToIndexedDB(slot, file, file.name);

    replaceFrameLoader(slot, null);
    setDiag(null);

    try {
      const result = await loadUniversalVideoFile(file, (percent, statusText) => {
        setTranscodeProgress({ percent, text: `${camLabel}: ${statusText}` });
      });
      setTranscodeProgress(null);
      commitUnifiedResultToStereoSlot(
        slot,
        result,
        file.name,
        preserveExistingTracks,
        preserveClipTrims
      );
      return;
    } catch {
      setTranscodeProgress(null);
    }

    const url = URL.createObjectURL(file);
    registerBlobUrl(url, slot);
    if (slot === 'cam1') {
      setVideoUrl(url);
      setPendingRelinkCam1Name(null);
    } else {
      setVideoUrlCam2(url);
      setPendingRelinkCam2Name(null);
    }
    setIsSynthetic(false);
    const uploadSessionId = `custom-${slot}-${Date.now()}`;
    mediaDiagnostics.setSession(uploadSessionId, file.name);

    if (!preserveExistingTracks) {
      setCurrentExp((prev) => ({
        ...prev,
        id: uploadSessionId,
        title: 'Stereo: ' + file.name,
        description: `Custom ${camLabel} upload`,
        category: 'custom',
      }));
    }
  };

  const handleUploadCam1 = async (rawInput: File | File[]) => {
    setActive3DPasteCam('cam1');
    await handleUploadStereoSlot('cam1', rawInput);
  };

  const handleUploadCam2 = async (rawInput: File | File[]) => {
    setActive3DPasteCam('cam2');
    await handleUploadStereoSlot('cam2', rawInput);
  };

  // Resolve standalone Photron .mraw via attached .cih/.cihx sidecar or manual sensor specs
  const resolvePendingMraw = async (
    slot: 'cam1' | 'cam2',
    sidecarFile: File | null,
    manualSpecs?: PhotronHeaderSpec
  ) => {
    const pending = slot === 'cam1' ? pendingMrawCam1 : pendingMrawCam2;
    if (!pending) return;
    const camLabel = slot === 'cam1' ? 'Camera 1' : 'Camera 2';
    try {
      setTranscodeProgress({
        percent: 30,
        text: `${camLabel}: Initializing Photron .MRAW (${pending.fileName})...`,
      });
      const loader = sidecarFile
        ? new PhotronMrawLoader(pending.mrawFile, sidecarFile, pending.fileName)
        : PhotronMrawLoader.fromManualSpecs(pending.mrawFile, manualSpecs!);
      const meta = await loader.initialize();
      setTranscodeProgress(null);
      const loadResult: UniversalVideoLoadResult = {
        tier: 1,
        tierDescription: `Tier 1F Photron FASTCAM .MRAW (${meta.totalFrames} frames @ ${meta.fps} fps, ${meta.bitDepth ?? 12}-bit)`,
        container: 'MRAW',
        codecFourCC: `MRAW${meta.bitDepth ?? 12}`,
        videoUrl: '',
        frameLoader: loader,
        usedCodecBridge: false,
        width: meta.width,
        height: meta.height,
        fps: meta.fps,
        totalFrames: meta.totalFrames,
        durationSec: meta.durationSec,
        diagnosticsSummary: `Photron .MRAW (${meta.totalFrames} frames, ${meta.width}×${meta.height}, ${meta.fps} fps)`,
      };
      if (analysisMode === '3D') {
        commitUnifiedResultToStereoSlot(slot, loadResult, pending.fileName);
      } else {
        commitUnifiedResultToPrimary(loadResult, pending.fileName, false);
      }
    } catch (err: any) {
      setTranscodeProgress(null);
      showToast(
        `${camLabel} Photron .MRAW Error`,
        err?.message || 'Could not initialize Photron .mraw with the supplied header parameters.',
        'warning'
      );
    }
  };

  // ======================== COMPLETE UNDO / REDO HISTORY ENGINE (DEPTH 100) ========================
  interface HistorySnapshot {
    tracks: Track[];
    calibration: Calibration;
    axes: CoordinateAxes;
    triangulation: TriangulationConfig;
    label: string;
  }

  const [undoStack, setUndoStack] = useState<HistorySnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<HistorySnapshot[]>([]);

  const historyStateRef = useRef<{
    tracks: Track[];
    calibration: Calibration;
    axes: CoordinateAxes;
    triangulation: TriangulationConfig;
  }>({
    tracks,
    calibration,
    axes,
    triangulation,
  });

  useEffect(() => {
    historyStateRef.current = {
      tracks,
      calibration,
      axes,
      triangulation,
    };
  }, [tracks, calibration, axes, triangulation]);

  // Synchronous latest-context refs so canonical commitStereoSyncAndRefuse is 100% immune to stale closures
  const latestSyncContextRef = useRef({
    clip,
    activeTrackId,
    analysisMode,
    metrologyProfile,
    thermalScaleFactor,
  });
  latestSyncContextRef.current = {
    clip,
    activeTrackId,
    analysisMode,
    metrologyProfile,
    thermalScaleFactor,
  };
  const appendAuditEntryRef = useRef(appendAuditEntry);
  appendAuditEntryRef.current = appendAuditEntry;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const cloneHistorySnapshot = useCallback(
    (label: string): HistorySnapshot => ({
      tracks: JSON.parse(JSON.stringify(historyStateRef.current.tracks)),
      calibration: JSON.parse(JSON.stringify(historyStateRef.current.calibration)),
      axes: JSON.parse(JSON.stringify(historyStateRef.current.axes)),
      triangulation: JSON.parse(JSON.stringify(historyStateRef.current.triangulation)),
      label,
    }),
    []
  );

  const pushHistorySnapshot = useCallback(
    (label = 'Edit Track') => {
      const snapshot = cloneHistorySnapshot(label);
      setUndoStack((prev) => [...prev.slice(-99), snapshot]);
      setRedoStack([]);
    },
    [cloneHistorySnapshot]
  );

  // Resolve independent per-camera metric calibrations for Cam 1 & Cam 2
  // Applies non-mutating active thermal scale factor at evaluation time (never alters stored L_0 or pxPerMeter).
  const resolveCameraMetricsForTri = useCallback(
    (triCfg: TriangulationConfig): {
      cam1Metric: CameraMetricCalibration;
      cam2Metric: CameraMetricCalibration;
    } => {
      const baseCam1: CameraMetricCalibration = triCfg.cam1Metric
        ? {
            ...triCfg.cam1Metric,
            originPx: triCfg.originCam1 || triCfg.cam1Metric.originPx,
            pxPerMeter: triCfg.pixelsPerMeterCam1 || triCfg.cam1Metric.pxPerMeter || 240,
          }
        : buildCameraMetricFromLegacy(
            triCfg.calibrationCam1,
            triCfg.originCam1,
            triCfg.pixelsPerMeterCam1 || 240,
            0
          );
      const baseCam2: CameraMetricCalibration = triCfg.cam2Metric
        ? {
            ...triCfg.cam2Metric,
            originPx: triCfg.originCam2 || triCfg.cam2Metric.originPx,
            pxPerMeter: triCfg.pixelsPerMeterCam2 || triCfg.cam2Metric.pxPerMeter || 240,
          }
        : buildCameraMetricFromLegacy(
            triCfg.calibrationCam2,
            triCfg.originCam2,
            triCfg.pixelsPerMeterCam2 || 240,
            0
          );
      const invThermal = thermalScaleFactor > 0 ? 1 / thermalScaleFactor : 1;
      const cam1Metric: CameraMetricCalibration = {
        ...baseCam1,
        pxPerMeter: baseCam1.pxPerMeter * invThermal,
      };
      const cam2Metric: CameraMetricCalibration = {
        ...baseCam2,
        pxPerMeter: baseCam2.pxPerMeter * invThermal,
      };
      return { cam1Metric, cam2Metric };
    },
    [thermalScaleFactor]
  );

  // Unified Event-Time Fusion across separated stepsCam1 & stepsCam2 streams
  const fuseTrackStereoStreams = useCallback(
    (trk: Track, clipCam1: ClipSettings, triCfg: TriangulationConfig) => {
      const cam2Clip = resolveEffectiveClipCam2(triCfg, clipCam1);
      const { cam1Metric, cam2Metric } = resolveCameraMetricsForTri(triCfg);
      const stepsCam1 = (trk.stepsCam1 || []).filter((o) => o.valid !== false);
      const stepsCam2 = (trk.stepsCam2 || []).filter((o) => o.valid !== false);
      return fuseStereoCameraStreams({
        stepsCam1,
        stepsCam2,
        cam1Clip: clipCam1,
        cam2Clip,
        cam1Metric,
        cam2Metric,
        triangulation: triCfg,
        syncConfig: triCfg.syncConfig,
        massKg: trk.mass,
        profile: metrologyProfile,
      });
    },
    [resolveCameraMetricsForTri, metrologyProfile]
  );

  // Strict per-camera 2D observation recorder -> triggers monotonic event-time fusion (no Frame 19 -> 71 jump)
  const handleRecordStereoObservation = useCallback(
    (camId: 'cam1' | 'cam2', obs: CameraObservationStep) => {
      pushHistorySnapshot(`Mark ${camId === 'cam1' ? 'Cam 1' : 'Cam 2'} Point (F:${obs.frame})`);
      const currentTracks = historyStateRef.current.tracks;
      const diagBox: {
        current: {
          metricParity: TriangulationConfig['metricParity'];
          cadenceCam1: TriangulationConfig['cadenceCam1'];
          cadenceCam2: TriangulationConfig['cadenceCam2'];
        } | null;
      } = { current: null };

      const nextTracks = currentTracks.map((trk) => {
        if (trk.id !== activeTrackId) return trk;

        // Seed separated streams lazily from legacy steps if this track hasn't been split yet
        let existingCam1: CameraObservationStep[] = trk.stepsCam1 ? [...trk.stepsCam1] : [];
        let existingCam2: CameraObservationStep[] = trk.stepsCam2 ? [...trk.stepsCam2] : [];
        if (!trk.stepsCam1 && !trk.stepsCam2 && trk.steps.length > 0) {
          for (const s of trk.steps) {
            const c1Px = s.cam1?.px ?? s.cam1Px;
            const c1Py = s.cam1?.py ?? s.cam1Py;
            if (c1Px !== undefined && c1Py !== undefined && !s.isInterpolated) {
              existingCam1.push({
                frame: s.sourceCam1Frame ?? s.frame,
                px: c1Px,
                py: c1Py,
                ptsSec: s.cam1Time,
              });
            }
            const c2Px = s.cam2?.px ?? s.cam2Px;
            const c2Py = s.cam2?.py ?? s.cam2Py;
            const f2 = s.sourceCam2Frame ?? s.cam2Frame;
            if (c2Px !== undefined && c2Py !== undefined && f2 !== undefined && !s.isInterpolated) {
              existingCam2.push({
                frame: f2,
                px: c2Px,
                py: c2Py,
                ptsSec: s.cam2Time,
              });
            }
          }
        }

        if (camId === 'cam1') {
          existingCam1 = [...existingCam1.filter((o) => o.frame !== obs.frame), obs].sort(
            (a, b) => a.frame - b.frame
          );
        } else {
          existingCam2 = [...existingCam2.filter((o) => o.frame !== obs.frame), obs].sort(
            (a, b) => a.frame - b.frame
          );
        }

        const nextTrack: Track = {
          ...trk,
          stepsCam1: existingCam1,
          stepsCam2: existingCam2,
        };
        const fused = fuseTrackStereoStreams(nextTrack, clip, triangulation);
        diagBox.current = {
          metricParity: fused.metricParity,
          cadenceCam1: fused.cadenceCam1,
          cadenceCam2: fused.cadenceCam2,
        };

        return {
          ...nextTrack,
          steps: fused.steps,
        };
      });

      setTracks(nextTracks);

      if (diagBox.current) {
        const diag = diagBox.current;
        setTriangulation((prev) => ({
          ...prev,
          metricParity: diag.metricParity,
          cadenceCam1: diag.cadenceCam1,
          cadenceCam2: diag.cadenceCam2,
        }));
      }
    },
    [activeTrackId, clip, fuseTrackStereoStreams, pushHistorySnapshot, triangulation]
  );

  // Batch 3 (C10): Commit ZNCC Sub-Pixel Auto-Tracked sequence to 2D/6-DOF or 3D stereo streams
  const handleCommitAutoTrackedPoints = useCallback(
    (payload: AutoTrackerCommitPayload) => {
      if (!payload.points || payload.points.length === 0) return;

      const targetTrack = historyStateRef.current.tracks.find((t) => t.id === payload.trackId);
      if (!targetTrack) return;

      pushHistorySnapshot(
        `Auto-Track ZNCC (${payload.points.length} pts${
          analysisMode === '3D' ? ` · ${payload.camera === 'cam1' ? 'Cam 1' : 'Cam 2'}` : ''
        })`
      );

      const minF = Math.min(...payload.points.map((p) => p.frame));
      const maxF = Math.max(...payload.points.map((p) => p.frame));
      const trackedFrameSet = new Set(payload.points.map((p) => p.frame));

      if (analysisMode === '3D') {
        let activeDiag: {
          metricParity: TriangulationConfig['metricParity'];
          cadenceCam1: TriangulationConfig['cadenceCam1'];
          cadenceCam2: TriangulationConfig['cadenceCam2'];
          calibrationWarning?: string;
        } | null = null;

        const effectiveCam2Clip = resolveEffectiveClipCam2(triangulation, clip);
        const ptsTable =
          payload.camera === 'cam1' ? clip.frameTimestampsSec : effectiveCam2Clip.frameTimestampsSec;

        const nextTracks = historyStateRef.current.tracks.map((trk) => {
          if (trk.id !== payload.trackId) return trk;

          let existingCam1: CameraObservationStep[] = trk.stepsCam1 ? [...trk.stepsCam1] : [];
          let existingCam2: CameraObservationStep[] = trk.stepsCam2 ? [...trk.stepsCam2] : [];
          if (!trk.stepsCam1 && !trk.stepsCam2 && trk.steps.length > 0) {
            for (const s of trk.steps) {
              const c1Px = s.cam1?.px ?? s.cam1Px;
              const c1Py = s.cam1?.py ?? s.cam1Py;
              if (c1Px !== undefined && c1Py !== undefined && !s.isInterpolated) {
                existingCam1.push({
                  frame: s.sourceCam1Frame ?? s.frame,
                  px: c1Px,
                  py: c1Py,
                  ptsSec: s.cam1Time,
                });
              }
              const c2Px = s.cam2?.px ?? s.cam2Px;
              const c2Py = s.cam2?.py ?? s.cam2Py;
              const f2 = s.sourceCam2Frame ?? s.cam2Frame;
              if (c2Px !== undefined && c2Py !== undefined && f2 !== undefined && !s.isInterpolated) {
                existingCam2.push({
                  frame: f2,
                  px: c2Px,
                  py: c2Py,
                  ptsSec: s.cam2Time,
                });
              }
            }
          }

          const newObs: CameraObservationStep[] = payload.points.map((pt) => ({
            frame: pt.frame,
            px: pt.u,
            py: pt.v,
            ptsSec:
              ptsTable && pt.frame >= 0 && pt.frame < ptsTable.length
                ? ptsTable[pt.frame]
                : undefined,
            confidence: pt.tracking?.confidence ?? pt.znccScore,
            valid: pt.valid !== false,
            ...(pt.tracking ? { tracking: pt.tracking } : {}),
          }));

          const filterExisting = (list: CameraObservationStep[]) =>
            list.filter((o) =>
              payload.replaceExistingInRange
                ? o.frame < minF || o.frame > maxF
                : !trackedFrameSet.has(o.frame)
            );

          if (payload.camera === 'cam1') {
            existingCam1 = [...filterExisting(existingCam1), ...newObs].sort(
              (a, b) => a.frame - b.frame
            );
          } else {
            existingCam2 = [...filterExisting(existingCam2), ...newObs].sort(
              (a, b) => a.frame - b.frame
            );
          }

          // Pass only valid non-occluded camera observations into DLT stereo triangulation
          const validCam1 = existingCam1.filter((o) => o.valid !== false);
          const validCam2 = existingCam2.filter((o) => o.valid !== false);

          const nextTrack: Track = {
            ...trk,
            stepsCam1: existingCam1,
            stepsCam2: existingCam2,
          };
          const fused = fuseTrackStereoStreams(
            { ...nextTrack, stepsCam1: validCam1, stepsCam2: validCam2 },
            clip,
            triangulation
          );
          activeDiag = {
            metricParity: fused.metricParity,
            cadenceCam1: fused.cadenceCam1,
            cadenceCam2: fused.cadenceCam2,
            calibrationWarning: fused.calibrationWarning,
          };
          return {
            ...nextTrack,
            steps: fused.steps,
          };
        });

        setTracks(nextTracks);
        if (activeDiag) {
          const diag = activeDiag as {
            metricParity: TriangulationConfig['metricParity'];
            cadenceCam1: TriangulationConfig['cadenceCam1'];
            cadenceCam2: TriangulationConfig['cadenceCam2'];
            calibrationWarning?: string;
          };
          setTriangulation((prev) => ({
            ...prev,
            metricParity: diag.metricParity,
            cadenceCam1: diag.cadenceCam1,
            cadenceCam2: diag.cadenceCam2,
          }));
          if (diag.calibrationWarning) {
            showToast('3D Calibration Required', diag.calibrationWarning, 'warning');
          } else {
            showToast(
              `Auto-Tracker Applied (${payload.points.length} pts)`,
              `${targetTrack.name} · ${payload.camera === 'cam1' ? 'Camera 1' : 'Camera 2'} stream fused`
            );
          }
        }
        return;
      }

      // 2D / 6-DOF track commit — strictly separate true capture FPS (e.g. 1000 fps Photron)
      // from container playback FPS (e.g. 30 fps MP4) so container PTS never stretches physical time.
      const fpsSafe = Math.max(1, clip.fps || 30);
      const playbackFpsSafe = Math.max(1, clip.playbackFps || fpsSafe);
      const isHighSpeedRateSeparated =
        Math.abs(fpsSafe - playbackFpsSafe) / Math.max(1, playbackFpsSafe) > 0.02;
      const startTimeOffset = clip.startTime || 0;
      const ptsTable =
        !isHighSpeedRateSeparated || clip.ptsSource === 'irig-b'
          ? clip.frameTimestampsSec
          : undefined;
      const basePts =
        ptsTable && clip.startFrame >= 0 && clip.startFrame < ptsTable.length
          ? ptsTable[clip.startFrame]
          : null;

      const nextTracks = historyStateRef.current.tracks.map((trk) => {
        if (trk.id !== payload.trackId) return trk;

        const preserved = trk.steps.filter((s) =>
          payload.replaceExistingInRange
            ? s.frame < minF || s.frame > maxF
            : !trackedFrameSet.has(s.frame)
        );

        const newSteps: PointStep[] = payload.points.map((pt) => {
          const world = pixelToWorld(pt.u, pt.v, axes, calibration);
          const time =
            ptsTable &&
            basePts !== null &&
            pt.frame >= 0 &&
            pt.frame < ptsTable.length &&
            Number.isFinite(ptsTable[pt.frame])
              ? ptsTable[pt.frame] - basePts + startTimeOffset
              : (pt.frame - clip.startFrame) / fpsSafe + startTimeOffset;
          const isValid = pt.valid !== false && pt.tracking?.status !== 'occluded' && pt.tracking?.status !== 'failed';
          return {
            frame: pt.frame,
            time,
            px: pt.u,
            py: pt.v,
            x: world.x,
            y: world.y,
            valid: isValid,
            ...(isValid
              ? {}
              : {
                  rejected: true,
                  rejectionReason: pt.tracking?.warning ?? 'Target occluded during auto-tracking',
                }),
            ...(pt.tracking ? { tracking: pt.tracking } : {}),
          };
        });

        const merged = [...preserved, ...newSteps].sort((a, b) => a.frame - b.frame);
        return {
          ...trk,
          steps: computeKinematics(merged, trk.mass),
        };
      });

      setTracks(nextTracks);
      showToast(
        `Auto-Tracker Applied (${payload.points.length} pts)`,
        `Committed sub-pixel trajectory to ${targetTrack.name}`
      );
    },
    [
      analysisMode,
      axes,
      calibration,
      clip,
      fuseTrackStereoStreams,
      pushHistorySnapshot,
      showToast,
      triangulation,
    ]
  );

  // Revision #3: One-click Auto-Align Cam 2 Origin to Cam 1 along the shared axis at tau = 0
  const handleAutoAlignCam2Origin = useCallback(() => {
    const activeTrk = tracks.find((t) => t.id === activeTrackId);
    if (!activeTrk) return;
    const cam1List = activeTrk.stepsCam1 || [];
    const cam2List = activeTrk.stepsCam2 || [];
    let firstCam1Px: { px: number; py: number } | null = null;
    let firstCam2Px: { px: number; py: number } | null = null;

    if (cam1List.length > 0 && cam2List.length > 0) {
      firstCam1Px = { px: cam1List[0].px, py: cam1List[0].py };
      firstCam2Px = { px: cam2List[0].px, py: cam2List[0].py };
    } else {
      const firstPaired = activeTrk.steps.find(
        (s) =>
          (s.cam1?.px ?? s.cam1Px) !== undefined &&
          (s.cam1?.py ?? s.cam1Py) !== undefined &&
          (s.cam2?.px ?? s.cam2Px) !== undefined &&
          (s.cam2?.py ?? s.cam2Py) !== undefined
      );
      if (firstPaired) {
        firstCam1Px = {
          px: (firstPaired.cam1?.px ?? firstPaired.cam1Px)!,
          py: (firstPaired.cam1?.py ?? firstPaired.cam1Py)!,
        };
        firstCam2Px = {
          px: (firstPaired.cam2?.px ?? firstPaired.cam2Px)!,
          py: (firstPaired.cam2?.py ?? firstPaired.cam2Py)!,
        };
      }
    }

    if (!firstCam1Px || !firstCam2Px) {
      showToast(
        'Cannot Auto-Align Cam 2 Origin',
        'Mark at least one overlapping target point in both Camera 1 and Camera 2 first.',
        'warning'
      );
      return;
    }

    pushHistorySnapshot('Auto-Align Cam 2 Origin to Cam 1 (τ=0)');
    const { cam1Metric, cam2Metric } = resolveCameraMetricsForTri(triangulation);
    const alignedCam2Metric = autoAlignCam2OriginToCam1AtTau0(
      cam1Metric,
      cam2Metric,
      firstCam1Px,
      firstCam2Px,
      triangulation.method
    );

    const updatedTri: TriangulationConfig = {
      ...triangulation,
      originCam2: { ...alignedCam2Metric.originPx },
      cam1Metric,
      cam2Metric: alignedCam2Metric,
    };

    let activeParity = updatedTri.metricParity;
    let activeCad1 = updatedTri.cadenceCam1;
    let activeCad2 = updatedTri.cadenceCam2;

    const nextTracks = historyStateRef.current.tracks.map((trk) => {
      if ((trk.stepsCam1 && trk.stepsCam1.length > 0) || (trk.stepsCam2 && trk.stepsCam2.length > 0)) {
        const fused = fuseTrackStereoStreams(trk, clip, updatedTri);
        if (trk.id === activeTrackId) {
          activeParity = fused.metricParity;
          activeCad1 = fused.cadenceCam1;
          activeCad2 = fused.cadenceCam2;
        }
        return { ...trk, steps: fused.steps };
      }
      return trk;
    });

    setTracks(nextTracks);
    setTriangulation({
      ...updatedTri,
      metricParity: activeParity,
      cadenceCam1: activeCad1,
      cadenceCam2: activeCad2,
    });

    showToast(
      'Cam 2 Origin Aligned to Cam 1 (τ = 0)',
      `Updated Cam 2 origin to (${alignedCam2Metric.originPx.x.toFixed(1)}, ${alignedCam2Metric.originPx.y.toFixed(1)}) px — shared-axis offset eliminated`
    );
  }, [
    activeTrackId,
    clip,
    fuseTrackStereoStreams,
    pushHistorySnapshot,
    resolveCameraMetricsForTri,
    showToast,
    tracks,
    triangulation,
  ]);

  // Revision #2: Unified Event-Time Click-to-Seek from PlotView / TableView -> DualVideoPlayerView
  const handleSeekStereoEventTime = useCallback(
    (tauSec: number, cam1Frame?: number, cam2Frame?: number) => {
      const nextId = stereoSeekSeqRef.current++;
      setStereoSeekRequest({
        id: nextId,
        tauSec,
        cam1Frame,
        cam2Frame,
      });
      if (cam1Frame !== undefined && Number.isFinite(cam1Frame)) {
        setCurrentFrame(cam1Frame);
      }
    },
    []
  );

  // 3D Point addition from Dual Video Player (legacy fallback path)
  const handleAddPoint3D = (newStep: PointStep) => {
    pushHistorySnapshot(`Mark 3D Stereo Point (F:${newStep.frame})`);
    setTracks((prev) =>
      prev.map((trk) => {
        if (trk.id !== activeTrackId) return trk;

        const filtered = trk.steps.filter((s) => s.frame !== newStep.frame);
        const nextSteps = [...filtered, newStep].sort(
          (a, b) => (a.eventTimeSec ?? a.time) - (b.eventTimeSec ?? b.time)
        );
        return {
          ...trk,
          steps: computeKinematics3D(nextSteps, trk.mass),
        };
      })
    );
  };

  // Add / Update Point on Active Track (2D single video)
  const handleAddPoint = (newStep: PointStep) => {
    pushHistorySnapshot(`Mark Point (F:${newStep.frame})`);
    setTracks((prev) =>
      prev.map((trk) => {
        if (trk.id !== activeTrackId) return trk;

        const filtered = trk.steps.filter((s) => s.frame !== newStep.frame);
        const nextSteps = [...filtered, newStep].sort((a, b) => a.frame - b.frame);
        return {
          ...trk,
          steps: computeKinematics(nextSteps, trk.mass),
        };
      })
    );
  };

  const handleUpdatePoint = (frame: number, px: number, py: number) => {
    setTracks((prev) =>
      prev.map((trk) => {
        if (trk.id !== activeTrackId) return trk;

        const nextSteps = trk.steps.map((s) => {
          if (s.frame !== frame) return s;
          const world = pixelToWorld(px, py, axes, calibration);
          return {
            ...s,
            px,
            py,
            x: world.x,
            y: world.y,
          };
        });

        return {
          ...trk,
          steps: computeKinematics(nextSteps, trk.mass),
        };
      })
    );
  };

  // Sub-pixel Point Nudge (Alt+ArrowKeys or ArrowUp/Down or Transport Bar Nudge Buttons)
  const handleNudgeCurrentPoint = useCallback(
    (dpx: number, dpy: number, targetCam: 1 | 2 = 1) => {
      const activeTrack = historyStateRef.current.tracks.find((t) => t.id === activeTrackId);
      const existingStep = activeTrack?.steps.find((s) => s.frame === currentFrame);
      if (!existingStep) return;

      pushHistorySnapshot(`Nudge Point (F:${currentFrame})`);

      setTracks((prev) =>
        prev.map((trk) => {
          if (trk.id !== activeTrackId) return trk;

          const nextSteps = trk.steps.map((s) => {
            if (s.frame !== currentFrame) return s;

            if (analysisMode === '3D') {
              const c1x =
                targetCam === 1
                  ? Number(((s.cam1Px ?? s.px) + dpx).toFixed(2))
                  : s.cam1Px ?? s.px;
              const c1y =
                targetCam === 1
                  ? Number(((s.cam1Py ?? s.py) + dpy).toFixed(2))
                  : s.cam1Py ?? s.py;
              const c2x =
                targetCam === 2 && s.cam2Px !== undefined
                  ? Number((s.cam2Px + dpx).toFixed(2))
                  : s.cam2Px;
              const c2y =
                targetCam === 2 && s.cam2Py !== undefined
                  ? Number((s.cam2Py + dpy).toFixed(2))
                  : s.cam2Py;

              if (c2x !== undefined && c2y !== undefined) {
                const dltResolved = resolveCalibratedDLTMatrices(triangulation);
                if (!dltResolved.valid || !dltResolved.dltCam1 || !dltResolved.dltCam2) {
                  return {
                    ...s,
                    px: c1x,
                    py: c1y,
                    cam1: { px: c1x, py: c1y },
                    cam2: { px: c2x, py: c2y },
                    cam1Px: c1x,
                    cam1Py: c1y,
                    cam2Px: c2x,
                    cam2Py: c2y,
                    x: Number.NaN,
                    y: Number.NaN,
                    z: Number.NaN,
                    rejected: true,
                    residual: undefined,
                    triangulationResidual: undefined,
                  };
                }
                const tri = triangulateDLT(
                  c1x,
                  c1y,
                  dltResolved.dltCam1,
                  c2x,
                  c2y,
                  dltResolved.dltCam2
                );
                if (tri) {
                  return {
                    ...s,
                    px: c1x,
                    py: c1y,
                    cam1: { px: c1x, py: c1y },
                    cam2: { px: c2x, py: c2y },
                    cam1Px: c1x,
                    cam1Py: c1y,
                    cam2Px: c2x,
                    cam2Py: c2y,
                    x: tri.x,
                    y: tri.y,
                    z: tri.z,
                    rejected: false,
                    residual: tri.residual,
                    triangulationResidual: tri.residual,
                  };
                }
                return {
                  ...s,
                  px: c1x,
                  py: c1y,
                  cam1: { px: c1x, py: c1y },
                  cam2: { px: c2x, py: c2y },
                  cam1Px: c1x,
                  cam1Py: c1y,
                  cam2Px: c2x,
                  cam2Py: c2y,
                  x: Number.NaN,
                  y: Number.NaN,
                  z: Number.NaN,
                  rejected: true,
                  residual: undefined,
                  triangulationResidual: undefined,
                };
              }

              const worldFallback = pixelToWorld(c1x, c1y, axes, calibration);
              return {
                ...s,
                px: c1x,
                py: c1y,
                cam1: { px: c1x, py: c1y },
                cam1Px: c1x,
                cam1Py: c1y,
                x: worldFallback.x,
                y: worldFallback.y,
              };
            }

            const nextPx = Number((s.px + dpx).toFixed(2));
            const nextPy = Number((s.py + dpy).toFixed(2));
            const world = pixelToWorld(nextPx, nextPy, axes, calibration);
            return {
              ...s,
              px: nextPx,
              py: nextPy,
              x: world.x,
              y: world.y,
            };
          });

          return {
            ...trk,
            steps:
              analysisMode === '3D'
                ? computeKinematics3D(nextSteps, trk.mass)
                : computeKinematics(nextSteps, trk.mass),
          };
        })
      );
    },
    [activeTrackId, currentFrame, analysisMode, triangulation, axes, calibration, pushHistorySnapshot]
  );

  const handleDeletePoint = (frame: number) => {
    const activeTrack = historyStateRef.current.tracks.find((t) => t.id === activeTrackId);
    const targetStep = activeTrack?.steps.find((s) => s.frame === frame);
    if (!targetStep) return;

    pushHistorySnapshot(`Delete Point (F:${frame})`);
    setTracks((prev) =>
      prev.map((trk) => {
        if (trk.id !== activeTrackId) return trk;
        if (
          analysisMode === '3D' &&
          ((trk.stepsCam1 && trk.stepsCam1.length > 0) ||
            (trk.stepsCam2 && trk.stepsCam2.length > 0))
        ) {
          const nextCam1 = (trk.stepsCam1 || []).filter(
            (o) => o.frame !== (targetStep.sourceCam1Frame ?? frame)
          );
          const nextCam2 =
            targetStep.sourceCam2Frame !== undefined
              ? (trk.stepsCam2 || []).filter((o) => o.frame !== targetStep.sourceCam2Frame)
              : trk.stepsCam2 || [];
          const updatedTrk: Track = {
            ...trk,
            stepsCam1: nextCam1,
            stepsCam2: nextCam2,
          };
          const fused = fuseTrackStereoStreams(updatedTrk, clip, triangulation);
          return {
            ...updatedTrk,
            steps: fused.steps,
          };
        }
        const filtered = trk.steps.filter((s) => s.frame !== frame);
        return {
          ...trk,
          steps:
            analysisMode === '3D'
              ? computeKinematics3D(filtered, trk.mass)
              : computeKinematics(filtered, trk.mass),
        };
      })
    );
  };

  const handleUndoLastPoint = useCallback(() => {
    setUndoStack((prevUndo) => {
      if (prevUndo.length > 0) {
        const previousSnapshot = prevUndo[prevUndo.length - 1];
        const currentSnapshot = cloneHistorySnapshot(previousSnapshot.label);
        setRedoStack((prevRedo) => [...prevRedo.slice(-99), currentSnapshot]);
        setTracks(previousSnapshot.tracks);
        setCalibration(previousSnapshot.calibration);
        setAxes(previousSnapshot.axes);
        setTriangulation(previousSnapshot.triangulation);
        return prevUndo.slice(0, -1);
      }

      // Fallback when undoStack is empty on initial sample points: pop last point and push to redoStack
      const activeTrack = historyStateRef.current.tracks.find((t) => t.id === activeTrackId);
      if (activeTrack && activeTrack.steps.length > 0) {
        const currentSnapshot = cloneHistorySnapshot('Remove Last Point');
        setRedoStack((prevRedo) => [...prevRedo.slice(-99), currentSnapshot]);
        setTracks((prevTracks) =>
          prevTracks.map((trk) => {
            if (trk.id !== activeTrackId || trk.steps.length === 0) return trk;
            const targetStep =
              trk.steps.find((s) => s.frame === currentFrame) ||
              trk.steps[trk.steps.length - 1];
            // Fix H5: Route 3D stereo tracks through the exact same stepsCam1/stepsCam2 + fuseTrackStereoStreams path as handleDeletePoint
            if (
              analysisMode === '3D' &&
              ((trk.stepsCam1 && trk.stepsCam1.length > 0) ||
                (trk.stepsCam2 && trk.stepsCam2.length > 0))
            ) {
              const targetCam1Frame = targetStep.sourceCam1Frame ?? targetStep.frame;
              const nextCam1 = (trk.stepsCam1 || []).filter((o) => o.frame !== targetCam1Frame);
              const nextCam2 =
                targetStep.sourceCam2Frame !== undefined
                  ? (trk.stepsCam2 || []).filter((o) => o.frame !== targetStep.sourceCam2Frame)
                  : trk.stepsCam2 || [];
              const updatedTrk: Track = {
                ...trk,
                stepsCam1: nextCam1,
                stepsCam2: nextCam2,
              };
              const fused = fuseTrackStereoStreams(updatedTrk, clip, triangulation);
              return {
                ...updatedTrk,
                steps: fused.steps,
              };
            }
            const hasCur = trk.steps.some((s) => s.frame === currentFrame);
            const filtered = hasCur
              ? trk.steps.filter((s) => s.frame !== currentFrame)
              : trk.steps.slice(0, -1);
            return {
              ...trk,
              steps:
                analysisMode === '3D'
                  ? computeKinematics3D(filtered, trk.mass)
                  : computeKinematics(filtered, trk.mass),
            };
          })
        );
      }
      return prevUndo;
    });
  }, [activeTrackId, analysisMode, clip, cloneHistorySnapshot, currentFrame, triangulation]);

  const handleRedoLastPoint = useCallback(() => {
    setRedoStack((prevRedo) => {
      if (prevRedo.length === 0) return prevRedo;
      const nextSnapshot = prevRedo[prevRedo.length - 1];
      const currentSnapshot = cloneHistorySnapshot(nextSnapshot.label);
      setUndoStack((prevUndo) => [...prevUndo.slice(-99), currentSnapshot]);
      setTracks(nextSnapshot.tracks);
      setCalibration(nextSnapshot.calibration);
      setAxes(nextSnapshot.axes);
      setTriangulation(nextSnapshot.triangulation);
      return prevRedo.slice(0, -1);
    });
  }, [cloneHistorySnapshot]);

  // Helper to build current canonical SavedProjectData snapshot
  const buildCurrentProjectSnapshot = useCallback(() => {
    const layoutSplitRatios: LayoutSplitRatios = {
      leftPaneWidthPct,
      topRightHeightPct,
      leftTopHeightPct,
    };
    const cam1File = activeVideoFileCam1Ref.current;
    const cam2File = activeVideoFileCam2Ref.current;
    const cam1Meta = aviLoader?.metadata
      ? {
          fileName: cam1File?.name || aviLoader.metadata.fileName || currentExp.title,
          fileSize: cam1File?.size,
          duration: aviLoader.metadata.durationSec,
          width: aviLoader.metadata.width,
          height: aviLoader.metadata.height,
          sensorFps: aviLoader.metadata.fps || clip.fps,
          totalFrames: aviLoader.metadata.totalFrames || clip.totalFrames,
        }
      : undefined;
    const cam2Meta = aviLoaderCam2?.metadata
      ? {
          fileName: cam2File?.name || aviLoaderCam2.metadata.fileName,
          fileSize: cam2File?.size,
          duration: aviLoaderCam2.metadata.durationSec,
          width: aviLoaderCam2.metadata.width,
          height: aviLoaderCam2.metadata.height,
          sensorFps: aviLoaderCam2.metadata.fps || triangulation.fpsCam2 || clip.fps,
          totalFrames: aviLoaderCam2.metadata.totalFrames,
        }
      : undefined;

    return serializeProject({
      analysisMode,
      experimentTitle: currentExp.title,
      currentExpId: currentExp.id,
      activeTrackId,
      currentFrame: currentFrameRef.current,
      currentFrameCam2: currentFrameCam2Ref.current,
      isSynthetic,
      syntheticType: currentExp.syntheticType,
      videoUrl,
      videoUrlCam2,
      videoNameCam1: cam1File?.name || pendingRelinkCam1Name || currentExp.title,
      videoNameCam2: cam2File?.name || pendingRelinkCam2Name || undefined,
      videoFileCam1: cam1File,
      videoFileCam2: cam2File,
      videoMetadata: cam1Meta,
      videoMetadataCam2: cam2Meta,
      referenceSensorCsv,
      triangulation,
      calibration,
      axes,
      clip,
      tracks,
      graphConfig,
      sixDofState,
      metrologyProfile,
      traceability,
      ambientEnvironment,
      provenanceHashes,
      auditTrail,
      layoutSplitRatios,
    });
  }, [
    analysisMode,
    currentExp,
    activeTrackId,
    isSynthetic,
    videoUrl,
    videoUrlCam2,
    aviLoader,
    aviLoaderCam2,
    pendingRelinkCam1Name,
    pendingRelinkCam2Name,
    referenceSensorCsv,
    triangulation,
    calibration,
    axes,
    clip,
    tracks,
    graphConfig,
    sixDofState,
    metrologyProfile,
    traceability,
    ambientEnvironment,
    provenanceHashes,
    auditTrail,
    leftPaneWidthPct,
    topRightHeightPct,
    leftTopHeightPct,
  ]);

  const triggerTextFileDownload = useCallback((content: string, filename: string, mimeType: string) => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }, 5000);
  }, []);

  // Requirement 7 & 9: Export & Save Project (.trk JSON via Electron atomic write or browser download)
  const saveProjectTrkInternal = useCallback(
    async (forceSaveAs = false): Promise<boolean> => {
      const projectData = buildCurrentProjectSnapshot();
      const safeTitle = (currentExp.title || currentExp.id || 'tracker_project').replace(
        /[^a-zA-Z0-9_-]/g,
        '_'
      );
      const filename = safeTitle.toLowerCase().endsWith('.trk') ? safeTitle : `${safeTitle}.trk`;

      // Pre-write self-validation gate: never save a .trk that fails parse/schema/checksum verification
      const validated = serializeAndValidateTrk(projectData);
      if (!validated.valid) {
        setProjectFileError({
          operation: 'save',
          fileName: filename,
          stage: validated.stage || 'Schema Validation',
          detectedFormat: 'native-json-trk',
          error:
            validated.error ||
            formatProjectStageError(
              validated.stage || 'Schema Validation',
              'Generated .trk payload failed pre-save verification.'
            ),
          validationIssues: validated.validationIssues,
          diagnosticReport: validated.diagnosticReport,
        });
        return false;
      }

      saveSessionToLocalStorage(projectData, true);
      void saveWorkspaceToIndexedDB(projectData, true);

      const bridge = getElectronProjectBridge();
      if (bridge) {
        const res = await bridge.saveProjectAtomic({
          content: validated.trkString,
          defaultFileName: filename,
          targetPath: forceSaveAs ? undefined : currentProjectFilePathRef.current ?? undefined,
          forceSaveAs,
          formatKind: 'json',
        });
        if (res.cancelled) return false;
        if (!res.success) {
          const errMsg = formatProjectStageError(
            'File Read',
            res.error || 'Atomic write or read-back verification failed.'
          );
          setProjectFileError({
            operation: 'save',
            fileName: filename,
            stage: 'File Read',
            detectedFormat: 'native-json-trk',
            error: errMsg,
            diagnosticReport: buildProjectDiagnosticReport({
              stage: 'File Read',
              fileName: filename,
              detectedFormat: 'native-json-trk',
              reason: errMsg,
            }),
          });
          return false;
        }
        if (res.filePath) {
          currentProjectFilePathRef.current = res.filePath;
        }
        const savedFileName = res.fileName || filename;
        recordRecentProject({
          fileName: savedFileName,
          filePath: res.filePath,
          title: currentExp.title,
          savedAt: new Date().toISOString(),
        });
        lastAutoSavedRevisionRef.current = revisionStateRef.current.projectRevision;
        setRevisionState((prev) => markProjectRevisionSaved(prev));
        bridge.setProjectDirtyState?.({ dirty: false, defaultFileName: savedFileName });
        const totalPts = tracks.reduce((acc, t) => acc + t.steps.length, 0);
        showToast(
          'Project Saved Atomically & Verified',
          `${totalPts} pts • ${savedFileName} • SHA-256 ${validated.checksumSha256.slice(0, 12)}…`
        );
        return true;
      }

      triggerTextFileDownload(validated.trkString, filename, 'application/json');
      recordRecentProject({
        fileName: filename,
        title: currentExp.title,
        savedAt: new Date().toISOString(),
      });
      lastAutoSavedRevisionRef.current = revisionStateRef.current.projectRevision;
      setRevisionState((prev) => markProjectRevisionSaved(prev));

      const totalPts = tracks.reduce((acc, t) => acc + t.steps.length, 0);
      showToast(
        'Project Saved & Verified (Ctrl+S)',
        `${totalPts} points • ${filename} • SHA-256 ${validated.checksumSha256.slice(0, 12)}…`
      );
      return true;
    },
    [
      buildCurrentProjectSnapshot,
      currentExp,
      recordRecentProject,
      showToast,
      tracks,
      triggerTextFileDownload,
    ]
  );

  const handleExportJSON = useCallback(() => {
    void saveProjectTrkInternal(false);
  }, [saveProjectTrkInternal]);

  const handleSaveAsJSON = useCallback(() => {
    void saveProjectTrkInternal(true);
  }, [saveProjectTrkInternal]);

  const handleExportOspXml = useCallback(async () => {
    const projectData = buildCurrentProjectSnapshot();
    const safeTitle = (currentExp.title || currentExp.id || 'tracker_project').replace(
      /[^a-zA-Z0-9_-]/g,
      '_'
    );
    const filename = `${safeTitle}_osp.trk`;
    const xmlString = exportProjectToOspXml(projectData);
    const check = validateAndParseProject(xmlString);
    if (!check.valid) {
      setProjectFileError({
        operation: 'save',
        fileName: filename,
        stage: check.stage || 'Schema Validation',
        detectedFormat: 'osp-xml-trk',
        error: check.error || 'Generated OSP Tracker XML failed round-trip verification.',
        diagnosticReport: check.diagnosticReport,
      });
      return;
    }

    const bridge = getElectronProjectBridge();
    if (bridge) {
      const res = await bridge.saveProjectAtomic({
        content: xmlString,
        defaultFileName: filename,
        forceSaveAs: true,
        formatKind: 'xml',
      });
      if (res.cancelled) return;
      if (!res.success) {
        const errMsg = formatProjectStageError(
          'File Read',
          res.error || 'Failed to write OSP XML file.'
        );
        setProjectFileError({
          operation: 'save',
          fileName: filename,
          stage: 'File Read',
          detectedFormat: 'osp-xml-trk',
          error: errMsg,
          diagnosticReport: buildProjectDiagnosticReport({
            stage: 'File Read',
            fileName: filename,
            detectedFormat: 'osp-xml-trk',
            reason: errMsg,
          }),
        });
        return;
      }
      showToast('OSP Tracker XML Exported', `${res.fileName || filename} verified & written atomically`);
      return;
    }

    triggerTextFileDownload(xmlString, filename, 'application/xml');
    showToast('OSP Tracker XML Exported', `${filename} passed round-trip self-check`);
  }, [buildCurrentProjectSnapshot, currentExp, showToast, triggerTextFileDownload]);

  // Requirement 7 & 9: Save Project to Local Folder or Self-Contained ZIP Bundle (including video)
  const handleSaveToFolder = useCallback(async () => {
    try {
      const result = await saveProjectToFolderOrBundle({
        analysisMode,
        experimentTitle: currentExp.title,
        currentExpId: currentExp.id,
        activeTrackId,
        currentFrame,
        currentFrameCam2,
        isSynthetic,
        syntheticType: currentExp.syntheticType,
        videoUrl,
        videoUrlCam2,
        videoNameCam1: activeVideoFileCam1Ref.current?.name || currentExp.title,
        videoNameCam2: activeVideoFileCam2Ref.current?.name,
        videoFileCam1: activeVideoFileCam1Ref.current,
        videoFileCam2: activeVideoFileCam2Ref.current,
        triangulation,
        calibration,
        axes,
        clip,
        tracks,
        graphConfig,
        sixDofState,
        layoutSplitRatios: {
          leftPaneWidthPct,
          topRightHeightPct,
          leftTopHeightPct,
        },
      });

      const totalPts = tracks.reduce((acc, t) => acc + t.steps.length, 0);
      if (result.ramGuardTriggered) {
        showToast(
          'ZIP Saved Without Media — 400 MB Browser RAM Guard Active',
          `Skipped: ${(result.omittedVideos || []).join(', ')}. Use Local Folder Export (streams directly to disk) or Lightweight .trk Export to avoid browser memory exhaustion.`,
          'warning'
        );
      } else if (result.omittedVideos && result.omittedVideos.length > 0) {
        showToast(
          'ZIP Bundle Saved — Large Video(s) Omitted',
          `Skipped: ${result.omittedVideos.join(', ')}. Use Local Folder Export to stream full-size footage directly to disk.`,
          'warning'
        );
      } else {
        showToast(
          result.savedAsFolder ? 'Project Folder Saved (Full Media Streamed)' : 'Project ZIP Bundle Saved',
          `${result.filesWritten.join(', ')} • ${totalPts} points preserved`
        );
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      showToast(
        'Save Folder / Bundle Failed',
        err?.message || formatProjectStageError('File Read', 'Could not complete folder or ZIP export.'),
        'warning'
      );
    }
  }, [
    analysisMode,
    currentExp,
    activeTrackId,
    currentFrame,
    currentFrameCam2,
    isSynthetic,
    videoUrl,
    videoUrlCam2,
    triangulation,
    calibration,
    axes,
    clip,
    tracks,
    graphConfig,
    sixDofState,
    leftPaneWidthPct,
    topRightHeightPct,
    leftTopHeightPct,
    showToast,
  ]);

  // Restore decoded video File into Camera 1 or Camera 2 without wiping restored project tracks/clip
  const restoreVideoFileToSlot = useCallback(
    async (file: File, slot: 'cam1' | 'cam2', restoredClip?: ClipSettings) => {
      replaceFrameLoader(slot, null);
      if (slot === 'cam1') setCodecDiagnosticCam1(null);
      else setCodecDiagnosticCam2(null);

      try {
        const routed = await ingestWorkstationFile(file);
        if (routed.kind === 'image-sequence' && routed.zipImageEntries && routed.zipImageEntries.length > 0) {
          const seqLoader = ImageSequenceLoader.fromLazyZipEntries(
            routed.zipImageEntries,
            routed.archiveFileName || file.name,
            restoredClip?.fps || 30
          );
          const meta = await seqLoader.initialize();
          if (slot === 'cam1') activeVideoFileCam1Ref.current = file;
          else activeVideoFileCam2Ref.current = file;
          replaceFrameLoader(slot, seqLoader);
          registerBlobUrl('', slot);
          if (slot === 'cam1') setVideoUrl('');
          else setVideoUrlCam2('');
          setIsSynthetic(false);
          if (slot === 'cam1' && !restoredClip) {
            setClip((prev) => ({
              ...prev,
              fps: meta.fps,
              totalFrames: meta.totalFrames,
              endFrame: Math.max(0, meta.totalFrames - 1),
            }));
          }
          return;
        }

        if (routed.kind === 'tiff-sequence' && routed.zipTiffEntries && routed.zipTiffEntries.length > 0) {
          const tiffLoader = TiffSequenceLoader.fromZipEntries(
            routed.zipTiffEntries,
            routed.archiveFileName || file.name,
            restoredClip?.fps || 30
          );
          const meta = await tiffLoader.initialize();
          if (slot === 'cam1') activeVideoFileCam1Ref.current = file;
          else activeVideoFileCam2Ref.current = file;
          replaceFrameLoader(slot, tiffLoader);
          registerBlobUrl('', slot);
          if (slot === 'cam1') setVideoUrl('');
          else setVideoUrlCam2('');
          setIsSynthetic(false);
          if (slot === 'cam1' && !restoredClip) {
            setClip((prev) => ({
              ...prev,
              fps: meta.fps,
              totalFrames: meta.totalFrames,
              endFrame: Math.max(0, meta.totalFrames - 1),
            }));
          }
          return;
        }

        if (routed.kind === 'photron-pair' && routed.photronPair) {
          const mrawLoader = new PhotronMrawLoader(
            routed.photronPair.mrawFile,
            routed.photronPair.cihFile,
            routed.photronPair.mrawFile.name
          );
          const meta = await mrawLoader.initialize();
          if (slot === 'cam1') activeVideoFileCam1Ref.current = routed.photronPair.mrawFile;
          else activeVideoFileCam2Ref.current = routed.photronPair.mrawFile;
          replaceFrameLoader(slot, mrawLoader);
          registerBlobUrl('', slot);
          if (slot === 'cam1') setVideoUrl('');
          else setVideoUrlCam2('');
          setIsSynthetic(false);
          if (slot === 'cam1' && !restoredClip) {
            setClip((prev) => ({
              ...prev,
              fps: meta.fps,
              totalFrames: meta.totalFrames,
              endFrame: Math.max(0, meta.totalFrames - 1),
            }));
          }
          return;
        }

        const result = await loadUniversalVideoFile(file);
        if (result.requiresDesktopFfmpegBridge && result.diagnostic) {
          if (slot === 'cam1') {
            activeVideoFileCam1Ref.current = file;
            registerBlobUrl('', 'cam1');
            setVideoUrl('');
            setCodecDiagnosticCam1(result.diagnostic);
          } else {
            activeVideoFileCam2Ref.current = file;
            registerBlobUrl('', 'cam2');
            setVideoUrlCam2('');
            setCodecDiagnosticCam2(result.diagnostic);
          }
          setIsSynthetic(false);
          return;
        }

        if (slot === 'cam1') {
          activeVideoFileCam1Ref.current = file;
          replaceFrameLoader('cam1', result.frameLoader);
          registerBlobUrl(result.videoUrl, 'cam1');
          setVideoUrl(result.videoUrl);
          setIsSynthetic(false);
          if (!restoredClip) {
            const fpsVal = Math.max(1, Math.round(result.fps || 30));
            const totalFramesVal = Math.max(1, result.totalFrames || 1);
            setClip((prev) => ({
              ...prev,
              fps: fpsVal,
              totalFrames: totalFramesVal,
              endFrame: Math.max(prev.endFrame, totalFramesVal - 1),
            }));
          }
        } else {
          activeVideoFileCam2Ref.current = file;
          replaceFrameLoader('cam2', result.frameLoader);
          registerBlobUrl(result.videoUrl, 'cam2');
          setVideoUrlCam2(result.videoUrl);
          setIsSynthetic(false);
        }
      } catch {
        const fallbackUrl = URL.createObjectURL(file);
        registerBlobUrl(fallbackUrl, slot);
        if (slot === 'cam1') {
          activeVideoFileCam1Ref.current = file;
          setVideoUrl(fallbackUrl);
          setIsSynthetic(false);
        } else {
          activeVideoFileCam2Ref.current = file;
          setVideoUrlCam2(fallbackUrl);
          setIsSynthetic(false);
        }
      }
    },
    [registerBlobUrl, replaceFrameLoader]
  );

  // Unified Project State Restoration (used by Open Project .trk/.zip/.json and IndexedDB session recovery)
  const applyRestoredProjectData = useCallback(
    async (
      data: NonNullable<ReturnType<typeof validateAndParseProject>['data']>,
      bundledVideoCam1?: File,
      bundledVideoCam2?: File,
      sourceLabel = 'Project'
    ) => {
      // Revision #4: Abort any active DualFrameDecodeBarrier playback loop & dispose existing raw frame loaders BEFORE hydrating
      activeDualPlaybackAbortRef.current?.();
      replaceFrameLoader('cam1', null);
      replaceFrameLoader('cam2', null);

      // 1. Restore Analysis Mode ('2D', '3D', or '6DOF') & Layout
      if (
        data.analysisMode === '2D' ||
        data.analysisMode === '3D' ||
        data.analysisMode === '6DOF'
      ) {
        setAnalysisMode(data.analysisMode);
        if (data.analysisMode === '3D') {
          setLayout('split-3d');
        } else if (layout === 'split-3d' || layout === 'trajectory-3d') {
          setLayout('split');
        }
      }

      // Restore pane splitter ratios if persisted
      if (data.layoutSplitRatios) {
        const { leftPaneWidthPct: lw, topRightHeightPct: trh, leftTopHeightPct: lth } =
          data.layoutSplitRatios;
        if (typeof lw === 'number' && Number.isFinite(lw)) {
          updateLeftPaneWidth(lw);
        }
        if (typeof trh === 'number' && Number.isFinite(trh)) {
          updateTopRightHeight(trh);
        }
        if (typeof lth === 'number' && Number.isFinite(lth)) {
          updateLeftTopHeight(lth);
        }
      }

      // 2. Restore Tracks & Active Track ID (Fix C11: ALWAYS replace tracks even when data.tracks is empty [])
      const restoredTracks = Array.isArray(data.tracks) ? data.tracks : [];
      setTracks(restoredTracks);
      const targetTrackId =
        data.activeTrackId && restoredTracks.some((t) => t.id === data.activeTrackId)
          ? data.activeTrackId
          : restoredTracks[0]?.id || 'track-1';
      setActiveTrackId(targetTrackId);

      // 3. Restore Calibration, Axes, Triangulation, Clip, 6-DOF Survey State, and Current Frames (Cam 1 & Cam 2)
      if (data.triangulation) setTriangulation(data.triangulation);
      if (data.calibration) setCalibration(data.calibration);
      if (data.axes) setAxes(data.axes);
      setSixDofState(data.sixDofState);
      setSixDofHydrationRevision((rev) => rev + 1);
      setMetrologyProfile(resolveMetrologyStandardsProfile(data.metrologyProfile));
      setTraceability(
        sanitizeTraceabilityRecord(data.traceability) ?? {
          ...createDefaultTraceabilityRecord(),
          nominalLengthM: data.calibration?.realLength ?? 1.0,
        }
      );
      setAmbientEnvironment(
        sanitizeAmbientEnvironment(data.ambientEnvironment) ?? { ...DEFAULT_AMBIENT_ENVIRONMENT }
      );
      setProvenanceHashes(sanitizeProvenanceHashes(data.provenanceHashes) ?? {});
      setAuditTrail(sanitizeAuditTrail(data.auditTrail) ?? []);
      if (data.clip) {
        setClip(data.clip);
        const targetFrame =
          data.currentFrame !== undefined
            ? Math.max(data.clip.startFrame, Math.min(data.clip.endFrame, data.currentFrame))
            : data.clip.startFrame;
        setCurrentFrame(targetFrame);
      }

      const restoredClipCam2 = data.cam2Clip || data.triangulation?.clipCam2 || data.camera2?.clip;
      const rawTargetFrameCam2 =
        data.currentFrameCam2 !== undefined && Number.isFinite(data.currentFrameCam2)
          ? data.currentFrameCam2
          : restoredClipCam2?.startFrame ?? 0;
      const targetFrameCam2 = restoredClipCam2
        ? Math.max(
            restoredClipCam2.startFrame,
            Math.min(restoredClipCam2.endFrame, Math.round(rawTargetFrameCam2))
          )
        : Math.max(0, Math.round(rawTargetFrameCam2));
      setCurrentFrameCam2(targetFrameCam2);
      setRestoredFrameCam2({ id: Date.now(), frame: targetFrameCam2 });

      // 4. Restore Graph Configuration & Reference Sensor CSV Overlay
      if (data.graphConfig) {
        const restoredGraph = { ...DEFAULT_GRAPH_CONFIG, ...data.graphConfig };
        setGraphConfig(restoredGraph);
        try {
          localStorage.setItem('tracker_graph_config_v2', JSON.stringify(restoredGraph));
        } catch {
          // ignore
        }
      }
      setReferenceSensorCsv(data.referenceSensorCsv ?? null);

      // 5. Restore Experiment Metadata & Video Streams (Sample / Bundled / IndexedDB Cache)
      // Explicitly clear pending MRAW/codec diagnostics from any previously opened project
      setPendingMrawCam1(null);
      setPendingMrawCam2(null);
      setCodecDiagnosticCam1(null);
      setCodecDiagnosticCam2(null);

      const matchedSample = SAMPLE_EXPERIMENTS.find((s) => s.id === data.currentExpId);
      if (bundledVideoCam1) {
        setPendingRelinkCam1Name(null);
        await saveWorkspaceMediaToIndexedDB('cam1', bundledVideoCam1, data.currentExpId);
        await restoreVideoFileToSlot(bundledVideoCam1, 'cam1', data.clip);
      } else if (matchedSample) {
        setPendingRelinkCam1Name(null);
        setPendingRelinkCam2Name(null);
        activeVideoFileCam1Ref.current = null;
        activeVideoFileCam2Ref.current = null;
        replaceFrameLoader('cam1', null);
        replaceFrameLoader('cam2', null);
        registerBlobUrl(matchedSample.videoUrl || '', 'cam1');
        registerBlobUrl(matchedSample.videoUrlCam2 || '', 'cam2');
        setVideoUrl(matchedSample.videoUrl);
        setVideoUrlCam2(matchedSample.videoUrlCam2 || '');
        setIsSynthetic(Boolean(matchedSample.syntheticType));
      } else if (data.camera1?.videoUrl && !data.camera1.videoUrl.startsWith('blob:')) {
        setPendingRelinkCam1Name(null);
        activeVideoFileCam1Ref.current = null;
        replaceFrameLoader('cam1', null);
        registerBlobUrl(data.camera1.videoUrl, 'cam1');
        setVideoUrl(data.camera1.videoUrl);
        setIsSynthetic(Boolean(data.isSynthetic));
      } else {
        // Attempt to relink cached local video from IndexedDB via metadata or slot fallback
        const cachedCam1File = await findCachedVideoForProject(
          data.videoMetadata,
          data.camera1?.videoName,
          'cam1'
        );
        if (cachedCam1File) {
          setPendingRelinkCam1Name(null);
          await restoreVideoFileToSlot(cachedCam1File, 'cam1', data.clip);
        } else {
          // Fix C11 + isSynthetic preservation: Clear ghost video WITHOUT mutating isSynthetic=true
          // so auto-save never corrupts a real-video project into a synthetic project.
          activeVideoFileCam1Ref.current = null;
          replaceFrameLoader('cam1', null);
          registerBlobUrl('', 'cam1');
          setVideoUrl('');
          setIsSynthetic(Boolean(data.isSynthetic));
          const relinkName =
            data.mediaRefCam1?.fileName ||
            data.videoMetadata?.fileName ||
            data.camera1?.videoName ||
            (data.isSynthetic ? null : data.experimentTitle || 'source_video.mp4');
          setPendingRelinkCam1Name(data.isSynthetic ? null : relinkName);
        }
      }

      if (bundledVideoCam2) {
        setPendingRelinkCam2Name(null);
        await saveWorkspaceMediaToIndexedDB('cam2', bundledVideoCam2, data.currentExpId);
        await restoreVideoFileToSlot(bundledVideoCam2, 'cam2', restoredClipCam2);
      } else if (data.analysisMode === '3D' && !matchedSample) {
        if (data.camera2?.videoUrl && !data.camera2.videoUrl.startsWith('blob:')) {
          setPendingRelinkCam2Name(null);
          activeVideoFileCam2Ref.current = null;
          replaceFrameLoader('cam2', null);
          registerBlobUrl(data.camera2.videoUrl, 'cam2');
          setVideoUrlCam2(data.camera2.videoUrl);
        } else {
          const cachedCam2File = await findCachedVideoForProject(
            data.videoMetadataCam2 || data.camera2?.videoMetadata,
            data.camera2?.videoName,
            'cam2'
          );
          if (cachedCam2File) {
            setPendingRelinkCam2Name(null);
            await restoreVideoFileToSlot(cachedCam2File, 'cam2', restoredClipCam2);
          } else {
            // Fix C11: Explicitly clear any ghost Cam 2 video when missing/pending relink
            activeVideoFileCam2Ref.current = null;
            replaceFrameLoader('cam2', null);
            registerBlobUrl('', 'cam2');
            setVideoUrlCam2('');
            if (!data.isSynthetic) {
              const relinkCam2Name =
                data.videoMetadataCam2?.fileName ||
                data.camera2?.videoName ||
                'cam2_video.mp4';
              setPendingRelinkCam2Name(relinkCam2Name);
            } else {
              setPendingRelinkCam2Name(null);
            }
          }
        }
      } else if (!matchedSample) {
        // Non-3D project: explicitly clear any stale Cam 2 media & loaders
        activeVideoFileCam2Ref.current = null;
        replaceFrameLoader('cam2', null);
        registerBlobUrl('', 'cam2');
        setVideoUrlCam2('');
        setPendingRelinkCam2Name(null);
      }

      setCurrentExp((prev) => ({
        ...prev,
        id: data.currentExpId || prev.id,
        title: data.experimentTitle || prev.title,
        syntheticType:
          matchedSample?.syntheticType ??
          data.syntheticType ??
          prev.syntheticType ??
          'projectile',
        is3D: data.analysisMode === '3D',
        calibration: data.calibration || prev.calibration,
        axes: data.axes || prev.axes,
        clip: data.clip || prev.clip,
        triangulation: data.triangulation || prev.triangulation,
      }));

      // Post-Restore Auto-Save & IndexedDB Commit (immediate F5 refresh resilience)
      saveSessionToLocalStorage(data, true);
      await saveWorkspaceToIndexedDB(data, true);
      skipNextRevisionBumpRef.current = true;
      setRevisionState((prev) => markProjectRevisionSaved(prev));
      lastAutoSavedRevisionRef.current = revisionStateRef.current.projectRevision;
      getElectronProjectBridge()?.setProjectDirtyState?.({ dirty: false });

      const modeDisplay = data.analysisMode === '6DOF' ? '6-DOF' : data.analysisMode || '2D';
      const trackCount = (data.tracks || []).length;
      const ptCount = (data.tracks || []).reduce(
        (acc: number, t: any) => acc + (t.steps?.length || 0),
        0
      );
      const frameCount = data.clip?.totalFrames || Math.max(ptCount, 1);
      showToast(
        `Restored Project: ${data.experimentTitle || sourceLabel} | Mode: ${modeDisplay} | ${trackCount} Tracks | ${frameCount} Frames`,
        `${ptCount} telemetry steps restored • Active Track: ${data.activeTrackId || data.tracks?.[0]?.id || 'track-1'}`
      );
    },
    [
      layout,
      replaceFrameLoader,
      restoreVideoFileToSlot,
      showToast,
      updateLeftPaneWidth,
      updateLeftTopHeight,
      updateTopRightHeight,
    ]
  );

  // Keep a live ref to handleUploadVideo so handleOpenProjectFile never suffers from stale closures
  const handleUploadVideoRef = useRef(handleUploadVideo);
  handleUploadVideoRef.current = handleUploadVideo;

  // Requirement 7 & 9: Open & Restore Saved Project (.trk / .json / .zip / .trz) via Magic-Byte Router
  const handleOpenProjectFile = useCallback(
    async (file: File, diskFilePath?: string) => {
      try {
        const routed = await ingestWorkstationFile(file);
        if (routed.kind === 'video' || routed.kind === 'image-sequence') {
          await handleUploadVideoRef.current(file, false, false);
          return;
        }
        if (!routed.valid || !routed.data) {
          const pr = routed.projectResult;
          const stage = pr?.stage || routed.stage || 'Schema Validation';
          const errMsg =
            pr?.error ||
            routed.error ||
            formatProjectStageError(
              stage,
              pr?.errors?.join('; ') ||
                routed.errors?.join('; ') ||
                'Could not parse .trk / .zip project file'
            );
          setProjectFileError({
            operation: 'open',
            fileName: file.name,
            stage,
            detectedFormat: pr?.detectedFormat || routed.detectedFormat,
            error: errMsg,
            validationIssues: pr?.validationIssues || routed.validationIssues,
            checksumStatus: pr?.checksumStatus || routed.checksumStatus,
            expectedChecksumSha256: pr?.expectedChecksumSha256 || routed.expectedChecksumSha256,
            actualChecksumSha256: pr?.actualChecksumSha256 || routed.actualChecksumSha256,
            diagnosticReport:
              pr?.diagnosticReport ||
              routed.diagnosticReport ||
              buildProjectDiagnosticReport({
                stage,
                fileName: file.name,
                detectedFormat: pr?.detectedFormat || routed.detectedFormat,
                reason: errMsg,
                validationIssues: pr?.validationIssues || routed.validationIssues,
              }),
            recoverableData: pr?.recoverableData || routed.recoverableData,
          });
          return;
        }
        currentProjectFilePathRef.current = diskFilePath || null;
        await applyRestoredProjectData(
          routed.data,
          routed.videoFileCam1,
          routed.videoFileCam2,
          file.name
        );
        recordRecentProject({
          fileName: file.name,
          filePath: diskFilePath,
          title: routed.data.experimentTitle || file.name,
          savedAt: new Date().toISOString(),
        });
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : 'Could not parse project file format.';
        const errMsg = formatProjectStageError('File Read', reason);
        setProjectFileError({
          operation: 'open',
          fileName: file.name,
          stage: 'File Read',
          error: errMsg,
          diagnosticReport: buildProjectDiagnosticReport({
            stage: 'File Read',
            fileName: file.name,
            reason: errMsg,
          }),
        });
      }
    },
    [applyRestoredProjectData, recordRecentProject]
  );

  const handleOpenProjectDialog = useCallback(async () => {
    const bridge = getElectronProjectBridge();
    if (bridge) {
      const res = await bridge.openProjectDialog();
      if (res.cancelled) return;
      if (!res.success || !res.arrayBuffer || !res.fileName) {
        const errMsg = formatProjectStageError('File Read', res.error || 'Could not open project file.');
        setProjectFileError({
          operation: 'open',
          fileName: res.fileName,
          stage: 'File Read',
          error: errMsg,
          diagnosticReport: buildProjectDiagnosticReport({
            stage: 'File Read',
            fileName: res.fileName,
            reason: errMsg,
          }),
        });
        return;
      }
      const file = new File([res.arrayBuffer], res.fileName);
      await handleOpenProjectFile(file, res.filePath);
      return;
    }
    hiddenOpenProjectInputRef.current?.click();
  }, [handleOpenProjectFile]);

  const handleOpenRecentProject = useCallback(
    async (item: RecentProjectItem) => {
      const bridge = getElectronProjectBridge();
      if (bridge && item.filePath) {
        const res = await bridge.readRecentProject(item.filePath);
        if (!res.success || !res.arrayBuffer || !res.fileName) {
          const errMsg = formatProjectStageError(
            'File Read',
            res.error || `Could not open recent project "${item.fileName}".`
          );
          setProjectFileError({
            operation: 'open',
            fileName: item.fileName,
            stage: 'File Read',
            error: errMsg,
            diagnosticReport: buildProjectDiagnosticReport({
              stage: 'File Read',
              fileName: item.fileName,
              reason: errMsg,
            }),
          });
          return;
        }
        const file = new File([res.arrayBuffer], res.fileName);
        await handleOpenProjectFile(file, res.filePath);
        return;
      }
      showToast(
        `Select "${item.fileName}" to Open`,
        'Browser security requires re-selecting local files via the file picker.',
        'warning'
      );
      hiddenOpenProjectInputRef.current?.click();
    },
    [handleOpenProjectFile, showToast]
  );

  // Reset / Clear Saved Session back to default benchmark experiment
  const handleResetWorkspace = useCallback(async () => {
    await clearSavedWorkspaceSession();
    activeVideoFileCam1Ref.current = null;
    activeVideoFileCam2Ref.current = null;
    setPendingRelinkCam1Name(null);
    setPendingRelinkCam2Name(null);
    setSixDofState(undefined);
    setSixDofHydrationRevision((rev) => rev + 1);
    handleSelectExperiment(SAMPLE_EXPERIMENTS[0]);
    showToast(
      'Workspace Reset to Default',
      'Cleared auto-saved session and restored benchmark scenario'
    );
  }, [showToast]);

  // On initial mount: restore any cached custom video or newer IndexedDB project state,
  // then unlock isHydratedRef so auto-save never overwrites saved work during startup.
  const hasRestoredMountRef = useRef(false);
  useEffect(() => {
    if (hasRestoredMountRef.current) return;
    hasRestoredMountRef.current = true;

    void (async () => {
      try {
        const idbSession = await loadWorkspaceFromIndexedDB();
        const activeSession = idbSession || initialSession;
        if (activeSession) {
          // If IndexedDB had a newer session than LocalStorage (e.g. large track), apply its tracks/state
          if (
            idbSession &&
            (!initialSession ||
              new Date(idbSession.timestamp).getTime() >
                new Date(initialSession.timestamp).getTime())
          ) {
            await applyRestoredProjectData(idbSession, undefined, undefined, 'Auto-Saved Session');
            return;
          }

          // If the restored session was using a custom uploaded video, reload the video binary from IndexedDB
          const isBuiltInSample = SAMPLE_EXPERIMENTS.some(
            (s) => s.id === activeSession.currentExpId
          );
          if (!isBuiltInSample) {
            const cachedCam1File = await findCachedVideoForProject(
              activeSession.videoMetadata,
              activeSession.camera1?.videoName,
              'cam1'
            );
            if (cachedCam1File) {
              setPendingRelinkCam1Name(null);
              await restoreVideoFileToSlot(cachedCam1File, 'cam1', activeSession.clip);
            } else if (!activeSession.isSynthetic) {
              setPendingRelinkCam1Name(
                activeSession.mediaRefCam1?.fileName ||
                  activeSession.videoMetadata?.fileName ||
                  activeSession.camera1?.videoName ||
                  activeSession.experimentTitle ||
                  null
              );
            }
            if (activeSession.analysisMode === '3D') {
              const cachedCam2File = await findCachedVideoForProject(
                activeSession.videoMetadataCam2 || activeSession.camera2?.videoMetadata,
                activeSession.camera2?.videoName,
                'cam2'
              );
              if (cachedCam2File) {
                setPendingRelinkCam2Name(null);
                await restoreVideoFileToSlot(
                  cachedCam2File,
                  'cam2',
                  activeSession.triangulation?.clipCam2 || activeSession.camera2?.clip
                );
              } else if (!activeSession.isSynthetic) {
                setPendingRelinkCam2Name(
                  activeSession.videoMetadataCam2?.fileName ||
                    activeSession.camera2?.videoName ||
                    'cam2_video.mp4'
                );
              }
            }
          }
        }
      } catch (err) {
        console.warn('Session restoration notice:', err);
      } finally {
        isHydratedRef.current = true;
        setIsRestoringSession(false);
      }
    })();
  }, [applyRestoredProjectData, initialSession, restoreVideoFileToSlot]);

  // Live refs so auto-save, unload flush, Electron close guard, and global keydown NEVER tear down per frame
  const buildCurrentProjectSnapshotRef = useRef(buildCurrentProjectSnapshot);
  buildCurrentProjectSnapshotRef.current = buildCurrentProjectSnapshot;
  const saveProjectTrkInternalRef = useRef(saveProjectTrkInternal);
  saveProjectTrkInternalRef.current = saveProjectTrkInternal;

  // Increment projectRevision ONLY on real persisted project mutations — NEVER on currentFrame playback ticks
  useEffect(() => {
    if (!isHydratedRef.current || isRestoringSession) return;
    if (skipNextRevisionBumpRef.current) {
      skipNextRevisionBumpRef.current = false;
      return;
    }
    setRevisionState((prev) => applyProjectMutationEvent(prev, 'track_edit'));
  }, [
    isRestoringSession,
    analysisMode,
    tracks,
    calibration,
    axes,
    clip,
    triangulation,
    graphConfig,
    sixDofState,
    metrologyProfile,
    traceability,
    ambientEnvironment,
    referenceSensorCsv,
  ]);

  // Zero-Stall Idle Auto-Save (>= 2500ms debounce, skipped while playing, auto-tracking, or dragging)
  useEffect(() => {
    const canSchedule = shouldScheduleIdleAutoSave({
      isHydrated: isHydratedRef.current,
      isRestoringSession,
      isVideoPlaying,
      isAutoTracking: isAutoTrackerOpen,
      isPointerDragging,
      projectRevision: revisionState.projectRevision,
      lastAutoSavedRevision: lastAutoSavedRevisionRef.current,
    });
    if (!canSchedule) return;

    let idleHandle: number | null = null;
    const cancelIdle = () => {
      if (idleHandle === null) return;
      const w = window as Window & { cancelIdleCallback?: (id: number) => void };
      if (typeof w.cancelIdleCallback === 'function') {
        w.cancelIdleCallback(idleHandle);
      } else {
        clearTimeout(idleHandle);
      }
      idleHandle = null;
    };

    const timer = window.setTimeout(() => {
      if (!isHydratedRef.current) return;
      const runPersist = () => {
        idleHandle = null;
        if (!isHydratedRef.current) return;
        const snapshot = buildCurrentProjectSnapshotRef.current();
        saveSessionToLocalStorage(snapshot, true);
        void saveWorkspaceToIndexedDB(snapshot, true);
        lastAutoSavedRevisionRef.current = revisionStateRef.current.projectRevision;

        const bridge = getElectronProjectBridge();
        if (bridge?.setProjectDirtyState) {
          const dirty = hasUnsavedProjectChanges(revisionStateRef.current);
          const safeTitle = (snapshot.experimentTitle || 'tracker_project').replace(
            /[^a-zA-Z0-9_-]/g,
            '_'
          );
          let recoveryJson = '';
          if (dirty) {
            try {
              recoveryJson = JSON.stringify(snapshot);
            } catch (err) {
              console.warn('[AUTOSAVE] Recovery JSON stringify warning:', err);
            }
          }
          bridge.setProjectDirtyState({
            dirty,
            recoveryJson,
            defaultFileName: safeTitle.toLowerCase().endsWith('.trk')
              ? safeTitle
              : `${safeTitle}.trk`,
          });
        }
      };

      const w = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      };
      if (typeof w.requestIdleCallback === 'function') {
        idleHandle = w.requestIdleCallback(runPersist, { timeout: 1500 });
      } else {
        idleHandle = window.setTimeout(runPersist, 0);
      }
    }, IDLE_AUTOSAVE_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      cancelIdle();
    };
  }, [
    isRestoringSession,
    isVideoPlaying,
    isAutoTrackerOpen,
    isPointerDragging,
    revisionState.projectRevision,
  ]);

  // Sync Electron dirty flag immediately when unsaved status flips & handle Save-Before-Close IPC
  useEffect(() => {
    const bridge = getElectronProjectBridge();
    if (!bridge) return;
    bridge.setProjectDirtyState?.({
      dirty: hasUnsavedChanges,
      defaultFileName: `${(currentExp.title || 'tracker_project').replace(/[^a-zA-Z0-9_-]/g, '_')}.trk`,
    });
  }, [hasUnsavedChanges, currentExp.title]);

  useEffect(() => {
    const bridge = getElectronProjectBridge();
    if (!bridge?.onBeforeCloseSaveRequest) return;
    const unsubscribe = bridge.onBeforeCloseSaveRequest(() => {
      void saveProjectTrkInternalRef
        .current(false)
        .then((saved) => {
          bridge.respondCloseSaveResult?.({ saved: Boolean(saved) });
        })
        .catch((err) => {
          console.warn('[CLOSE-SAVE] Save before close failed:', err);
          bridge.respondCloseSaveResult?.({ saved: false });
        });
    });
    return unsubscribe;
  }, []);

  // Immediate synchronous flush on beforeunload, pagehide, and visibilitychange (stable, never tears down per frame)
  useEffect(() => {
    const flushSessionOnUnload = () => {
      if (!isHydratedRef.current) return;
      const snapshot = buildCurrentProjectSnapshotRef.current();
      saveSessionToLocalStorage(snapshot, true);
      void saveWorkspaceToIndexedDB(snapshot, true);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushSessionOnUnload();
      }
    };
    window.addEventListener('beforeunload', flushSessionOnUnload);
    window.addEventListener('pagehide', flushSessionOnUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', flushSessionOnUnload);
      window.removeEventListener('pagehide', flushSessionOnUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // Stable Keyboard shortcut listener (reads live refs so frame playback never tears down window listeners)
  const keydownStateRef = useRef({
    activeTrackId,
    clipStartFrame: clip.startFrame,
    clipEndFrame: clip.endFrame,
    clipStepSize: clip.stepSize,
    tracks,
    handleExportJSON,
    handleSaveAsJSON,
    handleOpenProjectDialog,
    handleLayoutChange,
    handleUndoLastPoint,
    handleRedoLastPoint,
    handleNudgeCurrentPoint,
    handleDeletePoint,
    handleClearTrackPoints: () => handleClearTrackPoints(),
    handleCaptureCurrentVideoSnapshotItem,
    showToast,
  });
  keydownStateRef.current = {
    activeTrackId,
    clipStartFrame: clip.startFrame,
    clipEndFrame: clip.endFrame,
    clipStepSize: clip.stepSize,
    tracks,
    handleExportJSON,
    handleSaveAsJSON,
    handleOpenProjectDialog,
    handleLayoutChange,
    handleUndoLastPoint,
    handleRedoLastPoint,
    handleNudgeCurrentPoint,
    handleDeletePoint,
    handleClearTrackPoints: () => handleClearTrackPoints(),
    handleCaptureCurrentVideoSnapshotItem,
    showToast,
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      if (
        targetEl &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(targetEl.tagName) || targetEl.isContentEditable)
      ) {
        return;
      }

      const st = keydownStateRef.current;
      const curFrame = currentFrameRef.current;

      // Open Project (Ctrl+O or Cmd+O)
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        void st.handleOpenProjectDialog();
        return;
      }

      // Save Project As (Ctrl+Shift+S or Cmd+Shift+S) vs Save Project (Ctrl+S or Cmd+S)
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.shiftKey) {
          st.handleSaveAsJSON();
        } else {
          st.handleExportJSON();
        }
        return;
      }

      // 1. Sub-pixel Point Nudge (Alt + ArrowKeys or ArrowUp/ArrowDown on current frame point)
      if (
        (e.altKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) ||
        (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))
      ) {
        const activeTrk = st.tracks.find((t) => t.id === st.activeTrackId);
        if (activeTrk?.steps.some((s) => s.frame === curFrame)) {
          e.preventDefault();
          const delta = e.shiftKey ? 0.1 : 0.5;
          if (e.key === 'ArrowLeft') st.handleNudgeCurrentPoint(-delta, 0);
          else if (e.key === 'ArrowRight') st.handleNudgeCurrentPoint(delta, 0);
          else if (e.key === 'ArrowUp') st.handleNudgeCurrentPoint(0, -delta);
          else if (e.key === 'ArrowDown') st.handleNudgeCurrentPoint(0, delta);
          return;
        }
      }

      // 1b. Frame-by-frame navigation
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const step = e.shiftKey ? st.clipStepSize * 5 : st.clipStepSize;
        setCurrentFrame((curr) => Math.min(st.clipEndFrame, curr + step));
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const step = e.shiftKey ? st.clipStepSize * 5 : st.clipStepSize;
        setCurrentFrame((curr) => Math.max(st.clipStartFrame, curr - step));
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        setCurrentFrame(st.clipStartFrame);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        setCurrentFrame(st.clipEndFrame);
        return;
      }

      // 2. Undo, Redo & Point Management (Ctrl+Z, Ctrl+Y, Ctrl+Shift+Z)
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))
      ) {
        e.preventDefault();
        st.handleRedoLastPoint();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        st.handleUndoLastPoint();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        st.handleClearTrackPoints();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        st.handleDeletePoint(curFrame);
        return;
      }

      // 3. Tab to cycle tracks
      if (e.key === 'Tab' && st.tracks.length > 1) {
        e.preventDefault();
        const trackIdx = st.tracks.findIndex((t) => t.id === st.activeTrackId);
        if (trackIdx !== -1) {
          const nextIdx = e.shiftKey
            ? (trackIdx - 1 + st.tracks.length) % st.tracks.length
            : (trackIdx + 1) % st.tracks.length;
          setActiveTrackId(st.tracks[nextIdx].id);
        }
        return;
      }

      // 4. Keyboard Shortcuts Modal toggle (? or F1)
      if (e.key === '?' || (e.shiftKey && e.key === '/') || e.key === 'F1') {
        e.preventDefault();
        setIsShortcutsModalOpen((prev) => !prev);
        return;
      }

      // 4b. Metrology Error & Accuracy Audit Modal toggle (Alt+M)
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setIsMetrologyAuditOpen((prev) => !prev);
        return;
      }

      // 4c. Quick Capture Active Viewport to PDF Report Queue (Ctrl+Alt+S / Cmd+Alt+S)
      if ((e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void st.handleCaptureCurrentVideoSnapshotItem().then((snap) => {
          if (snap) {
            setReportSnapshots((prev) => [...prev, snap]);
            st.showToast(
              `Snapshot Queued (Frame ${snap.frameIndex ?? curFrame})`,
              'Added via Ctrl+Alt+S — open PDF Report Builder to review.'
            );
          }
        });
        return;
      }

      // 5. Tools & Overlays toggles + Workflow Focus Presets (single-key shortcuts without Ctrl/Cmd/Alt)
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === 'm') {
          e.preventDefault();
          setShowLoupe((prev) => !prev);
        } else if (key === 'a') {
          e.preventDefault();
          setAxes((prev) => ({ ...prev, visible: !prev.visible }));
        } else if (key === 'c') {
          e.preventDefault();
          setCalibration((prev) => ({ ...prev, visible: !prev.visible }));
        } else if (key === 'v') {
          e.preventDefault();
          setShowVectors((prev) => !prev);
        } else if (key === 't') {
          e.preventDefault();
          setShowTrails((prev) => !prev);
        } else if (key === '1') {
          e.preventDefault();
          st.handleLayoutChange('video-only');
        } else if (key === '2') {
          e.preventDefault();
          st.handleLayoutChange('video-plot');
        } else if (key === '3') {
          e.preventDefault();
          st.handleLayoutChange('split');
        } else if (key === '4') {
          e.preventDefault();
          st.handleLayoutChange('split-3d');
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Global Ctrl+V Clipboard Image Paste into Active Viewport (2D/6-DOF or Last Focused 3D Stereo Camera)
  const pasteDispatchRef = useRef<{
    analysisMode: '2D' | '3D' | '6DOF';
    active3DPasteCam: 'cam1' | 'cam2';
    uploadPrimary: (f: File | File[]) => Promise<void>;
    uploadCam1: (f: File | File[]) => Promise<void>;
    uploadCam2: (f: File | File[]) => Promise<void>;
  }>({
    analysisMode,
    active3DPasteCam,
    uploadPrimary: handleUploadVideo,
    uploadCam1: handleUploadCam1,
    uploadCam2: handleUploadCam2,
  });
  pasteDispatchRef.current = {
    analysisMode,
    active3DPasteCam,
    uploadPrimary: handleUploadVideo,
    uploadCam1: handleUploadCam1,
    uploadCam2: handleUploadCam2,
  };

  useEffect(() => {
    const handleGlobalPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
      ) {
        return;
      }

      const items = e.clipboardData?.items;
      if (!items || items.length === 0) return;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type && item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (!blob) continue;
          e.preventDefault();
          const subtype = (item.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase();
          const ext = subtype === 'jpeg' ? 'jpg' : subtype || 'png';
          const pastedFile = new File(
            [blob],
            blob.name && blob.name !== 'image.png' ? blob.name : `clipboard_frame_${Date.now()}.${ext}`,
            { type: item.type || 'image/png' }
          );

          const ctx = pasteDispatchRef.current;
          if (ctx.analysisMode === '3D') {
            if (ctx.active3DPasteCam === 'cam2') {
              void ctx.uploadCam2(pastedFile);
            } else {
              void ctx.uploadCam1(pastedFile);
            }
          } else {
            void ctx.uploadPrimary(pastedFile);
          }
          return;
        }
      }
    };

    window.addEventListener('paste', handleGlobalPaste);
    return () => window.removeEventListener('paste', handleGlobalPaste);
  }, []);

  const handleClearTrackPoints = () => {
    const activeTrack = historyStateRef.current.tracks.find((t) => t.id === activeTrackId);
    if (
      !activeTrack ||
      (activeTrack.steps.length === 0 &&
        !(activeTrack.stepsCam1 && activeTrack.stepsCam1.length > 0) &&
        !(activeTrack.stepsCam2 && activeTrack.stepsCam2.length > 0))
    ) {
      return;
    }

    pushHistorySnapshot('Clear Track Points');
    setTracks((prev) =>
      prev.map((trk) =>
        trk.id === activeTrackId
          ? { ...trk, steps: [], stepsCam1: [], stepsCam2: [] }
          : trk
      )
    );
  };

  // Calibration updates (2D) — stores nominal L_0 only (never mutated by thermal expansion)
  const handleUpdateCalibration = (updates: Partial<Calibration>) => {
    const updated = { ...calibration, ...updates };
    setCalibration(updated);
    setTracks((prev) => refreshAllTrackKinematics(prev, axes, updated));
    if (updates.realLength !== undefined || updates.pointA !== undefined || updates.pointB !== undefined) {
      appendAuditEntry(
        'CALIBRATION',
        `2D Calibration updated: L0 = ${updated.realLength} ${updated.unit}`,
        { realLength: updated.realLength, unit: updated.unit, pointA: updated.pointA, pointB: updated.pointB }
      );
    }
  };

  // Batch II: Traceability, Ambient Environment & Standards Profile update handlers
  const handleUpdateTraceability = useCallback(
    (next: MetrologicalTraceabilityRecord) => {
      setTraceability(next);
      const nextFactor = evaluateThermalScaleCorrection({
        nominalLengthM: 1.0,
        ambientTempC: ambientEnvironment.ambientTempC,
        scaleBarMaterial: next.scaleBarMaterial,
        profile: metrologyProfile,
      }).thermalScaleFactor;
      if (analysisMode === '2D') {
        setTracks((prev) =>
          refreshAllTrackKinematics(prev, axes, calibration, nextFactor, localSoundSpeedMps)
        );
      }
      appendAuditEntry(
        'TRACEABILITY_UPDATE',
        `CSIR-NPL traceability updated: ${next.certificateNumber} (${next.scaleBarMaterial}, due ${next.calibrationDueDateIso})`,
        next
      );
    },
    [
      ambientEnvironment.ambientTempC,
      metrologyProfile,
      analysisMode,
      axes,
      calibration,
      localSoundSpeedMps,
      refreshAllTrackKinematics,
      appendAuditEntry,
    ]
  );

  const handleUpdateAmbientEnvironment = useCallback(
    (next: AmbientRangeEnvironment) => {
      setAmbientEnvironment(next);
      const nextSoundSpeed = computeLocalSpeedOfSoundMps(next);
      const nextFactor = evaluateThermalScaleCorrection({
        nominalLengthM: 1.0,
        ambientTempC: next.ambientTempC,
        scaleBarMaterial: traceability.scaleBarMaterial,
        profile: metrologyProfile,
      }).thermalScaleFactor;
      if (analysisMode === '2D') {
        setTracks((prev) =>
          refreshAllTrackKinematics(prev, axes, calibration, nextFactor, nextSoundSpeed)
        );
      }
      appendAuditEntry(
        'TRACEABILITY_UPDATE',
        `Ambient environment updated: T=${next.ambientTempC.toFixed(1)} deg C, P=${next.ambientPressureHpa.toFixed(1)} hPa, RH=${next.relativeHumidityPct.toFixed(0)}% (a=${nextSoundSpeed.toFixed(2)} m/s)`,
        next
      );
    },
    [
      traceability.scaleBarMaterial,
      metrologyProfile,
      analysisMode,
      axes,
      calibration,
      refreshAllTrackKinematics,
      appendAuditEntry,
    ]
  );

  const handleUpdateMetrologyProfile = useCallback(
    (nextProfile: MetrologyStandardsProfile) => {
      setMetrologyProfile(nextProfile);
      appendAuditEntry(
        'TRACEABILITY_UPDATE',
        `Metrology Standards Profile switched to ${nextProfile.profileId} (v${nextProfile.version})`,
        nextProfile
      );
    },
    [appendAuditEntry]
  );

  // Axes updates (2D)
  const handleUpdateAxes = (updates: Partial<CoordinateAxes>) => {
    const updated = { ...axes, ...updates };
    setAxes(updated);
    setTracks((prev) => refreshAllTrackKinematics(prev, updated, calibration));
  };

  // Single canonical stereo sync / anchor / calibration / clip commit handler.
  // Synchronously resolves triangulation & clip updates, re-fuses every stereo track via functional setTracks,
  // syncs Plot t0 tare & metrology audit inputs on the same render tick, and appends a single IST audit entry.
  const commitStereoSyncAndRefuse = useCallback(
    (
      nextTriangulation?: Partial<TriangulationConfig>,
      nextCam1Clip?: Partial<ClipSettings>,
      nextCam2Clip?: Partial<ClipSettings>,
      reasonLabel = 'Update Stereo Sync'
    ) => {
      pushHistorySnapshot(reasonLabel);

      const ctx = latestSyncContextRef.current;
      const prevTri = historyStateRef.current.triangulation;
      const prevTracksSnapshot = historyStateRef.current.tracks;

      const committed = commitStereoSyncState({
        prevTracks: prevTracksSnapshot,
        prevClip: ctx.clip,
        prevTriangulation: prevTri,
        analysisMode: ctx.analysisMode,
        activeTrackId: ctx.activeTrackId,
        nextTriangulation,
        nextCam1Clip,
        nextCam2Clip,
        reasonLabel,
        metrologyProfile: ctx.metrologyProfile,
        thermalScaleFactor: ctx.thermalScaleFactor,
      });

      // Synchronously advance refs before state setters flush so back-to-back edits never read stale state
      historyStateRef.current = {
        ...historyStateRef.current,
        tracks: committed.nextTracks,
        triangulation: committed.mergedTriangulation,
      };
      if (committed.cam1Touched || committed.timeUnitChanged) {
        latestSyncContextRef.current = {
          ...ctx,
          clip: committed.nextClip,
        };
      }

      setTriangulation(committed.mergedTriangulation);

      if (committed.cam1Touched) {
        setClip(committed.nextClip);
        setCurrentFrame((curr) =>
          Math.max(
            committed.nextClip.startFrame,
            Math.min(committed.nextClip.endFrame, curr)
          )
        );
      } else if (committed.timeUnitChanged) {
        setClip((prev) => ({ ...prev, timeUnit: committed.nextClip.timeUnit }));
      }

      // Functional update guarantees fresh tracks and brand-new track/steps references on every commit
      setTracks((prevTracks) => {
        if (prevTracks === prevTracksSnapshot) {
          return committed.nextTracks;
        }
        const fresh = refuseTracksForStereoConfig(
          prevTracks,
          committed.nextClip,
          committed.mergedTriangulation,
          ctx.analysisMode,
          ctx.activeTrackId,
          {
            metrologyProfile: ctx.metrologyProfile,
            thermalScaleFactor: ctx.thermalScaleFactor,
          }
        );
        historyStateRef.current = {
          ...historyStateRef.current,
          tracks: fresh.nextTracks,
        };
        return fresh.nextTracks;
      });

      // Immediately synchronize Plot Event-Zero (t0) tare to the new tau = 0 anchor on the same render tick
      if (committed.anchorChanged && ctx.analysisMode === '3D') {
        const activeTrk =
          committed.nextTracks.find((t) => t.id === ctx.activeTrackId) ||
          committed.nextTracks[0];
        const hasAnchorStep = Boolean(
          activeTrk?.steps?.some(
            (s) =>
              !s.rejected &&
              s.valid !== false &&
              (s.frame === committed.nextAnchorCam1 ||
                (s.eventTimeSec !== undefined && Math.abs(s.eventTimeSec) < 1e-6))
          )
        );
        setGraphConfig((prev) => ({
          ...prev,
          referenceFrameT0: hasAnchorStep ? committed.nextAnchorCam1 : null,
          zoomDomainX: null,
        }));
      }

      if (committed.calibrationWarning) {
        showToastRef.current(
          'Uncalibrated 3D DLT Configuration',
          committed.calibrationWarning,
          'warning'
        );
      }

      appendAuditEntryRef.current(
        committed.auditCategory,
        committed.auditSummary,
        committed.auditDetails
      );

      return committed;
    },
    [pushHistorySnapshot]
  );

  // 3D Triangulation Calibration Modal Save -> canonical commitStereoSyncAndRefuse
  const handleSaveTriangulation = useCallback(
    (updatedConfig: TriangulationConfig) => {
      commitStereoSyncAndRefuse(
        updatedConfig,
        undefined,
        updatedConfig.clipCam2,
        'Update 3D Stereo Calibration'
      );
    },
    [commitStereoSyncAndRefuse]
  );

  // DualVideoPlayerView partial triangulation/anchor/sync updates -> canonical commitStereoSyncAndRefuse
  const handleUpdateTriangulationPartial = useCallback(
    (updates: Partial<TriangulationConfig>) => {
      commitStereoSyncAndRefuse(
        updates,
        undefined,
        updates.clipCam2,
        updates.syncConfig ? 'Stereo Anchor & Sync Update' : 'Update 3D Stereo Rig'
      );
    },
    [commitStereoSyncAndRefuse]
  );

  // Pure per-camera metadata hydration from <video onLoadedMetadata> (Fix C4).
  // NEVER sets userTrimmed: true and NEVER clones into or touches the opposite camera.
  const handleHydrateCameraMetadata = useCallback(
    (camId: 'cam1' | 'cam2', meta: { totalFrames: number; playbackFps?: number }) => {
      const safeTotal = Math.max(1, Math.round(meta.totalFrames || 1));
      const maxFrameIdx = safeTotal - 1;
      const safePlaybackFps =
        meta.playbackFps && Number.isFinite(meta.playbackFps) && meta.playbackFps > 0
          ? meta.playbackFps
          : undefined;

      if (camId === 'cam1') {
        setClip((prev) => {
          const isUninitialized =
            !prev.userTrimmed &&
            (!prev.initialized || (prev.totalFrames === 10000 && prev.endFrame === 9999));
          const nextStart = isUninitialized
            ? 0
            : Math.max(0, Math.min(maxFrameIdx, prev.startFrame));
          const nextEnd = isUninitialized
            ? maxFrameIdx
            : Math.max(nextStart, Math.min(maxFrameIdx, prev.endFrame));
          const nextPlaybackFps = isUninitialized && safePlaybackFps ? safePlaybackFps : prev.playbackFps;

          if (
            prev.initialized &&
            prev.totalFrames === safeTotal &&
            prev.startFrame === nextStart &&
            prev.endFrame === nextEnd &&
            prev.playbackFps === nextPlaybackFps
          ) {
            return prev;
          }

          return {
            ...prev,
            startFrame: nextStart,
            endFrame: nextEnd,
            totalFrames: safeTotal,
            playbackFps: nextPlaybackFps,
            initialized: true,
          };
        });
        return;
      }

      setTriangulation((prev) => {
        const existing = prev.clipCam2;
        const baseFps2 = existing?.fps || prev.fpsCam2 || safePlaybackFps || 30;
        const base = existing ?? createIndependentDefaultClip(baseFps2, safeTotal);
        const isUninitialized =
          !existing ||
          (!existing.userTrimmed &&
            (!existing.initialized || (existing.totalFrames === 10000 && existing.endFrame === 9999)));
        const nextStart = isUninitialized
          ? 0
          : Math.max(0, Math.min(maxFrameIdx, base.startFrame));
        const nextEnd = isUninitialized
          ? maxFrameIdx
          : Math.max(nextStart, Math.min(maxFrameIdx, base.endFrame));
        const nextPlaybackFps =
          isUninitialized && safePlaybackFps ? safePlaybackFps : base.playbackFps;

        if (
          existing?.initialized &&
          existing.totalFrames === safeTotal &&
          existing.startFrame === nextStart &&
          existing.endFrame === nextEnd &&
          existing.playbackFps === nextPlaybackFps
        ) {
          return prev;
        }

        return {
          ...prev,
          clipCam2: {
            ...base,
            startFrame: nextStart,
            endFrame: nextEnd,
            totalFrames: safeTotal,
            playbackFps: nextPlaybackFps,
            initialized: true,
          },
        };
      });
    },
    []
  );

  // Unified Clip Settings & Stereo Sync Save Propagation -> canonical commitStereoSyncAndRefuse
  const handleSaveClipAndSyncSettings = useCallback(
    (
      clipUpdates: Partial<ClipSettings>,
      triUpdates?: Partial<TriangulationConfig>
    ) => {
      commitStereoSyncAndRefuse(
        triUpdates,
        clipUpdates,
        triUpdates?.clipCam2,
        'Update Clip & Sync Settings'
      );
    },
    [commitStereoSyncAndRefuse]
  );

  // Automatic Container FPS Probe for ALL video sources (built-in samples, presets, .trk restores, relinks, URLs)
  useEffect(() => {
    if (isSynthetic || aviLoader || !videoUrl) return;
    if (lastProbedVideoUrlCam1Ref.current === videoUrl && clip.containerFpsMeta && clip.containerFpsSource && clip.containerFpsSource !== 'default') {
      return;
    }
    let cancelled = false;
    lastProbedVideoUrlCam1Ref.current = videoUrl;
    const probeTarget: File | string =
      videoUrl.startsWith('blob:') && activeVideoFileCam1Ref.current
        ? activeVideoFileCam1Ref.current
        : videoUrl;
    void probeVideoFramerate(probeTarget, { videoUrl }).then((probe) => {
      if (cancelled) return;
      setClip((prev) => applyContainerProbeToClip(prev, probe, { keepTrims: prev.userTrimmed === true }));
    });
    return () => {
      cancelled = true;
    };
  }, [videoUrl, isSynthetic, aviLoader, clip.containerFpsMeta, clip.containerFpsSource]);

  useEffect(() => {
    if (isSynthetic || aviLoaderCam2 || !videoUrlCam2) return;
    const cam2Clip = triangulation.clipCam2;
    if (lastProbedVideoUrlCam2Ref.current === videoUrlCam2 && cam2Clip?.containerFpsMeta && cam2Clip?.containerFpsSource && cam2Clip.containerFpsSource !== 'default') {
      return;
    }
    let cancelled = false;
    lastProbedVideoUrlCam2Ref.current = videoUrlCam2;
    const probeTarget: File | string =
      videoUrlCam2.startsWith('blob:') && activeVideoFileCam2Ref.current
        ? activeVideoFileCam2Ref.current
        : videoUrlCam2;
    void probeVideoFramerate(probeTarget, { videoUrl: videoUrlCam2 }).then((probe) => {
      if (cancelled) return;
      setTriangulation((prev) => {
        const baseCam2 = resolveEffectiveClipCam2(prev, clip);
        return {
          ...prev,
          clipCam2: applyContainerProbeToClip(baseCam2, probe, { keepTrims: baseCam2.userTrimmed === true }),
        };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [videoUrlCam2, isSynthetic, aviLoaderCam2, triangulation.clipCam2?.containerFpsMeta, triangulation.clipCam2?.containerFpsSource]);

  // Track management
  const handleAddTrack = (name: string, color: string, mass: number) => {
    const newTrack: Track = {
      id: `track-${Date.now()}`,
      name,
      color,
      mass,
      footprint: 'circle',
      steps: [],
      visible: true,
      showVectors: true,
      showTrails: true,
      showLabels: true,
    };
    setTracks((prev) => [...prev, newTrack]);
    setActiveTrackId(newTrack.id);
  };

  const handleUpdateTrack = (trackId: string, updates: Partial<Track>) => {
    setTracks((prev) =>
      prev.map((trk) => {
        if (trk.id !== trackId) return trk;
        const updated = { ...trk, ...updates };
        if (updates.mass !== undefined) {
          updated.steps = analysisMode === '3D'
            ? computeKinematics3D(updated.steps, updated.mass)
            : computeKinematics(updated.steps, updated.mass);
        }
        return updated;
      })
    );
  };

  const handleDeleteTrack = (trackId: string) => {
    if (tracks.length <= 1) return;
    setTracks((prev) => {
      const remaining = prev.filter((t) => t.id !== trackId);
      if (activeTrackId === trackId) {
        setActiveTrackId(remaining[0].id);
      }
      return remaining;
    });
  };

  // Export CSV (Certified Defense Telemetry & Range Safety Metrology Header)
  const handleExportCSV = () => {
    const activeTrack = tracks.find((t) => t.id === activeTrackId) || tracks[0];
    if (!activeTrack || activeTrack.steps.length === 0) return;

    const csvStr = buildCertifiedDefenseTelemetryCSV(
      activeTrack,
      clip,
      analysisMode,
      graphConfig,
      'defense',
      's',
      triangulation,
      triangulation.syncConfig?.irigOriginIso || aviLoader?.metadata?.irigTiming?.triggerTimecode,
      calibration,
      {
        metrologyProfile,
        traceability,
        ambientEnvironment,
        provenanceHashes,
        auditTrail,
      }
    );

    const fileName = `${activeTrack.name}_certified_defense_telemetry.csv`;
    const blob = new Blob([csvStr], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    const csvSha256 = computeSha256Hex(csvStr);
    setProvenanceHashes((prev) => ({
      ...prev,
      lastExportCsvSha256: csvSha256,
    }));
    appendAuditEntry('EXPORT', `Exported certified CSV (${fileName})`, {
      fileName,
      csvSha256,
      trackId: activeTrack.id,
    });
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }, 5000);
  };

  const activeTrackObj = tracks.find((t) => t.id === activeTrackId) || tracks[0];
  const currentStepObj = activeTrackObj?.steps.find((s) => s.frame === currentFrame);
  const canUndo = undoStack.length > 0 || (activeTrackObj?.steps.length ?? 0) > 0;
  const canRedo = redoStack.length > 0;

  const normMetrologyMode: '2d' | '3d_stereo' | '6dof' =
    analysisMode === '3D' ? '3d_stereo' : analysisMode === '6DOF' ? '6dof' : '2d';

  const activeAuditReports = React.useMemo(() => {
    const raw = activeTrackObj?.steps || [];
    const { panel1ErrorReport, panel2ErrorReport } = deriveSixChannelSeries(
      raw,
      graphConfig,
      (graphConfig.varX || 't') === 't',
      {
        analysisMode: normMetrologyMode,
        fps: clip.fps,
        calibration,
        triangulation,
        profile: metrologyProfile,
        traceability,
        ambientEnvironment,
        soundSpeedMps: localSoundSpeedMps,
      }
    );
    return { panel1ErrorReport, panel2ErrorReport };
  }, [
    tracks,
    activeTrackObj,
    graphConfig,
    normMetrologyMode,
    clip.fps,
    calibration,
    triangulation,
    triangulation?.syncConfig?.anchorFrameCam1,
    triangulation?.syncConfig?.anchorFrameCam2,
    metrologyProfile,
    traceability,
    ambientEnvironment,
    localSoundSpeedMps,
  ]);

  // Single Source of Truth TelemetryRunSnapshot shared across PlotView, TableView, CSV, and PDF
  const activeTelemetrySnapshot = React.useMemo(
    () =>
      buildTelemetrySnapshot({
        track: activeTrackObj,
        graphConfig,
        analysisMode,
        clip,
        calibration,
        soundSpeedMps: localSoundSpeedMps,
        referenceSensor: referenceSensorCsv,
      }),
    [
      activeTrackObj,
      graphConfig,
      analysisMode,
      clip,
      calibration,
      localSoundSpeedMps,
      referenceSensorCsv,
    ]
  );

  // Reusable 24px Panel Header Bar with Maximize / Restore, Collapse, and Quick Swap
  const renderPanelHeader = (
    panelId: 'video' | '3d' | 'graph' | 'table',
    title: string,
    subtitle: string,
    icon: React.ReactNode,
    onCollapse?: () => void
  ) => {
    const isMax = maximizedPanel === panelId;
    return (
      <div className="h-[24px] bg-[#E2E8F0] border-b border-[#CBD5E1] px-2.5 flex items-center justify-between text-[11px] select-none shrink-0">
        <div className="flex items-center gap-1.5 font-bold text-[#1E293B] truncate">
          <span className="text-[#2563EB] shrink-0">{icon}</span>
          <span>{title}</span>
          {subtitle && (
            <span className="font-mono text-[10px] font-normal text-[#64748B] ml-1 truncate">
              {subtitle}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setIsPanesSwapped((prev) => !prev)}
            className="h-[18px] px-1.5 rounded-[2px] bg-white hover:bg-[#F8FAFC] border border-[#CBD5E1] text-[#334155] flex items-center gap-0.5 text-[10px] font-semibold cursor-pointer"
            title="Quick Swap Left & Right Workspace Panes"
          >
            <ArrowLeftRight className="w-2.5 h-2.5 text-[#2563EB]" />
            <span className="hidden sm:inline">Swap</span>
          </button>
          {onCollapse && !isMax && (
            <button
              type="button"
              onClick={onCollapse}
              className="h-[18px] px-1 rounded-[2px] bg-white hover:bg-[#F8FAFC] border border-[#CBD5E1] text-[#334155] flex items-center gap-0.5 text-[10px] font-semibold cursor-pointer"
              title="Collapse Panel to Status Tab"
            >
              <ChevronDown className="w-2.5 h-2.5" />
            </button>
          )}
          <button
            id={`btn-maximize-panel-${panelId}`}
            type="button"
            onClick={() => setMaximizedPanel(isMax ? 'none' : panelId)}
            className={`h-[18px] px-1.5 rounded-[2px] border flex items-center gap-1 text-[10px] font-bold transition-colors cursor-pointer ${
              isMax
                ? 'bg-[#2563EB] text-white border-[#1D4ED8]'
                : 'bg-white hover:bg-[#F8FAFC] text-[#1E293B] border-[#CBD5E1]'
            }`}
            title={isMax ? 'Restore Split-Pane Workspace' : `Maximize ${title} to Full Screen`}
          >
            {isMax ? <Minimize2 className="w-2.5 h-2.5" /> : <Maximize2 className="w-2.5 h-2.5" />}
            <span>{isMax ? 'Restore' : 'Max'}</span>
          </button>
        </div>
      </div>
    );
  };

  // Render Video Feed Content (Single Camera 2D/6DOF or Dual Camera 3D Stereo)
  const renderVideoFeedContent = () => (
    <div className="flex flex-col h-full w-full overflow-hidden">
      {(pendingRelinkCam1Name || (analysisMode === '3D' && pendingRelinkCam2Name)) && (
        <div className="flex items-center justify-between gap-2 px-2.5 py-1 bg-[#181B20] text-[#F8FAFC] border-b border-[#F59E0B]/60 text-[11px] font-mono shrink-0">
          <div className="flex items-center gap-2 truncate">
            <span className="inline-block w-2 h-2 bg-[#F59E0B] shrink-0" />
            <span className="truncate">
              {analysisMode === '3D'
                ? `3D telemetry restored — media offline:${
                    pendingRelinkCam1Name ? ` Cam 1 (${pendingRelinkCam1Name})` : ''
                  }${
                    pendingRelinkCam1Name && pendingRelinkCam2Name ? ' ·' : ''
                  }${
                    pendingRelinkCam2Name ? ` Cam 2 (${pendingRelinkCam2Name})` : ''
                  }`
                : `Project telemetry restored (${pendingRelinkCam1Name}).`}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <input
              ref={relinkCam1InputRef}
              type="file"
              multiple
              accept={ACCEPTED_VIDEO_ACCEPT_STRING}
              onChange={(e) => {
                const files = e.target.files ? Array.from(e.target.files) : [];
                if (files.length > 0) {
                  const payload = files.length === 1 ? files[0] : files;
                  if (analysisMode === '3D') {
                    void handleUploadStereoSlot('cam1', payload, true, true);
                  } else {
                    void handleUploadVideo(payload, true, true);
                  }
                  e.target.value = '';
                }
              }}
              className="hidden"
            />
            {analysisMode === '3D' && (
              <input
                ref={relinkCam2InputRef}
                type="file"
                multiple
                accept={ACCEPTED_VIDEO_ACCEPT_STRING}
                onChange={(e) => {
                  const files = e.target.files ? Array.from(e.target.files) : [];
                  if (files.length > 0) {
                    const payload = files.length === 1 ? files[0] : files;
                    void handleUploadStereoSlot('cam2', payload, true, true);
                    e.target.value = '';
                  }
                }}
                className="hidden"
              />
            )}
            {analysisMode === '3D' ? (
              <>
                {pendingRelinkCam1Name && (
                  <button
                    type="button"
                    onClick={() => relinkCam1InputRef.current?.click()}
                    className="px-2 py-0.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-semibold rounded-[2px] border border-[#1E40AF] text-[10px] cursor-pointer"
                  >
                    [Relink Cam 1]
                  </button>
                )}
                {pendingRelinkCam2Name && (
                  <button
                    type="button"
                    onClick={() => relinkCam2InputRef.current?.click()}
                    className="px-2 py-0.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-semibold rounded-[2px] border border-[#1E40AF] text-[10px] cursor-pointer"
                  >
                    [Relink Cam 2]
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                onClick={() => relinkCam1InputRef.current?.click()}
                className="px-2 py-0.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-semibold rounded-[2px] border border-[#1E40AF] text-[10px] cursor-pointer"
              >
                [Relink Media / Video]
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setPendingRelinkCam1Name(null);
                setPendingRelinkCam2Name(null);
              }}
              className="px-1.5 py-0.5 bg-[#2A2E37] hover:bg-[#3A404C] text-slate-200 rounded-[2px] text-[10px] cursor-pointer"
              title="Dismiss relink banner and continue on synthetic telemetry canvas"
            >
              ✕
            </button>
          </div>
        </div>
      )}
      <div className="flex-1 min-h-0 overflow-hidden">
        <PanelErrorBoundary
          panelName={analysisMode === '3D' ? 'Stereo Video Feed' : 'Video Player'}
          onEmergencyExportTrk={handleExportJSON}
          onErrorCaught={(err, _stack, panel) => {
            getElectronProjectBridge()?.writeCrashLog?.({
              category: 'PANEL_ERROR',
              detail: { panel, message: err.message },
            });
          }}
        >
        {analysisMode === '3D' ? (
          <DualVideoPlayerView
            tracks={tracks}
            activeTrackId={activeTrackId}
            onAddPoint3D={handleAddPoint3D}
            onRecordStereoObservation={handleRecordStereoObservation}
            onAutoAlignCam2Origin={handleAutoAlignCam2Origin}
            stereoSeekRequest={stereoSeekRequest}
            restoredFrameCam2={restoredFrameCam2}
            onCurrentFrameCam2Change={setCurrentFrameCam2}
            onRegisterPlaybackAbort={(fn) => {
              activeDualPlaybackAbortRef.current = fn;
            }}
            onPlayingChange={setIsVideoPlaying}
            onDeletePoint={handleDeletePoint}
            clip={clip}
            onUpdateClip={(updates) => handleSaveClipAndSyncSettings(updates)}
            onHydrateCameraMetadata={handleHydrateCameraMetadata}
            triangulation={triangulation}
            onUpdateTriangulation={handleUpdateTriangulationPartial}
            currentFrame={currentFrame}
            onFrameChange={setCurrentFrame}
            videoUrlCam1={videoUrl}
            videoUrlCam2={videoUrlCam2}
            aviLoaderCam1={aviLoader}
            aviLoaderCam2={aviLoaderCam2}
            codecDiagnosticCam1={codecDiagnosticCam1}
            codecDiagnosticCam2={codecDiagnosticCam2}
            onClearCodecDiagnosticCam1={() => setCodecDiagnosticCam1(null)}
            onClearCodecDiagnosticCam2={() => setCodecDiagnosticCam2(null)}
            pendingMrawCam1={pendingMrawCam1}
            pendingMrawCam2={pendingMrawCam2}
            onAttachMrawSidecarCam1={(cihFile) => resolvePendingMraw('cam1', cihFile)}
            onAttachMrawSidecarCam2={(cihFile) => resolvePendingMraw('cam2', cihFile)}
            onApplyMrawManualSpecsCam1={(specs) => resolvePendingMraw('cam1', null, specs)}
            onApplyMrawManualSpecsCam2={(specs) => resolvePendingMraw('cam2', null, specs)}
            onDismissPendingMrawCam1={() => setPendingMrawCam1(null)}
            onDismissPendingMrawCam2={() => setPendingMrawCam2(null)}
            activePasteTargetCam={active3DPasteCam}
            onActiveCameraChange={setActive3DPasteCam}
            onUploadCam1={handleUploadCam1}
            onUploadCam2={handleUploadCam2}
            showTrails={showTrails}
            showVectors={showVectors}
            showLoupe={showLoupe}
            autoAdvance={autoAdvance}
            requireShiftToMark={requireShiftToMark}
            onUndoLastPoint={handleUndoLastPoint}
            onRedoLastPoint={handleRedoLastPoint}
            canUndo={canUndo}
            canRedo={canRedo}
            onBeginHistoryAction={pushHistorySnapshot}
            onOpenFormatsModal={handleOpenFormatsModal}
            onOpenTriangulationModal={() => setIsTriModalOpen(true)}
            calibration={calibration}
            onRegisterSnapshotGetter={(getter) => {
              snapshotGetterRef.current = getter;
            }}
            onRegisterBatchFrameExtractor={(extractor) => {
              batchFrameExtractorRef.current = extractor;
            }}
            onSnapToReport={handleSnapToReport}
          />
        ) : (
          <VideoPlayerView
            videoUrl={videoUrl}
            aviLoader={aviLoader}
            codecDiagnostic={codecDiagnosticCam1}
            onClearCodecDiagnostic={() => setCodecDiagnosticCam1(null)}
            pendingMraw={pendingMrawCam1}
            onAttachMrawSidecar={(cihFile) => resolvePendingMraw('cam1', cihFile)}
            onApplyMrawManualSpecs={(specs) => resolvePendingMraw('cam1', null, specs)}
            onDismissPendingMraw={() => setPendingMrawCam1(null)}
            isSynthetic={isSynthetic || (!videoUrl && !aviLoader && Boolean(pendingRelinkCam1Name))}
            syntheticType={currentExp.syntheticType || currentExp.id}
            fileName={currentExp.title}
            onUploadVideo={handleUploadVideo}
            onOpenFormatsModal={handleOpenFormatsModal}
            tracks={tracks}
            activeTrackId={activeTrackId}
            onAddPoint={handleAddPoint}
            onUpdatePoint={handleUpdatePoint}
            onDeleteCurrentPoint={handleDeletePoint}
            calibration={calibration}
            onUpdateCalibration={handleUpdateCalibration}
            axes={axes}
            onUpdateAxes={handleUpdateAxes}
            clip={clip}
            onUpdateClip={(updates) => {
              if (
                updates.fps !== undefined ||
                updates.captureFps !== undefined ||
                updates.containerFps !== undefined ||
                updates.containerFpsAuto !== undefined
              ) {
                handleSaveClipAndSyncSettings(updates);
              } else {
                setClip((prev) => ({ ...prev, ...updates }));
              }
            }}
            currentFrame={currentFrame}
            onFrameChange={setCurrentFrame}
            onPlayingChange={setIsVideoPlaying}
            showTrails={showTrails}
            showVectors={showVectors}
            showLoupe={showLoupe}
            autoAdvance={autoAdvance}
            requireShiftToMark={requireShiftToMark}
            onUndoLastPoint={handleUndoLastPoint}
            onRedoLastPoint={handleRedoLastPoint}
            canUndo={canUndo}
            canRedo={canRedo}
            onBeginHistoryAction={pushHistorySnapshot}
            onNudgeCurrentPoint={(dpx, dpy) => handleNudgeCurrentPoint(dpx, dpy, 1)}
            onRegisterSnapshotGetter={(getter) => {
              snapshotGetterRef.current = getter;
            }}
            onRegisterBatchFrameExtractor={(extractor) => {
              batchFrameExtractorRef.current = extractor;
            }}
            onSnapToReport={handleSnapToReport}
          />
        )}
        </PanelErrorBoundary>
      </div>
    </div>
  );

  const showRightTelemetryPane = layout !== 'video-only' && !isRightPaneCollapsed;
  const effectiveLeftWidthPct =
    !showRightTelemetryPane
      ? 100
      : isLeftPaneCollapsed
      ? 0
      : leftPaneWidthPct;

  return (
    <div id="tracker-app-root" className="flex flex-col h-screen w-screen overflow-hidden bg-[#F1F3F5] text-[#1E293B]">
      {/* Bar 1: 28px Classic Desktop Application Menu Bar */}
      <Navbar
        currentExperimentId={currentExp.id}
        currentExperimentTitle={currentExp.title}
        onSelectExperiment={handleSelectExperiment}
        onUploadVideo={handleUploadVideo}
        onOpenProject={handleOpenProjectFile}
        onOpenProjectDialog={() => void handleOpenProjectDialog()}
        onExportJSON={handleExportJSON}
        onSaveAsJSON={handleSaveAsJSON}
        onExportOspXml={() => void handleExportOspXml()}
        onSaveToFolder={handleSaveToFolder}
        recentProjects={recentProjects}
        onOpenRecentProject={(item) => void handleOpenRecentProject(item)}
        onExportCSV={handleExportCSV}
        onOpenPdfReport={handleOpenReportModal}
        onOpenHelp={() => setIsHelpOpen(true)}
        onOpenShortcuts={() => setIsShortcutsModalOpen(true)}
        onOpenFormatsModal={handleOpenFormatsModal}
        onOpenDownloadExe={() => setIsDownloadExeOpen(true)}
        tracks={tracks}
        activeTrackId={activeTrackId}
        onSelectTrack={setActiveTrackId}
        onOpenTrackManager={() => setIsTrackManagerOpen(true)}
        onClearTrackPoints={handleClearTrackPoints}
        onUndoLastPoint={handleUndoLastPoint}
        onRedoLastPoint={handleRedoLastPoint}
        canUndo={canUndo}
        canRedo={canRedo}
        undoCount={undoStack.length}
        redoCount={redoStack.length}
        requireShiftToMark={requireShiftToMark}
        onToggleRequireShiftToMark={() => setRequireShiftToMark((prev) => !prev)}
        autoAdvance={autoAdvance}
        onToggleAutoAdvance={() => setAutoAdvance((prev) => !prev)}
        onOpenClipSettings={() => setIsClipModalOpen(true)}
        showTrails={showTrails}
        onToggleTrails={() => setShowTrails((prev) => !prev)}
        showVectors={showVectors}
        onToggleVectors={() => setShowVectors((prev) => !prev)}
        showLoupe={showLoupe}
        onToggleLoupe={() => setShowLoupe((prev) => !prev)}
        axes={axes}
        onToggleAxes={() => handleUpdateAxes({ visible: !axes.visible })}
        onToggleGrid={() => handleUpdateAxes({ gridVisible: !axes.gridVisible })}
        calibration={calibration}
        onToggleCalibration={() => handleUpdateCalibration({ visible: !calibration.visible })}
        onOpenCalibrationModal={() => setIsCalModalOpen(true)}
        onOpenTriangulationModal={() => setIsTriModalOpen(true)}
        onOpenMonocular6DoFModal={() => setIsMonocular6DoFOpen(true)}
        onOpenAutoTracker={() => setIsAutoTrackerOpen(true)}
        graphConfig={graphConfig}
        onUpdateGraphConfig={handleUpdateGraphConfig}
        layout={layout}
        onLayoutChange={handleLayoutChange}
        onResetSplitters={() => {
          updateLeftPaneWidth(50);
          updateTopRightHeight(50);
          updateLeftTopHeight(50);
        }}
        onSwapPanes={() => setIsPanesSwapped((prev) => !prev)}
        onOpenMetrologyAudit={() => {
          setMetrologyAuditPanel('panel1');
          setIsMetrologyAuditOpen(true);
        }}
        onOpenBistModal={() => setIsBistModalOpen(true)}
        onResetWorkspace={handleResetWorkspace}
        hasUnsavedChanges={hasUnsavedChanges}
      />

      {/* Save / Project Notification Floating Toast */}
      {saveToast && (
        <div
          className={`fixed top-12 left-1/2 -translate-x-1/2 z-50 bg-[#181B20] text-[#E2E8F0] px-4 py-2 rounded-[3px] border shadow-2xl flex items-center gap-2.5 text-xs font-mono pointer-events-none max-w-[92vw] ${
            saveToast.variant === 'warning'
              ? 'border-[#F59E0B]'
              : 'border-[#2A2E37]'
          }`}
        >
          {saveToast.variant === 'warning' ? (
            <AlertTriangle className="w-4 h-4 text-[#F59E0B] shrink-0" />
          ) : (
            <CheckCircle2 className="w-4 h-4 text-[#2563EB] shrink-0" />
          )}
          <div>
            <div className="font-bold text-white text-xs">{saveToast.message}</div>
            {saveToast.sub && (
              <div
                className={`text-[10px] ${
                  saveToast.variant === 'warning' ? 'text-amber-200' : 'text-slate-300'
                }`}
              >
                {saveToast.sub}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tier 3 Universal Codec Bridge Progress Banner */}
      {transcodeProgress && (
        <div className="fixed top-12 left-1/2 -translate-x-1/2 z-50 bg-[#181B20] text-[#E2E8F0] px-4 py-2.5 rounded-[3px] border border-[#2563EB] shadow-2xl flex flex-col gap-1.5 text-xs font-mono min-w-[340px]">
          <div className="flex items-center justify-between gap-3">
            <span className="font-bold text-white">{transcodeProgress.text}</span>
            <span className="text-[#38bdf8] font-bold">{Math.round(transcodeProgress.percent)}%</span>
          </div>
          <div className="w-full h-1.5 bg-[#2A2E37] rounded-full overflow-hidden">
            <div
              className="h-full bg-[#2563EB] transition-all duration-150"
              style={{ width: `${Math.max(5, Math.min(100, transcodeProgress.percent))}%` }}
            />
          </div>
        </div>
      )}

      {/* Bar 2: 34px Single Contextual Workflow Ribbon */}
      <Toolbar
        tracks={tracks}
        activeTrackId={activeTrackId}
        onSelectTrack={setActiveTrackId}
        onOpenTrackManager={() => setIsTrackManagerOpen(true)}
        onClearTrackPoints={handleClearTrackPoints}
        onUndoLastPoint={handleUndoLastPoint}
        onRedoLastPoint={handleRedoLastPoint}
        canUndo={canUndo}
        canRedo={canRedo}
        undoCount={undoStack.length}
        redoCount={redoStack.length}
        requireShiftToMark={requireShiftToMark}
        onToggleRequireShiftToMark={() => setRequireShiftToMark((prev) => !prev)}
        calibration={calibration}
        onToggleCalibration={() => handleUpdateCalibration({ visible: !calibration.visible })}
        onOpenCalibrationModal={() => setIsCalModalOpen(true)}
        axes={axes}
        onToggleAxes={() => handleUpdateAxes({ visible: !axes.visible })}
        onAxesAngleChange={(angle) => handleUpdateAxes({ angle })}
        onToggleGrid={() => handleUpdateAxes({ gridVisible: !axes.gridVisible })}
        showTrails={showTrails}
        onToggleTrails={() => setShowTrails(!showTrails)}
        showVectors={showVectors}
        onToggleVectors={() => setShowVectors(!showVectors)}
        showLoupe={showLoupe}
        onToggleLoupe={() => setShowLoupe(!showLoupe)}
        autoAdvance={autoAdvance}
        onToggleAutoAdvance={() => setAutoAdvance(!autoAdvance)}
        layout={layout}
        onLayoutChange={handleLayoutChange}
        onOpenClipSettings={() => setIsClipModalOpen(true)}
        analysisMode={analysisMode}
        onChangeAnalysisMode={handleChangeAnalysisMode}
        onOpenTriangulationModal={() => setIsTriModalOpen(true)}
        onOpenMonocular6DoFModal={() => setIsMonocular6DoFOpen(true)}
        triangulationCalibrated={triangulation.calibrated}
        onOpenShortcuts={() => setIsShortcutsModalOpen(true)}
        graphConfig={graphConfig}
        onUpdateGraphConfig={handleUpdateGraphConfig}
        onOpenMetrologyAudit={() => {
          setMetrologyAuditPanel('panel1');
          setIsMetrologyAuditOpen(true);
        }}
        onOpenAutoTracker={() => setIsAutoTrackerOpen(true)}
      />

      {/* ======================== INTERACTIVE DRAGGABLE SPLIT-PANE WORKSPACE STAGE ======================== */}
      <main
        id="tracker-main-stage"
        ref={mainStageRef}
        className={`flex-1 flex min-h-0 overflow-hidden bg-[#F1F3F5] ${
          isPanesSwapped ? 'flex-row-reverse' : 'flex-row'
        }`}
      >
        {maximizedPanel !== 'none' ? (
          /* ======================== MAXIMIZED SINGLE PANEL VIEW ======================== */
          <div className="w-full h-full flex flex-col min-w-0 min-h-0">
            {maximizedPanel === 'video' && (
              <>
                {renderPanelHeader(
                  'video',
                  'Video Tracking Feed (Maximized)',
                  `${currentExp.title} • Frame #${currentFrame}`,
                  <Video className="w-3.5 h-3.5" />
                )}
                <div className="flex-1 min-h-0">{renderVideoFeedContent()}</div>
              </>
            )}
            {maximizedPanel === '3d' && (
              <>
                {renderPanelHeader(
                  '3d',
                  '3D Spatial Viewport (Maximized)',
                  `${activeTrackObj?.name || 'Track'} • Frame #${currentFrame}`,
                  <Compass className="w-3.5 h-3.5" />
                )}
                <div className="flex-1 min-h-0">
                  <PanelErrorBoundary panelName="3D Spatial Viewport" onEmergencyExportTrk={handleExportJSON}>
                  <ThreeDTrajectoryView
                    tracks={tracks}
                    activeTrackId={activeTrackId}
                    currentFrame={currentFrame}
                    onSelectFrame={setCurrentFrame}
                    showVectors={showVectors}
                    showTrails={showTrails}
                    onSnapToReport={handleSnapToReport}
                    onRegister3DSnapshotGetter={(getter) => {
                      spatial3DSnapshotGetterRef.current = getter;
                    }}
                  />
                  </PanelErrorBoundary>
                </div>
              </>
            )}
            {maximizedPanel === 'graph' && (
              <>
                {renderPanelHeader(
                  'graph',
                  'Graph & Telemetry Inspector (Maximized)',
                  analysisMode === '6DOF'
                    ? `${graphConfig.referenceFrameMode || 'M_wrt_L'} • ${
                        graphConfig.coordConvention || 'NED_Z_DOWN'
                      }`
                    : `${analysisMode === '3D' ? '3D Stereo' : '2D Planar'} • ${
                        graphConfig.coordConvention || 'NED_Z_DOWN'
                      }`,
                  <Activity className="w-3.5 h-3.5" />
                )}
                <div className="flex-1 min-h-0">
                  <PanelErrorBoundary panelName="Telemetry Plots" onEmergencyExportTrk={handleExportJSON}>
                  <PlotView
                    tracks={tracks}
                    activeTrackId={activeTrackId}
                    currentFrame={currentFrame}
                    onSelectFrame={setCurrentFrame}
                    onSelectEventTime={
                      analysisMode === '3D' ? handleSeekStereoEventTime : undefined
                    }
                    graphConfig={graphConfig}
                    onUpdateGraphConfig={handleUpdateGraphConfig}
                    analysisMode={normMetrologyMode}
                    fps={clip.fps}
                    calibration={calibration}
                    triangulation={triangulation}
                    metrologyProfile={metrologyProfile}
                    traceability={traceability}
                    ambientEnvironment={ambientEnvironment}
                    provenanceHashes={provenanceHashes}
                    auditTrail={auditTrail}
                    telemetrySnapshot={activeTelemetrySnapshot}
                    referenceSensor={referenceSensorCsv}
                    onChangeReferenceSensor={setReferenceSensorCsv}
                    onOpenMetrologyAudit={(panel) => {
                      setMetrologyAuditPanel(panel);
                      setIsMetrologyAuditOpen(true);
                    }}
                    onSnapToReport={handleSnapToReport}
                    onRegisterGraphSnapshotGetter={(getter) => {
                      graphSnapshotGetterRef.current = getter;
                    }}
                  />
                  </PanelErrorBoundary>
                </div>
              </>
            )}
            {maximizedPanel === 'table' && (
              <>
                {renderPanelHeader(
                  'table',
                  'Data Table & Metrology Telemetry (Maximized)',
                  `${activeTrackObj?.steps.length || 0} rows`,
                  <TableIcon className="w-3.5 h-3.5" />
                )}
                <div className="flex-1 min-h-0">
                  <PanelErrorBoundary panelName="Data Table" onEmergencyExportTrk={handleExportJSON}>
                  <TableView
                    tracks={tracks}
                    activeTrackId={activeTrackId}
                    currentFrame={currentFrame}
                    isPlaying={isVideoPlaying}
                    clip={clip}
                    analysisMode={analysisMode}
                    graphConfig={graphConfig}
                    onUpdateGraphConfig={handleUpdateGraphConfig}
                    triangulation={triangulation}
                    calibration={calibration}
                    irigOriginIso={
                      triangulation.syncConfig?.irigOriginIso ||
                      aviLoader?.metadata?.irigTiming?.triggerTimecode
                    }
                    metrologyProfile={metrologyProfile}
                    traceability={traceability}
                    ambientEnvironment={ambientEnvironment}
                    provenanceHashes={provenanceHashes}
                    auditTrail={auditTrail}
                    telemetrySnapshot={activeTelemetrySnapshot}
                    referenceSensor={referenceSensorCsv}
                    onExportCsvComplete={({ csvSha256, fileName }) => {
                      setProvenanceHashes((prev) => ({
                        ...prev,
                        lastExportCsvSha256: csvSha256,
                      }));
                      appendAuditEntry('EXPORT', `Exported telemetry CSV (${fileName})`, {
                        fileName,
                        csvSha256,
                      });
                    }}
                    onSelectFrame={setCurrentFrame}
                    onSelectEventTime={
                      analysisMode === '3D' ? handleSeekStereoEventTime : undefined
                    }
                    onDeletePoint={handleDeletePoint}
                  />
                  </PanelErrorBoundary>
                </div>
              </>
            )}
          </div>
        ) : (
          /* ======================== INTERACTIVE MULTI-PANE DOCKING STAGE ======================== */
          <>
            {/* Collapsed Left Pane Vertical Tab */}
            {isLeftPaneCollapsed && (
              <div className="w-7 h-full bg-[#E2E8F0] border-r border-[#CBD5E1] flex flex-col items-center py-2 justify-between shrink-0">
                <button
                  type="button"
                  onClick={() => setIsLeftPaneCollapsed(false)}
                  className="p-1 bg-[#2563EB] text-white rounded-[2px] hover:bg-[#1D4ED8] cursor-pointer"
                  title="Expand Left Visual Pane"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
                <span className="font-bold text-[10px] text-[#334155] [writing-mode:vertical-rl] rotate-180 tracking-wider uppercase">
                  Video / 3D Visual Pane
                </span>
                <div />
              </div>
            )}

            {/* LEFT VISUAL PANE (Video Tracking Canvas & Optional Quad 3D Spatial Viewport) */}
            {!isLeftPaneCollapsed && (
              <div
                id="workspace-left-visual-pane"
                ref={leftPaneRef}
                style={{ width: `${effectiveLeftWidthPct}%` }}
                className="h-full flex flex-col min-w-0 min-h-0 overflow-hidden"
              >
                {layout === 'trajectory-3d' ? (
                  /* 3D Spatial Orbit Primary on Left */
                  <div className="flex-1 flex flex-col min-h-0">
                    {renderPanelHeader(
                      '3d',
                      '3D Spatial Viewport',
                      `${activeTrackObj?.name || 'Track'} • Orbit View`,
                      <Compass className="w-3.5 h-3.5" />,
                      () => setIsLeftPaneCollapsed(true)
                    )}
                    <div className="flex-1 min-h-0">
                      <PanelErrorBoundary panelName="3D Spatial Viewport" onEmergencyExportTrk={handleExportJSON}>
                      <ThreeDTrajectoryView
                        tracks={tracks}
                        activeTrackId={activeTrackId}
                        currentFrame={currentFrame}
                        onSelectFrame={setCurrentFrame}
                        showVectors={showVectors}
                        showTrails={showTrails}
                        onSnapToReport={handleSnapToReport}
                        onRegister3DSnapshotGetter={(getter) => {
                          spatial3DSnapshotGetterRef.current = getter;
                        }}
                      />
                      </PanelErrorBoundary>
                    </div>
                  </div>
                ) : layout === 'split-3d' ? (
                  /* QUAD TELEMETRY GRID LEFT SIDE: Top Video Feed + Draggable Horizontal Divider + Bottom 3D Spatial Viewport */
                  <>
                    <div
                      style={{ height: `calc(${leftTopHeightPct}% - 3px)` }}
                      className="flex flex-col min-h-[120px] overflow-hidden"
                    >
                      {renderPanelHeader(
                        'video',
                        analysisMode === '3D' ? 'Stereo Video Feed' : 'Video Tracking Feed',
                        `${effectiveLeftWidthPct.toFixed(0)}% W • F#${currentFrame}`,
                        <Video className="w-3.5 h-3.5" />,
                        () => setIsLeftPaneCollapsed(true)
                      )}
                      <div className="flex-1 min-h-0">{renderVideoFeedContent()}</div>
                    </div>

                    {/* Horizontal Splitter between Top-Left Video and Bottom-Left 3D Viewport */}
                    <div
                      id="quad-left-horizontal-splitter"
                      onMouseDown={handleStartLeftHorizontalDrag}
                      onDoubleClick={() => updateLeftTopHeight(50)}
                      className="h-1.5 cursor-row-resize bg-[#CBD5E1] hover:bg-[#2563EB] transition-colors flex items-center justify-center shrink-0 group border-y border-[#94A3B8]"
                      title="Drag to resize Video Feed vs 3D Spatial Viewport height (Double-click to reset to 50% / 50%)"
                    >
                      <GripHorizontal className="w-4 h-3 text-[#475569] group-hover:text-white" />
                    </div>

                    <div
                      style={{ height: `calc(${100 - leftTopHeightPct}% - 3px)` }}
                      className="flex flex-col min-h-[120px] overflow-hidden"
                    >
                      {renderPanelHeader(
                        '3d',
                        '3D Spatial Viewport',
                        `${activeTrackObj?.name || 'Track'}`,
                        <Compass className="w-3.5 h-3.5" />
                      )}
                      <div className="flex-1 min-h-0">
                        <PanelErrorBoundary panelName="3D Spatial Viewport" onEmergencyExportTrk={handleExportJSON}>
                        <ThreeDTrajectoryView
                          tracks={tracks}
                          activeTrackId={activeTrackId}
                          currentFrame={currentFrame}
                          onSelectFrame={setCurrentFrame}
                          showVectors={showVectors}
                          showTrails={showTrails}
                          onSnapToReport={handleSnapToReport}
                          onRegister3DSnapshotGetter={(getter) => {
                            spatial3DSnapshotGetterRef.current = getter;
                          }}
                        />
                        </PanelErrorBoundary>
                      </div>
                    </div>
                  </>
                ) : (
                  /* Standard Full-Height Video Tracking Feed on Left */
                  <div className="flex-1 flex flex-col min-h-0">
                    {renderPanelHeader(
                      'video',
                      analysisMode === '3D' ? 'Stereo Video Feed' : 'Video Tracking Feed',
                      layout === 'video-plot'
                        ? `Live Ref Monitor (${effectiveLeftWidthPct.toFixed(0)}% W)`
                        : `${effectiveLeftWidthPct.toFixed(0)}% W • Frame #${currentFrame}`,
                      <Video className="w-3.5 h-3.5" />,
                      showRightTelemetryPane ? () => setIsLeftPaneCollapsed(true) : undefined
                    )}
                    <div className="flex-1 min-h-0">{renderVideoFeedContent()}</div>
                  </div>
                )}
              </div>
            )}

            {/* INTERACTIVE VERTICAL SPLITTER HANDLE (18% Left / 82% Right to 85% Left / 15% Right) */}
            {showRightTelemetryPane && !isLeftPaneCollapsed && (
              <div
                id="workspace-vertical-splitter"
                onMouseDown={handleStartVerticalSplitDrag}
                onDoubleClick={() => updateLeftPaneWidth(50)}
                className="w-2 h-full cursor-col-resize bg-[#CBD5E1] hover:bg-[#2563EB] active:bg-[#1D4ED8] transition-colors flex flex-col items-center justify-center shrink-0 group border-x border-[#94A3B8] select-none z-20"
                title={`Drag to resize Left Visual (${leftPaneWidthPct.toFixed(
                  0
                )}%) vs Right Telemetry (${(100 - leftPaneWidthPct).toFixed(
                  0
                )}%) — Double-click to reset 50% / 50%`}
              >
                <GripVertical className="w-3.5 h-5 text-[#475569] group-hover:text-white" />
              </div>
            )}

            {/* RIGHT TELEMETRY PANE (Graph Inspector & Data Table) */}
            {showRightTelemetryPane && (
              <div
                id="workspace-right-telemetry-pane"
                ref={rightPaneRef}
                style={{ width: `${100 - effectiveLeftWidthPct}%` }}
                className="h-full flex flex-col min-w-0 min-h-0 overflow-hidden"
              >
                {layout === 'video-table' ? (
                  /* Full-Height Data Table */
                  <div className="flex-1 flex flex-col min-h-0">
                    {renderPanelHeader(
                      'table',
                      'Data Table & Range-Safety Telemetry',
                      `${activeTrackObj?.steps.length || 0} rows`,
                      <TableIcon className="w-3.5 h-3.5" />,
                      () => setIsRightPaneCollapsed(true)
                    )}
                    <div className="flex-1 min-h-0">
                      <PanelErrorBoundary panelName="Data Table" onEmergencyExportTrk={handleExportJSON}>
                      <TableView
                        tracks={tracks}
                        activeTrackId={activeTrackId}
                        currentFrame={currentFrame}
                        isPlaying={isVideoPlaying}
                        clip={clip}
                        analysisMode={analysisMode}
                        graphConfig={graphConfig}
                        onUpdateGraphConfig={handleUpdateGraphConfig}
                        triangulation={triangulation}
                        calibration={calibration}
                        irigOriginIso={
                          triangulation.syncConfig?.irigOriginIso ||
                          aviLoader?.metadata?.irigTiming?.triggerTimecode
                        }
                        metrologyProfile={metrologyProfile}
                        traceability={traceability}
                        ambientEnvironment={ambientEnvironment}
                        provenanceHashes={provenanceHashes}
                        auditTrail={auditTrail}
                        telemetrySnapshot={activeTelemetrySnapshot}
                        referenceSensor={referenceSensorCsv}
                        onExportCsvComplete={({ csvSha256, fileName }) => {
                          setProvenanceHashes((prev) => ({
                            ...prev,
                            lastExportCsvSha256: csvSha256,
                          }));
                          appendAuditEntry('EXPORT', `Exported telemetry CSV (${fileName})`, {
                            fileName,
                            csvSha256,
                          });
                        }}
                        onSelectFrame={setCurrentFrame}
                        onSelectEventTime={
                          analysisMode === '3D' ? handleSeekStereoEventTime : undefined
                        }
                        onDeletePoint={handleDeletePoint}
                      />
                      </PanelErrorBoundary>
                    </div>
                  </div>
                ) : (
                  /* Graph Inspector on Top + Collapsible / Resizable Data Table on Bottom */
                  <>
                    <div
                      style={{
                        height: isTableCollapsed
                          ? 'calc(100% - 26px)'
                          : `calc(${topRightHeightPct}% - 3px)`,
                      }}
                      className="flex flex-col min-h-[140px] overflow-hidden"
                    >
                      {renderPanelHeader(
                        'graph',
                        'Graph & Telemetry Inspector',
                        `${(100 - effectiveLeftWidthPct).toFixed(0)}% W • ${
                          analysisMode === '6DOF'
                            ? graphConfig.referenceFrameMode || 'M_wrt_L'
                            : analysisMode === '3D'
                            ? '3D Stereo'
                            : '2D Planar'
                        } (${graphConfig.coordConvention || 'NED_Z_DOWN'})`,
                        <Activity className="w-3.5 h-3.5" />,
                        () => setIsRightPaneCollapsed(true)
                      )}
                      <div className="flex-1 min-h-0">
                        <PanelErrorBoundary panelName="Telemetry Plots" onEmergencyExportTrk={handleExportJSON}>
                        <PlotView
                          tracks={tracks}
                          activeTrackId={activeTrackId}
                          currentFrame={currentFrame}
                          onSelectFrame={setCurrentFrame}
                          onSelectEventTime={
                            analysisMode === '3D' ? handleSeekStereoEventTime : undefined
                          }
                          graphConfig={graphConfig}
                          onUpdateGraphConfig={handleUpdateGraphConfig}
                          analysisMode={normMetrologyMode}
                          fps={clip.fps}
                          calibration={calibration}
                          triangulation={triangulation}
                          metrologyProfile={metrologyProfile}
                          traceability={traceability}
                          ambientEnvironment={ambientEnvironment}
                          provenanceHashes={provenanceHashes}
                          auditTrail={auditTrail}
                          telemetrySnapshot={activeTelemetrySnapshot}
                          referenceSensor={referenceSensorCsv}
                          onChangeReferenceSensor={setReferenceSensorCsv}
                          onOpenMetrologyAudit={(panel) => {
                            setMetrologyAuditPanel(panel);
                            setIsMetrologyAuditOpen(true);
                          }}
                          onSnapToReport={handleSnapToReport}
                          onRegisterGraphSnapshotGetter={(getter) => {
                            graphSnapshotGetterRef.current = getter;
                          }}
                        />
                        </PanelErrorBoundary>
                      </div>
                    </div>

                    {!isTableCollapsed ? (
                      <>
                        {/* Interactive Horizontal Resizer Handle between Graph Plotter and Data Table */}
                        <div
                          id="workspace-right-horizontal-splitter"
                          onMouseDown={handleStartRightHorizontalDrag}
                          onDoubleClick={() => updateTopRightHeight(50)}
                          className="h-1.5 cursor-row-resize bg-[#CBD5E1] hover:bg-[#2563EB] active:bg-[#1D4ED8] transition-colors flex items-center justify-center shrink-0 group border-y border-[#94A3B8] select-none z-20"
                          title="Drag to resize Graph Inspector vs Data Table height (Double-click to reset to 50% / 50%)"
                        >
                          <GripHorizontal className="w-4 h-3 text-[#475569] group-hover:text-white" />
                        </div>

                        <div
                          style={{ height: `calc(${100 - topRightHeightPct}% - 3px)` }}
                          className="flex flex-col min-h-[100px] overflow-hidden"
                        >
                          {renderPanelHeader(
                            'table',
                            'Data Table & Telemetry Readout',
                            `${activeTrackObj?.steps.length || 0} rows`,
                            <TableIcon className="w-3.5 h-3.5" />,
                            () => setIsTableCollapsed(true)
                          )}
                          <div className="flex-1 min-h-0">
                            <PanelErrorBoundary panelName="Data Table" onEmergencyExportTrk={handleExportJSON}>
                            <TableView
                              tracks={tracks}
                              activeTrackId={activeTrackId}
                              currentFrame={currentFrame}
                              isPlaying={isVideoPlaying}
                              clip={clip}
                              analysisMode={analysisMode}
                              graphConfig={graphConfig}
                              onUpdateGraphConfig={handleUpdateGraphConfig}
                              triangulation={triangulation}
                              calibration={calibration}
                              irigOriginIso={
                                triangulation.syncConfig?.irigOriginIso ||
                                aviLoader?.metadata?.irigTiming?.triggerTimecode
                              }
                              metrologyProfile={metrologyProfile}
                              traceability={traceability}
                              ambientEnvironment={ambientEnvironment}
                              provenanceHashes={provenanceHashes}
                              auditTrail={auditTrail}
                              telemetrySnapshot={activeTelemetrySnapshot}
                              referenceSensor={referenceSensorCsv}
                              onExportCsvComplete={({ csvSha256, fileName }) => {
                                setProvenanceHashes((prev) => ({
                                  ...prev,
                                  lastExportCsvSha256: csvSha256,
                                }));
                                appendAuditEntry('EXPORT', `Exported telemetry CSV (${fileName})`, {
                                  fileName,
                                  csvSha256,
                                });
                              }}
                              onSelectFrame={setCurrentFrame}
                              onSelectEventTime={
                                analysisMode === '3D' ? handleSeekStereoEventTime : undefined
                              }
                              onDeletePoint={handleDeletePoint}
                            />
                            </PanelErrorBoundary>
                          </div>
                        </div>
                      </>
                    ) : (
                      /* Slim 26px Collapsed Data Table Status Bar (Default in Graph & Telemetry Focus) */
                      <div
                        id="collapsed-table-status-bar"
                        onClick={() => setIsTableCollapsed(false)}
                        className="h-[26px] bg-[#E2E8F0] hover:bg-[#CBD5E1] border-t border-[#CBD5E1] px-3 flex items-center justify-between text-[11px] cursor-pointer shrink-0 select-none"
                        title="Click to expand Data Table pane"
                      >
                        <div className="flex items-center gap-2 font-mono text-[#1E293B] truncate">
                          <TableIcon className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />
                          <span className="font-bold text-[#1E293B] font-sans">Data Table:</span>
                          <span>
                            {activeTrackObj?.name} ({activeTrackObj?.steps.length || 0} rows)
                          </span>
                          {currentStepObj && (
                            <span className="text-[#475569]">
                              • Cur F#{currentFrame}: X={currentStepObj.x.toFixed(3)}m, Y=
                              {currentStepObj.y.toFixed(3)}m
                              {currentStepObj.z !== undefined
                                ? `, Z=${currentStepObj.z.toFixed(3)}m`
                                : ''}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setIsTableCollapsed(false);
                          }}
                          className="px-2 py-0.5 bg-[#2563EB] text-white rounded-[2px] text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <ChevronUp className="w-3 h-3" />
                          <span>Expand Table</span>
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Collapsed Right Telemetry Pane Vertical Tab (or Mini Telemetry Toggle in Video Focus) */}
            {(isRightPaneCollapsed || layout === 'video-only') && (
              <div className="w-7 h-full bg-[#E2E8F0] border-l border-[#CBD5E1] flex flex-col items-center py-2 justify-between shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setIsRightPaneCollapsed(false);
                    if (layout === 'video-only') {
                      setLayout('split');
                      updateLeftPaneWidth(85);
                    }
                  }}
                  className="p-1 bg-[#2563EB] text-white rounded-[2px] hover:bg-[#1D4ED8] cursor-pointer"
                  title="Expand Telemetry & Graph Inspector (85% Video / 15% Telemetry)"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="font-bold text-[10px] text-[#334155] [writing-mode:vertical-rl] rotate-180 tracking-wider uppercase">
                  Graph &amp; Telemetry Inspector
                </span>
                <div />
              </div>
            )}
          </>
        )}
      </main>

      {/* Modals (Isolated inside PanelErrorBoundary so a modal error never crashes the workspace) */}
      <PanelErrorBoundary
        panelName="Workstation Modals"
        onEmergencyExportTrk={handleExportJSON}
        onErrorCaught={(err, _stack, panel) => {
          getElectronProjectBridge()?.writeCrashLog?.({
            category: 'MODAL_ERROR',
            detail: { panel, message: err.message },
          });
        }}
      >
      <CalibrationModal
        isOpen={isCalModalOpen}
        onClose={() => setIsCalModalOpen(false)}
        calibration={calibration}
        onSave={handleUpdateCalibration}
        metrologyProfile={metrologyProfile}
        traceability={traceability}
        onTraceabilityChange={handleUpdateTraceability}
        ambientEnvironment={ambientEnvironment}
        onAmbientEnvironmentChange={handleUpdateAmbientEnvironment}
      />

      <ClipSettingsModal
        isOpen={isClipModalOpen}
        onClose={() => setIsClipModalOpen(false)}
        clip={clip}
        onSave={handleSaveClipAndSyncSettings}
        is3D={analysisMode === '3D'}
        triangulation={triangulation}
        irigCam1={aviLoader?.metadata?.irigTiming}
        irigCam2={aviLoaderCam2?.metadata?.irigTiming}
      />

      <TrackManagerModal
        isOpen={isTrackManagerOpen}
        onClose={() => setIsTrackManagerOpen(false)}
        tracks={tracks}
        activeTrackId={activeTrackId}
        onAddTrack={handleAddTrack}
        onUpdateTrack={handleUpdateTrack}
        onDeleteTrack={handleDeleteTrack}
        onSelectTrack={setActiveTrackId}
      />

      <TriangulationModal
        isOpen={isTriModalOpen}
        onClose={() => setIsTriModalOpen(false)}
        triangulation={triangulation}
        onSave={handleSaveTriangulation}
        defaultFpsCam1={clip.fps}
      />

      <HelpModal
        isOpen={isHelpOpen}
        onClose={() => setIsHelpOpen(false)}
        onOpenFormatsModal={handleOpenFormatsModal}
        onOpenShortcuts={() => setIsShortcutsModalOpen(true)}
      />

      <SupportedFormatsModal
        isOpen={isFormatsModalOpen}
        onClose={() => setIsFormatsModalOpen(false)}
        onSelectVideoFile={handleUploadVideo}
        initialTab={formatsModalInitialTab}
      />

      <DownloadExeModal
        isOpen={isDownloadExeOpen}
        onClose={() => setIsDownloadExeOpen(false)}
      />

      <KeyboardShortcutsModal
        isOpen={isShortcutsModalOpen}
        onClose={() => setIsShortcutsModalOpen(false)}
      />

      <DefenseReportBuilderModal
        isOpen={isReportModalOpen}
        onClose={() => setIsReportModalOpen(false)}
        experimentTitle={currentExp.title}
        tracks={tracks}
        activeTrackId={activeTrackId}
        clip={clip}
        calibration={calibration}
        axes={axes}
        analysisMode={analysisMode}
        triangulation={triangulation}
        graphConfig={graphConfig}
        onUpdateGraphConfig={(patch) => setGraphConfig((prev) => ({ ...prev, ...patch }))}
        telemetrySnapshot={activeTelemetrySnapshot}
        referenceSensor={referenceSensorCsv}
        media={
          {
            fileNameCam1: currentExp.title,
            fileNameCam2: aviLoaderCam2?.metadata?.fileName,
            containerCam1: aviLoader?.metadata?.sourceKind,
            containerCam2: aviLoaderCam2?.metadata?.sourceKind,
            widthCam1: aviLoader?.metadata?.width,
            heightCam1: aviLoader?.metadata?.height,
            widthCam2: aviLoaderCam2?.metadata?.width,
            heightCam2: aviLoaderCam2?.metadata?.height,
            bitDepthCam1: aviLoader?.metadata?.bitDepth,
            bitDepthCam2: aviLoaderCam2?.metadata?.bitDepth,
            irigOriginIso:
              triangulation.syncConfig?.irigOriginIso ||
              aviLoader?.metadata?.irigTiming?.triggerTimecode,
            irigResidualSec: triangulation.syncConfig?.subFrameResidualSec,
          } as ReportMediaSummary
        }
        frameMetaCam1={aviLoader?.metadata ?? null}
        frameMetaCam2={aviLoaderCam2?.metadata ?? null}
        snapshots={reportSnapshots}
        onAddSnapshots={handleAddReportSnapshots}
        onUpdateSnapshot={handleUpdateReportSnapshot}
        onRemoveSnapshot={handleRemoveReportSnapshot}
        onReorderSnapshot={handleReorderReportSnapshot}
        onClearSnapshots={handleClearReportSnapshots}
        onApplyLayoutToAllSnapshots={handleApplyLayoutToAllSnapshots}
        onCaptureCurrentVideo={handleCaptureCurrentVideoSnapshotItem}
        onExtractFrameAt={(frameIdx) =>
          batchFrameExtractorRef.current
            ? batchFrameExtractorRef.current(frameIdx)
            : Promise.resolve(videoSnapshotUrl)
        }
        onCaptureCurrentGraphs={() =>
          graphSnapshotGetterRef.current
            ? graphSnapshotGetterRef.current()
            : Promise.resolve([])
        }
        onCapture3DPlot={() =>
          spatial3DSnapshotGetterRef.current
            ? spatial3DSnapshotGetterRef.current()
            : Promise.resolve(null)
        }
        metrologyProfile={metrologyProfile}
        onProfileChange={handleUpdateMetrologyProfile}
        traceability={traceability}
        onTraceabilityChange={handleUpdateTraceability}
        ambientEnvironment={ambientEnvironment}
        onAmbientEnvironmentChange={handleUpdateAmbientEnvironment}
        provenanceHashes={provenanceHashes}
        hashProgress={hashProgress}
        auditTrail={auditTrail}
        onExportComplete={({ pageCount, rowCount, snapCount, pdfSha256 }) => {
          if (pdfSha256) {
            setProvenanceHashes((prev) => ({
              ...prev,
              lastExportPdfSha256: pdfSha256,
            }));
          }
          appendAuditEntry(
            'EXPORT',
            `Exported ${pageCount}-page official technical PDF (${rowCount} rows, ${snapCount} figures)`,
            { pageCount, rowCount, snapCount, pdfSha256 }
          );
          showToast(
            `Official Technical PDF Exported (${pageCount} pages)`,
            `${rowCount} telemetry rows · ${snapCount} visual figures included.`
          );
        }}
      />

      <Monocular6DoFModal
        isOpen={isMonocular6DoFOpen}
        onClose={() => setIsMonocular6DoFOpen(false)}
        tracks={tracks}
        fps={clip.fps}
        savedSixDofState={sixDofState}
        hydrationRevision={sixDofHydrationRevision}
        onSixDofStateChange={(updates) =>
          setSixDofState((prev) => ({ ...(prev || {}), ...updates }))
        }
        onApplySolvedTracks={(solvedTracks, newActiveId, graphConfigUpdates) => {
          pushHistorySnapshot('Solve Monocular 6-DOF Store Separation');
          setTracks(solvedTracks);
          setActiveTrackId(newActiveId);
          setAnalysisMode('6DOF');
          // Default graph config to NED +Z Down and M_wrt_L for immediate store separation inspection
          handleUpdateGraphConfig({
            varY: 'z',
            coordConvention: 'NED_Z_DOWN',
            referenceFrameMode: 'M_wrt_L',
            viewMode: 'dual-sync',
            ...graphConfigUpdates,
          });
          appendAuditEntry(
            'SOLVER_RUN',
            `Monocular 6-DOF solver applied (${solvedTracks.length} track(s), active=${newActiveId})`,
            { trackCount: solvedTracks.length, activeTrackId: newActiveId }
          );
          showToast(
            'Monocular 6-DOF Store Separation Solved',
            'Telemetry loaded into tracks (M wrt L, M wrt A, L wrt A) with Aerospace NED convention'
          );
        }}
      />

      <AutoTrackerModal
        isOpen={isAutoTrackerOpen}
        onClose={() => setIsAutoTrackerOpen(false)}
        analysisMode={analysisMode}
        tracks={tracks}
        activeTrackId={activeTrackId}
        currentFrame={currentFrame}
        currentFrameCam2={currentFrameCam2}
        clipCam1={clip}
        clipCam2={resolveEffectiveClipCam2(triangulation, clip)}
        frameSourceCam1={aviLoader}
        frameSourceCam2={aviLoaderCam2}
        videoUrlCam1={videoUrl}
        videoUrlCam2={videoUrlCam2}
        isSynthetic={isSynthetic}
        onCommitTrackedPoints={handleCommitAutoTrackedPoints}
        onUpdateClip={(camera, updates) => {
          if (camera === 'cam1') {
            handleSaveClipAndSyncSettings(updates);
          } else {
            const baseCam2 = resolveEffectiveClipCam2(triangulation, clip);
            handleSaveClipAndSyncSettings({}, { clipCam2: { ...baseCam2, ...updates } });
          }
        }}
      />

      <MetrologyAuditModal
        isOpen={isMetrologyAuditOpen}
        onClose={() => setIsMetrologyAuditOpen(false)}
        panel1Report={activeAuditReports.panel1ErrorReport}
        panel2Report={activeAuditReports.panel2ErrorReport}
        initialPanel={metrologyAuditPanel}
        onSelectFrame={setCurrentFrame}
        trackName={activeTrackObj?.name}
        fps={clip.fps}
        metrologyProfile={metrologyProfile}
        traceability={traceability}
        ambientEnvironment={ambientEnvironment}
        provenanceHashes={provenanceHashes}
        auditTrail={auditTrail}
      />

      <BistVerificationModal
        isOpen={isBistModalOpen}
        onClose={() => setIsBistModalOpen(false)}
        metrologyProfile={metrologyProfile}
        onBistExecuted={handleBistExecuted}
        onBistExported={handleBistExported}
      />
      </PanelErrorBoundary>

      {/* Client-side Video Format Warning Toast */}
      <FormatWarningToast
        probeResult={formatWarningProbe}
        onDismiss={() => setFormatWarningProbe(null)}
        onOpenPrepTips={() => {
          handleOpenFormatsModal('video-prep');
          setFormatWarningProbe(null);
        }}
      />

      {/* Hidden Project File Input for Browser Ctrl+O / Open Project Dialog */}
      <input
        ref={hiddenOpenProjectInputRef}
        type="file"
        accept=".trk,.json,.xml,.zip,.trz,application/json,application/xml,text/xml,application/zip"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) {
            void handleOpenProjectFile(file);
            e.target.value = '';
          }
        }}
      />

      {/* Actionable Project Save / Load & Checksum Mismatch Error Modal */}
      <ProjectFileErrorModal
        errorState={projectFileError}
        onClose={() => setProjectFileError(null)}
        onForceRecover={(data, fileName) => {
          void applyRestoredProjectData(data, undefined, undefined, fileName || 'Recovered Project');
        }}
      />
    </div>
  );
};

export default App;
