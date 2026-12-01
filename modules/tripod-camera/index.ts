import type { ComponentType } from 'react';
import type { ViewProps } from 'react-native';
import { type EventSubscription, NativeModule, requireNativeView, requireOptionalNativeModule } from 'expo';

export type CameraPermissionStatus = 'granted' | 'denied' | 'undetermined';

export type CameraState = 'starting' | 'running' | 'interrupted' | 'error';

/** What the camera is actually doing (read back from the device, not what was requested). */
export type CaptureSettings = {
  /** Camera format size, sensor orientation (e.g. 1920×1080; recordings are rotated to portrait). */
  width: number;
  height: number;
  /** Frame rate currently locked on the device. */
  fps: number;
  /** Frame rate chosen at setup; `fps` is lower while the phone is too hot. */
  targetFps: number;
  /** Recording codec: 'hevc', 'h264', or 'default' if neither could be selected. */
  codec: string;
  /** Explains any fallback (e.g. 60 fps unsupported) or thermal frame-rate reduction. */
  note?: string;
  /** The physical camera in use. */
  lens: CameraLens;
  /** Horizontal field of view of the active format, degrees. */
  fieldOfView: number;
  /** How the phone is held right now (from gravity; works with orientation lock on). */
  deviceOrientation: 'portrait' | 'portraitUpsideDown' | 'landscapeLeft' | 'landscapeRight';
  /**
   * Shape of a recording made now, or of the running one: "landscape" (16:9, phone sideways) or
   * "portrait" (9:16, phone upright).
   */
  videoShape: 'landscape' | 'portrait';
  /** A recording or buffer run is active, so its orientation is fixed until it stops. */
  orientationLocked: boolean;
};

/** Physical rear cameras: "ultraWide" is 0.5× (the ultra-wide lens itself, not zoom), "wide" is 1×. */
export type CameraLens = 'ultraWide' | 'wide';

export const LENS_LABELS: Record<CameraLens, string> = { ultraWide: '0.5×', wide: '1×' };

export type CameraLensInfo = {
  /** Lenses this iPhone has (0.5× is missing on models without an ultra-wide camera). */
  available: CameraLens[];
  /** In use right now; absent until the camera has started. */
  current?: CameraLens;
  /** Remembered choice, used when the camera starts. */
  preferred: CameraLens;
};

export type CameraStateChangeEvent = {
  state: CameraState;
  /** Human-readable reason, present for `interrupted` and `error`. */
  message?: string;
  /** Present once the camera has been configured. */
  settings?: CaptureSettings;
};

export type TripodCameraViewProps = ViewProps & {
  /** Runs the capture session while true (default). Unmounting the view also stops it. */
  active?: boolean;
  /**
   * Hardware capture buttons (iOS 17.2+, AVCaptureEventInteraction) trigger Save Replay while
   * true. While enabled the volume buttons don't change the volume. Default false.
   */
  hardwareReplayEnabled?: boolean;
  /** Replay length a hardware press saves (seconds). */
  hardwareReplaySeconds?: number;
  onCameraStateChange?: (event: { nativeEvent: CameraStateChangeEvent }) => void;
};

/** Why a recording ended: Stop Recording, the camera screen closed, or iOS ended it (interruption, low storage). */
export type RecordingEndedBy = 'user' | 'cameraClosed' | 'system';

export type RecordingStarted = {
  fileName: string;
  /** ISO 8601, when the file actually started being written. */
  startedAt: string;
};

export type RecordingInfo = {
  /** file:// URI in the app's Documents/Recordings folder. */
  uri: string;
  fileName: string;
  durationSeconds: number;
  /** As displayed (portrait), read from the saved file. */
  width: number;
  height: number;
  /** Average frame rate of the saved file. */
  frameRate: number;
  /** Codec read from the saved file: 'hevc', 'h264' or another FourCC. */
  codec: string;
  sizeBytes: number;
  startedAt: string;
  endedBy: RecordingEndedBy;
  /** Set when iOS ended the recording but the file is still complete (e.g. interruption). */
  note?: string;
};

export type RecordingFinishedEvent =
  | ({ ok: true } & RecordingInfo)
  | { ok: false; code: string; message: string; endedBy: RecordingEndedBy };

/**
 * idle: not running · starting · buffering: writing segments · paused: capture interrupted
 * (resumes by itself) · stopping: finishing the last segment · error: stopped itself (see message).
 */
export type BufferState = 'idle' | 'starting' | 'buffering' | 'paused' | 'stopping' | 'error';

/** One finished segment file in the rolling buffer. */
export type BufferSegment = {
  index: number;
  fileName: string;
  /** file:// URI in the app's tmp/rolling-buffer folder. */
  uri: string;
  /** Capture-clock timestamps (seconds) of the first frame and of the segment's end. */
  startTime: number;
  endTime: number;
  durationSeconds: number;
  /** ISO 8601 wall-clock times. */
  startedAt: string;
  endedAt: string;
  frameCount: number;
  /** frameCount / durationSeconds, from real timestamps. */
  fps: number;
  /** Frames missing inside this segment according to the timestamps. */
  missingFrames: number;
  /** Longest interval between two consecutive frames in this segment. */
  maxFrameIntervalMs: number;
  sizeBytes: number;
  /** Capture stopped before this segment (interruption or timestamp gap). */
  followsGap: boolean;
};

export type BufferStatus = {
  state: BufferState;
  message?: string;
  /** Finished segments currently kept. */
  segmentCount: number;
  /** Total duration of the kept segments. */
  bufferedSeconds: number;
  /** Disk space used by the kept segments. */
  storageBytes: number;
  /** Everything in the buffer folder, including files being written and protected expired segments. */
  diskBytes: number;
  fileCount: number;
  /** The app's physical memory footprint, sampled with each segment. */
  memoryBytes: number;
  segmentSeconds: number;
  retentionSeconds: number;
  safetyMarginSeconds: number;
  codec: string;
  /** As displayed (portrait). */
  width: number;
  height: number;
  /** Frame rate the camera is locked to. */
  fps: number;
  /** Frame rate measured from the newest segment's timestamps. */
  measuredFps: number;
  framesWritten: number;
  /** Frames the camera dropped (any reason). */
  captureDroppedFrames: number;
  /** ...of which: the pipeline was late. */
  droppedLateFrames: number;
  /** ...of which: the camera ran out of frame buffers. */
  droppedOutOfBuffersFrames: number;
  /** Frames dropped because the encoder was not ready. */
  writerDroppedFrames: number;
  /** Frames missing according to the timestamps (intervals longer than 1.5 frame durations). */
  missingFrames: number;
  /** Frames rejected because their timestamp went backwards. */
  outOfOrderFrames: number;
  /** Capture pauses (interruptions or timestamp jumps over 0.5 s). */
  gaps: number;
  /** Consecutive segments with time missing between them that no pause explains (should stay 0). */
  segmentGaps: number;
  /** Consecutive segments that overlap in time (should stay 0). */
  segmentOverlaps: number;
  /** Segment index order disagreeing with timestamp order (should stay 0). */
  orderingErrors: number;
  failedSegments: number;
  /** Segments deleted by retention since the buffer started. */
  expiredSegments: number;
  /** Unknown finalized files found in the buffer folder and deleted. */
  orphansRemoved: number;
  /** Segments currently protected from deletion. */
  protectedSegments: number;
  /** Expired segments kept only because they are protected. */
  retiredSegments: number;
  /** Newest kept segment. */
  lastSegment?: BufferSegment;
};

/** Replay lengths accepted by saveReplay(), seconds. */
export const REPLAY_DURATIONS = [10, 15, 20, 30, 60, 120] as const;
export type ReplayDuration = (typeof REPLAY_DURATIONS)[number];
export const DEFAULT_REPLAY_DURATION: ReplayDuration = 20;

export type ReplayInfo = {
  /** file:// URI in the app's Documents/Replays folder (Files app: On My iPhone → Tripod → Replays). */
  uri: string;
  fileName: string;
  /** Duration of the saved file. */
  durationSeconds: number;
  requestedSeconds: number;
  /** Footage selected from the buffer (shorter than requested if the buffer was younger). */
  plannedSeconds: number;
  sizeBytes: number;
  width: number;
  height: number;
  codec: string;
  /** ISO 8601: the press, and the wall-clock span the replay covers. */
  pressedAt: string;
  startedAt: string;
  endedAt: string;
  /** Buffer segments the replay was assembled from. */
  segmentCount: number;
  /** Average frame rate of the file. */
  frameRate: number;
  /** How long the export took. */
  exportSeconds: number;
  /** Less footage than requested, capture pauses inside the window, or skipped segments. */
  note?: string;
  /** Registered in My Replays. */
  inLibrary?: boolean;
} & PhotosSaveFields;

/** Outcome of adding a saved replay to the Photos library. The app always keeps its own copy. */
export type PhotosSaveFields = {
  /** True only after Photos confirmed the save (or it had already been added earlier). */
  savedToPhotos: boolean;
  /** It was already in Photos from an earlier save; nothing was added again. */
  alreadyInPhotos?: boolean;
  photosAssetId?: string;
  /** Set when savedToPhotos is false: ERR_PHOTOS_DENIED, ERR_PHOTOS_RESTRICTED, ERR_PHOTOS_SAVE_FAILED, ... */
  photosErrorCode?: string;
  photosErrorMessage?: string;
};

export type ReplayPhotosResult = PhotosSaveFields & { fileName: string; uri: string };

/**
 * A fixed Instant Replay snapshot: a temporary, app-private clip (tmp/instant-replay) that the
 * viewer plays. It never changes as recording continues. Not in Photos until saved.
 */
export type InstantReplayClip = Omit<ReplayInfo, keyof PhotosSaveFields>;

/** Result of saving the viewed clip: the permanent replay it became, plus the Photos outcome. */
export type InstantReplaySaveResult = ReplayPhotosResult & {
  /** The viewer clip that was saved. */
  sourceFileName: string;
  /** This clip had already been saved earlier; no second copy was made. */
  alreadySavedReplay: boolean;
};

/** Save Replay progress after the export: the verified file is being added to Photos. */
export type ReplayStage = 'savingToPhotos';

type ReplayProgressEvent = { requestId: string; stage: ReplayStage };

/** Photos read access for My Replays ("limited" is enough: Tripod's own replays stay visible). */
export type LibraryPermission = 'full' | 'limited' | 'denied' | 'restricted' | 'notDetermined';

/**
 * Where a library replay can be played from: Tripod's own copy (`local`, only while Photos doesn't
 * have it), Photos, Photos-but-no-read-access, or nowhere (deleted from Photos).
 */
export type ReplayAvailability = 'local' | 'photos' | 'needsPermission' | 'missing';

export type LibraryReplay = {
  /** Stable id (the replay's original file name). */
  id: string;
  displayName?: string;
  /** ISO 8601, when Save was pressed. */
  createdAt: string;
  durationSeconds: number;
  width: number;
  height: number;
  frameRate: number;
  inPhotos: boolean;
  hasLocalCopy: boolean;
  /** Present in listLibrary() results. */
  availability?: ReplayAvailability;
};

/** A playable file for the viewer or share sheet (release it with releaseLibraryReplay). */
export type PreparedLibraryReplay = {
  id: string;
  uri: string;
  durationSeconds: number;
  frameRate: number;
  width: number;
  height: number;
};

/**
 * A hardware capture-button press and what it did. `button` says which AVCaptureEventInteraction
 * handler fired ("primary" / "secondary"); Apple doesn't document which physical button is which.
 */
type HardwarePressBase = {
  id: number;
  button: string;
  seconds: number;
  /**
   * A keyboard-type accessory is connected (many Bluetooth clickers appear as one). A hint only:
   * iOS doesn't say which device sent a press.
   */
  keyboardAccessoryConnected: boolean;
};

/** One hardware press as logged when the button came back up (diagnostics). */
export type HardwarePressLogEntry = {
  id: number;
  button: string;
  /** False when it was ignored as a repeat. */
  accepted: boolean;
  /** How long the button was held (from press to release). */
  durationMs: number;
  cancelled: boolean;
  keyboardAccessoryConnected: boolean;
  at: string;
};

export type HardwareReplayEvent =
  | ({ stage: 'pressed' } & HardwarePressBase)
  | ({ stage: 'ignored'; reason: 'repeat' } & HardwarePressBase)
  | ({ stage: 'savingToPhotos' } & HardwarePressBase)
  | ({ stage: 'saved' } & HardwarePressBase & ReplayInfo)
  | ({ stage: 'failed'; code: string; message: string } & HardwarePressBase)
  | ({ stage: 'released' } & HardwarePressLogEntry);

type TripodCameraEvents = {
  onRecordingFinished: (event: RecordingFinishedEvent) => void;
  onBufferStatus: (status: BufferStatus) => void;
  onReplayProgress: (event: ReplayProgressEvent) => void;
  onHardwareReplay: (event: HardwareReplayEvent) => void;
};

declare class TripodCameraNativeModule extends NativeModule<TripodCameraEvents> {
  getPermissionStatusAsync(): Promise<CameraPermissionStatus>;
  requestPermissionAsync(): Promise<CameraPermissionStatus>;
  startRecording(): Promise<RecordingStarted>;
  stopRecording(): Promise<RecordingInfo>;
  startBuffer(): Promise<BufferStatus>;
  stopBuffer(): Promise<BufferStatus>;
  getBufferStatus(): Promise<BufferStatus>;
  getBufferSegments(): Promise<BufferSegment[]>;
  saveReplay(seconds: number, requestId: string): Promise<ReplayInfo>;
  saveReplayToPhotos(fileName: string): Promise<ReplayPhotosResult>;
  prepareInstantReplay(seconds: number): Promise<InstantReplayClip>;
  saveInstantReplay(fileName: string, requestId: string): Promise<InstantReplaySaveResult>;
  discardInstantReplay(fileName: string): Promise<void>;
  isHardwareButtonSupported(): Promise<boolean>;
  getHardwareButtonLog(): Promise<HardwarePressLogEntry[]>;
  getCameraLenses(): Promise<CameraLensInfo>;
  setCameraLens(lens: CameraLens): Promise<Partial<CaptureSettings>>;
  getLibraryPermission(): Promise<LibraryPermission>;
  requestLibraryPermission(): Promise<LibraryPermission>;
  listLibrary(): Promise<LibraryReplay[]>;
  prepareLibraryReplay(id: string): Promise<PreparedLibraryReplay>;
  releaseLibraryReplay(id: string): Promise<void>;
  getLibraryThumbnail(id: string): Promise<string | null>;
  renameLibraryReplay(id: string, name: string): Promise<LibraryReplay>;
  removeLibraryReplay(id: string): Promise<void>;
}

// Optional: the module is absent in Expo Go, on web and on Android, where the app
// should show a message instead of crashing at import time.
const CameraModule = requireOptionalNativeModule<TripodCameraNativeModule>('TripodCamera');

/** False when running without the custom native build (e.g. Expo Go). */
export const isCameraModuleAvailable = CameraModule != null;

export const TripodCameraView: ComponentType<TripodCameraViewProps> | null = CameraModule
  ? requireNativeView<TripodCameraViewProps>('TripodCamera')
  : null;

function unavailable(): Error {
  return new Error('The Tripod camera module is not available in this build.');
}

export async function getCameraPermissionStatusAsync(): Promise<CameraPermissionStatus> {
  if (!CameraModule) return 'denied';
  return CameraModule.getPermissionStatusAsync();
}

export async function requestCameraPermissionAsync(): Promise<CameraPermissionStatus> {
  if (!CameraModule) return 'denied';
  return CameraModule.requestPermissionAsync();
}

/** Resolves once the native recorder is actually writing. Rejects (e.g. ERR_ALREADY_RECORDING, ERR_CAMERA_NOT_RUNNING). */
export async function startRecording(): Promise<RecordingStarted> {
  if (!CameraModule) throw unavailable();
  return CameraModule.startRecording();
}

/** Resolves with the saved, verified recording. Rejects with ERR_NOT_RECORDING if nothing is recording. */
export async function stopRecording(): Promise<RecordingInfo> {
  if (!CameraModule) throw unavailable();
  return CameraModule.stopRecording();
}

/**
 * Starts the rolling replay buffer (the camera must be running). Rejects with
 * ERR_RECORDING_ACTIVE while a recording is in progress, ERR_LOW_STORAGE, etc.
 */
export async function startBuffer(): Promise<BufferStatus> {
  if (!CameraModule) throw unavailable();
  return CameraModule.startBuffer();
}

/** Stops the buffer once its last segment is written. Safe to call when it is not running. */
export async function stopBuffer(): Promise<BufferStatus> {
  if (!CameraModule) throw unavailable();
  return CameraModule.stopBuffer();
}

export async function getBufferStatus(): Promise<BufferStatus> {
  if (!CameraModule) throw unavailable();
  return CameraModule.getBufferStatus();
}

/** Finished segments currently kept, oldest first. */
export async function getBufferSegments(): Promise<BufferSegment[]> {
  if (!CameraModule) throw unavailable();
  return CameraModule.getBufferSegments();
}

let replayRequestCounter = 0;

/** Runs a native call that reports progress through onReplayProgress, tagged with a request id. */
async function withReplayProgress<T>(
  onStage: ((stage: ReplayStage) => void) | undefined,
  call: (module: TripodCameraNativeModule, requestId: string) => Promise<T>,
): Promise<T> {
  if (!CameraModule) throw unavailable();
  const module = CameraModule;
  replayRequestCounter += 1;
  const requestId = `replay-${Date.now()}-${replayRequestCounter}`;
  const subscription = onStage
    ? module.addListener('onReplayProgress', (event) => {
        if (event.requestId === requestId) onStage(event.stage);
      })
    : null;
  try {
    return await call(module, requestId);
  } finally {
    subscription?.remove();
  }
}

/**
 * Saves the previous `seconds` of buffered footage as one MP4, up to the moment of the call,
 * while the camera keeps recording, then adds it to Photos. Calls queue and run one at a time.
 * `onStage('savingToPhotos')` fires once the export is verified.
 *
 * Rejects only if the export fails (ERR_BUFFER_NOT_STARTED, ERR_NO_FOOTAGE, ERR_EXPORT_FAILED,
 * ...). A Photos failure resolves with `savedToPhotos: false` and `photosErrorMessage`, because the
 * replay is still saved in the app; retry with saveReplayToPhotos(fileName).
 */
export async function saveReplay(
  seconds: ReplayDuration,
  onStage?: (stage: ReplayStage) => void,
): Promise<ReplayInfo> {
  return withReplayProgress(onStage, (module, requestId) => module.saveReplay(seconds, requestId));
}

/**
 * Instant Replay: snapshots the previous `seconds` (endpoint = now) into a fixed temporary clip
 * for the viewer. Recording continues. Nothing is added to Photos. Call discardInstantReplay()
 * when the viewer closes. Rejects with ERR_BUFFER_NOT_STARTED, ERR_NO_FOOTAGE, ERR_EXPORT_FAILED, ...
 */
export async function prepareInstantReplay(seconds: ReplayDuration): Promise<InstantReplayClip> {
  if (!CameraModule) throw unavailable();
  return CameraModule.prepareInstantReplay(seconds);
}

/**
 * Saves exactly the clip shown in the viewer (not a newer buffer window) as a permanent replay
 * and adds it to Photos. Saving the same clip again returns the first result without duplicating.
 * Photos failures resolve with `savedToPhotos: false` (retry with saveReplayToPhotos(fileName)).
 */
export async function saveInstantReplay(
  clipFileName: string,
  onStage?: (stage: ReplayStage) => void,
): Promise<InstantReplaySaveResult> {
  return withReplayProgress(onStage, (module, requestId) => module.saveInstantReplay(clipFileName, requestId));
}

/** The viewer is done with a clip: its temporary file is deleted (after any running save). */
export async function discardInstantReplay(clipFileName: string): Promise<void> {
  if (!CameraModule) return;
  return CameraModule.discardInstantReplay(clipFileName);
}

/**
 * Adds an already saved replay to Photos (retry after denied permission or a failed save).
 * Never adds the same replay twice. Rejects with ERR_PHOTOS_DENIED, ERR_PHOTOS_SAVE_FAILED, ...
 */
export async function saveReplayToPhotos(fileName: string): Promise<ReplayPhotosResult> {
  if (!CameraModule) throw unavailable();
  return CameraModule.saveReplayToPhotos(fileName);
}

function requireModule(): TripodCameraNativeModule {
  if (!CameraModule) throw unavailable();
  return CameraModule;
}

// MARK: Hardware replay button

/** AVCaptureEventInteraction exists on this iOS version (17.2+). */
export async function isHardwareButtonSupported(): Promise<boolean> {
  return CameraModule ? CameraModule.isHardwareButtonSupported() : false;
}

/** Recent hardware presses, newest first, with press duration and accessory hint. */
export async function getHardwareButtonLog(): Promise<HardwarePressLogEntry[]> {
  return CameraModule ? CameraModule.getHardwareButtonLog() : [];
}

/** Every hardware button press (and the resulting save) while hardwareReplayEnabled is on. */
export function addHardwareReplayListener(listener: (event: HardwareReplayEvent) => void): EventSubscription | null {
  return CameraModule ? CameraModule.addListener('onHardwareReplay', listener) : null;
}

// MARK: Lenses

export async function getCameraLenses(): Promise<CameraLensInfo> {
  return CameraModule ? CameraModule.getCameraLenses() : { available: [], preferred: 'wide' };
}

/**
 * Switches the physical camera (remembered across launches). Only while nothing is being
 * recorded, buffered or exported: rejects with ERR_LENS_BUSY (message says what to stop),
 * ERR_LENS_UNAVAILABLE or ERR_LENS_SWITCH_FAILED. Resolves with the new capture settings.
 */
export async function setCameraLens(lens: CameraLens): Promise<Partial<CaptureSettings>> {
  return requireModule().setCameraLens(lens);
}

// MARK: My Replays

export async function getLibraryPermission(): Promise<LibraryPermission> {
  return CameraModule ? CameraModule.getLibraryPermission() : 'denied';
}

/** Shows the Photos read-access prompt the first time; afterwards returns the stored answer. */
export async function requestLibraryPermission(): Promise<LibraryPermission> {
  return requireModule().requestLibraryPermission();
}

/** Tripod's saved replays, newest first. Never lists anything else from Photos. */
export async function listLibrary(): Promise<LibraryReplay[]> {
  return CameraModule ? CameraModule.listLibrary() : [];
}

/**
 * A local file for playing or sharing a replay (copied from Photos when needed, which can take a
 * moment for long or iCloud-only videos). Rejects with ERR_PHOTOS_READ_DENIED,
 * ERR_PHOTOS_ASSET_MISSING, ERR_PHOTOS_READ_FAILED, ERR_NOT_IN_LIBRARY, ...
 */
export async function prepareLibraryReplay(id: string): Promise<PreparedLibraryReplay> {
  return requireModule().prepareLibraryReplay(id);
}

export async function releaseLibraryReplay(id: string): Promise<void> {
  if (CameraModule) await CameraModule.releaseLibraryReplay(id);
}

export async function getLibraryThumbnail(id: string): Promise<string | null> {
  return CameraModule ? CameraModule.getLibraryThumbnail(id) : null;
}

/** Changes the display name in My Replays only (empty clears it). The Photos item is unchanged. */
export async function renameLibraryReplay(id: string, name: string): Promise<LibraryReplay> {
  return requireModule().renameLibraryReplay(id, name);
}

/** Removes from My Replays only; the video stays in Photos. */
export async function removeLibraryReplay(id: string): Promise<void> {
  return requireModule().removeLibraryReplay(id);
}

/** Buffer diagnostics on every state change and every finished segment (about every 5 s). */
export function addBufferStatusListener(listener: (status: BufferStatus) => void): EventSubscription | null {
  return CameraModule ? CameraModule.addListener('onBufferStatus', listener) : null;
}

/**
 * Fires every time a recording ends, including endings JS did not request
 * (interruption, low storage, camera closed). Use it as the source of truth for UI state.
 */
export function addRecordingFinishedListener(
  listener: (event: RecordingFinishedEvent) => void,
): EventSubscription | null {
  return CameraModule ? CameraModule.addListener('onRecordingFinished', listener) : null;
}
