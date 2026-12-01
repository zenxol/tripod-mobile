import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef, useState } from 'react';
import { Alert, Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  type BufferStatus,
  type CameraLens,
  type CameraLensInfo,
  type CameraStateChangeEvent,
  type CaptureSettings,
  DEFAULT_REPLAY_DURATION,
  type InstantReplayClip,
  LENS_LABELS,
  REPLAY_DURATIONS,
  type RecordingFinishedEvent,
  type ReplayDuration,
  type ReplayInfo,
  type ReplayPhotosResult,
  TripodCameraView,
  addBufferStatusListener,
  addHardwareReplayListener,
  addRecordingFinishedListener,
  discardInstantReplay,
  getCameraLenses,
  getCameraPermissionStatusAsync,
  isCameraModuleAvailable,
  isHardwareButtonSupported,
  prepareInstantReplay,
  requestCameraPermissionAsync,
  saveReplay,
  saveReplayToPhotos,
  setCameraLens,
  startBuffer,
  startRecording,
  stopBuffer,
  stopRecording,
} from './modules/tripod-camera';
import { InstantReplayViewer } from './components/InstantReplayViewer';
import { ReplayLibraryScreen } from './components/ReplayLibraryScreen';

type Mode = 'home' | 'denied' | 'camera';
type RecordingPhase = 'idle' | 'starting' | 'recording' | 'stopping';
type BufferRequest = 'none' | 'starting' | 'stopping';
/** What tapping a banner does besides dismissing it (Photos errors only). */
type BannerAction = { kind: 'retryPhotos' | 'openSettings'; fileName: string };
type Banner = { kind: 'success' | 'error' | 'info'; text: string; action?: BannerAction };

/** Ignore a second Save Replay tap this soon after the first (accidental double tap). */
const SAVE_REPLAY_DEBOUNCE_MS = 500;

/** Buffer states during which recording is blocked and the button shows Stop Buffer. */
const BUFFER_ACTIVE_STATES: ReadonlySet<BufferStatus['state']> = new Set([
  'starting',
  'buffering',
  'paused',
  'stopping',
]);

export default function App() {
  const [mode, setMode] = useState<Mode>('home');
  const [busy, setBusy] = useState(false);
  const [cameraStatus, setCameraStatus] = useState<CameraStateChangeEvent>({ state: 'starting' });
  const [captureSettings, setCaptureSettings] = useState<CaptureSettings | null>(null);
  const [phase, setPhase] = useState<RecordingPhase>('idle');
  const [recordingStartedAt, setRecordingStartedAt] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [bufferStatus, setBufferStatus] = useState<BufferStatus | null>(null);
  const [bufferRequest, setBufferRequest] = useState<BufferRequest>('none');
  // Guards against double taps before React re-renders the disabled button.
  const recordingRequest = useRef(false);
  const bufferRequestRef = useRef(false);
  const [replayDuration, setReplayDuration] = useState<ReplayDuration>(DEFAULT_REPLAY_DURATION);
  const [savingCount, setSavingCount] = useState(0);
  const lastSavePress = useRef(0);
  const [instantClip, setInstantClip] = useState<InstantReplayClip | null>(null);
  const [preparingInstant, setPreparingInstant] = useState(false);
  const preparingInstantRef = useRef(false);
  const cameraOpenRef = useRef(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [lensInfo, setLensInfo] = useState<CameraLensInfo | null>(null);
  const [lensSwitching, setLensSwitching] = useState(false);
  const [hardwareSupported, setHardwareSupported] = useState<boolean | null>(null);
  /** Brief on-screen confirmation that a hardware button press was received. */
  const [buttonFlash, setButtonFlash] = useState<string | null>(null);
  /** Large "Replay Saved" confirmation, readable from the court. */
  const [savedToast, setSavedToast] = useState<string | null>(null);
  /** Diagnostics for the most recent hardware press (duration, accessory hint). */
  const [lastPress, setLastPress] = useState<string | null>(null);

  useEffect(() => {
    if (!savedToast) return;
    const timer = setTimeout(() => setSavedToast(null), 2500);
    return () => clearTimeout(timer);
  }, [savedToast]);

  /** Banner for a finished save, plus the big confirmation only when Photos and My Replays both have it. */
  const reportReplaySaved = (info: ReplayInfo) => {
    setBanner(describeReplaySaved(info));
    if (isReplayConfirmed(info)) {
      setSavedToast(`Replay Saved · ${Math.round(info.durationSeconds)} s`);
    }
  };

  useEffect(() => {
    isHardwareButtonSupported()
      .then(setHardwareSupported)
      .catch(() => setHardwareSupported(false));
  }, []);

  useEffect(() => {
    if (!buttonFlash) return;
    const timer = setTimeout(() => setButtonFlash(null), 2000);
    return () => clearTimeout(timer);
  }, [buttonFlash]);

  // Hardware button presses (Task 8A): native code already started the existing Save Replay;
  // this only reports it, through the same counter and banners as the on-screen button.
  useEffect(() => {
    const subscription = addHardwareReplayListener((event) => {
      switch (event.stage) {
        case 'pressed':
          setButtonFlash(`Button press detected (${event.button}) · saving last ${event.seconds} s`);
          setSavingCount((count) => count + 1);
          setBanner({ kind: 'info', text: `Exporting replay (last ${event.seconds} s)…` });
          break;
        case 'ignored':
          setButtonFlash('Extra button press ignored (one save per press)');
          break;
        case 'savingToPhotos':
          setBanner({ kind: 'info', text: 'Saving to Photos…' });
          break;
        case 'saved':
          setSavingCount((count) => Math.max(count - 1, 0));
          reportReplaySaved(event);
          break;
        case 'failed':
          setSavingCount((count) => Math.max(count - 1, 0));
          setBanner({ kind: 'error', text: `Replay not saved: ${event.message}` });
          break;
        case 'released': {
          // Diagnostics only: iOS doesn't say which device sent a press; these are hints.
          const line =
            `Last press #${event.id}: ${event.button}, held ${Math.round(event.durationMs)} ms` +
            `${event.accepted ? '' : ' (ignored repeat)'} · keyboard-type accessory ${event.keyboardAccessoryConnected ? 'connected' : 'not connected'}`;
          console.log(`[button] ${line}`);
          setLastPress(line);
          break;
        }
      }
    });
    return () => subscription?.remove();
  }, []);

  useEffect(() => {
    cameraOpenRef.current = mode === 'camera';
    if (mode === 'camera') {
      getCameraLenses()
        .then(setLensInfo)
        .catch(() => setLensInfo(null));
    }
  }, [mode]);

  // Every recording ending (requested or not) arrives here: the single source of truth for UI state.
  useEffect(() => {
    const subscription = addRecordingFinishedListener((event) => {
      recordingRequest.current = false;
      setPhase('idle');
      setRecordingStartedAt(null);
      setBanner(describeRecordingFinished(event));
    });
    return () => subscription?.remove();
  }, []);

  // Buffer diagnostics: every state change and every finished segment.
  useEffect(() => {
    let lastLogged = '';
    const subscription = addBufferStatusListener((status) => {
      setBufferStatus(status);
      const line = `${status.state} ${status.segmentCount} segs ${status.bufferedSeconds.toFixed(1)} s`;
      if (line !== lastLogged) {
        lastLogged = line;
        console.log(`[buffer] ${formatBufferSummary(status)}${status.message ? ` (${status.message})` : ''}`);
      }
    });
    return () => subscription?.remove();
  }, []);

  // Recording duration timer.
  useEffect(() => {
    if (phase !== 'recording' || recordingStartedAt == null) {
      setElapsedMs(0);
      return;
    }
    setElapsedMs(Date.now() - recordingStartedAt);
    const timer = setInterval(() => setElapsedMs(Date.now() - recordingStartedAt), 250);
    return () => clearInterval(timer);
  }, [phase, recordingStartedAt]);

  const onStartCamera = async () => {
    if (!isCameraModuleAvailable || !TripodCameraView) {
      Alert.alert(
        'Camera unavailable',
        'The camera needs the Tripod iOS build. It does not work in Expo Go or on web.',
      );
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      let status = await getCameraPermissionStatusAsync();
      if (status === 'undetermined') {
        status = await requestCameraPermissionAsync();
      }
      if (status === 'granted') {
        setCameraStatus({ state: 'starting' });
        setMode('camera');
      } else {
        setMode('denied');
      }
    } catch (e) {
      Alert.alert('Camera error', errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const onStartRecording = async () => {
    if (recordingRequest.current || phase !== 'idle') return;
    recordingRequest.current = true;
    setBanner(null);
    setPhase('starting');
    try {
      await startRecording();
      setRecordingStartedAt(Date.now());
      setPhase('recording');
    } catch (e) {
      setPhase('idle');
      setBanner({ kind: 'error', text: `Could not start recording: ${errorMessage(e)}` });
    } finally {
      recordingRequest.current = false;
    }
  };

  const onStopRecording = async () => {
    if (phase !== 'recording') return;
    setPhase('stopping');
    try {
      // onRecordingFinished reports the same result; applying it here too means the UI
      // never stays stuck in "Saving…" if the event were missed.
      const info = await stopRecording();
      setPhase('idle');
      setRecordingStartedAt(null);
      setBanner(describeRecordingFinished({ ok: true, ...info }));
    } catch (e) {
      setPhase('idle');
      setRecordingStartedAt(null);
      setBanner({ kind: 'error', text: `Could not stop recording: ${errorMessage(e)}` });
    }
  };

  const onStartBuffer = async () => {
    if (bufferRequestRef.current || phase !== 'idle') return;
    bufferRequestRef.current = true;
    setBanner(null);
    setBufferRequest('starting');
    try {
      setBufferStatus(await startBuffer());
    } catch (e) {
      setBanner({ kind: 'error', text: `Could not start the buffer: ${errorMessage(e)}` });
    } finally {
      bufferRequestRef.current = false;
      setBufferRequest('none');
    }
  };

  const onStopBuffer = async () => {
    if (bufferRequestRef.current) return;
    bufferRequestRef.current = true;
    setBufferRequest('stopping');
    try {
      setBufferStatus(await stopBuffer());
    } catch (e) {
      setBanner({ kind: 'error', text: `Could not stop the buffer: ${errorMessage(e)}` });
    } finally {
      bufferRequestRef.current = false;
      setBufferRequest('none');
    }
  };

  const onSaveReplay = async () => {
    const now = Date.now();
    if (now - lastSavePress.current < SAVE_REPLAY_DEBOUNCE_MS) return;
    lastSavePress.current = now;
    const seconds = replayDuration;
    // Each press is its own save: native code fixes the endpoint immediately and queues the export.
    setSavingCount((count) => count + 1);
    setBanner({ kind: 'info', text: `Exporting replay (last ${seconds} s)…` });
    try {
      const info = await saveReplay(seconds, () => setBanner({ kind: 'info', text: 'Saving to Photos…' }));
      console.log(
        `[replay] ${info.fileName}: ${info.durationSeconds.toFixed(2)} s, export ${info.exportSeconds} s, ` +
          `photos ${info.savedToPhotos ? 'ok' : info.photosErrorCode}, library ${info.inLibrary ? 'ok' : 'missing'}`,
      );
      reportReplaySaved(info);
    } catch (e) {
      setBanner({ kind: 'error', text: `Replay not saved: ${errorMessage(e)}` });
    } finally {
      setSavingCount((count) => count - 1);
    }
  };

  /** Retries only the Photos step for a replay that is already saved in the app. */
  const onRetryPhotos = async (fileName: string) => {
    setBanner({ kind: 'info', text: 'Saving to Photos…' });
    try {
      setBanner(describePhotosResult(await saveReplayToPhotos(fileName)));
    } catch (e) {
      setBanner(photosErrorBanner(fileName, errorCode(e), errorMessage(e)));
    }
  };

  const onBannerPress = (pressed: Banner) => {
    const action = pressed.action;
    if (!action) {
      setBanner(null);
    } else if (action.kind === 'retryPhotos') {
      void onRetryPhotos(action.fileName);
    } else {
      void Linking.openSettings();
      setBanner({
        kind: 'info',
        text: 'After allowing Photos access, tap here to add the replay to Photos.',
        action: { kind: 'retryPhotos', fileName: action.fileName },
      });
    }
  };

  /** Why the lens can't change right now (native code enforces the same rules), or null. */
  const lensBlockReason = (): string | null => {
    if (phase !== 'idle') return 'Stop recording before switching lenses.';
    const buffering =
      bufferRequest !== 'none' || (bufferStatus != null && BUFFER_ACTIVE_STATES.has(bufferStatus.state));
    if (buffering) return 'Stop the replay buffer before switching lenses. Switching restarts the camera and would cut the buffer.';
    if (savingCount > 0 || preparingInstant) return 'Wait until the replay has finished saving, then switch lenses.';
    if (cameraStatus.state !== 'running') return 'Wait for the camera to be live, then switch lenses.';
    return null;
  };

  const onSelectLens = async (lens: CameraLens) => {
    if (lensSwitching || lens === (captureSettings?.lens ?? lensInfo?.current)) return;
    const reason = lensBlockReason();
    if (reason) {
      setBanner({ kind: 'info', text: reason });
      return;
    }
    setLensSwitching(true);
    try {
      const settings = await setCameraLens(lens);
      setLensInfo((info) => (info ? { ...info, current: lens, preferred: lens } : info));
      console.log(`[camera] lens ${LENS_LABELS[lens]}: ${settings.width}×${settings.height} @ ${settings.fps} fps`);
    } catch (e) {
      setBanner({ kind: 'error', text: `Couldn't switch to ${LENS_LABELS[lens]}: ${errorMessage(e)}` });
    } finally {
      setLensSwitching(false);
    }
  };

  const onCameraEvent = (event: CameraStateChangeEvent) => {
    setCameraStatus(event);
    const next = event.settings;
    if (next) {
      setCaptureSettings((previous) => {
        const changed =
          !previous ||
          formatSettings(previous) !== formatSettings(next) ||
          previous.note !== next.note ||
          describeOrientation(previous) !== describeOrientation(next);
        if (changed) {
          console.log(
            `[camera] ${formatSettings(next)} · ${describeOrientation(next)}${next.note ? ` (${next.note})` : ''}`,
          );
        }
        return changed ? next : previous;
      });
    }
  };

  const onInstantReplay = async () => {
    if (preparingInstantRef.current || instantClip) return;
    preparingInstantRef.current = true;
    setPreparingInstant(true);
    const seconds = replayDuration;
    setBanner({ kind: 'info', text: `Preparing instant replay (last ${seconds} s)…` });
    try {
      // Native code fixes the endpoint at this call and exports a fixed snapshot.
      const clip = await prepareInstantReplay(seconds);
      if (!cameraOpenRef.current) {
        // The camera screen was closed while preparing; nobody will watch it.
        void discardInstantReplay(clip.fileName);
        return;
      }
      setBanner(null);
      setInstantClip(clip);
    } catch (e) {
      setBanner({ kind: 'error', text: `Instant replay unavailable: ${errorMessage(e)}` });
    } finally {
      preparingInstantRef.current = false;
      setPreparingInstant(false);
    }
  };

  /** Return to Live: hide the viewer (the camera view underneath never stopped) and drop the clip. */
  const onCloseInstantReplay = () => {
    const clip = instantClip;
    setInstantClip(null);
    if (clip) void discardInstantReplay(clip.fileName);
  };

  const onStopCamera = () => {
    onCloseInstantReplay();
    // Unmounting the camera view releases the camera; native code finishes and saves
    // any recording first, and the result still arrives through onRecordingFinished.
    setMode('home');
  };

  if (mode === 'camera' && TripodCameraView) {
    const cameraReady = cameraStatus.state === 'running';
    const isRecording = phase === 'recording' || phase === 'stopping';
    const bufferActive =
      bufferRequest !== 'none' || (bufferStatus != null && BUFFER_ACTIVE_STATES.has(bufferStatus.state));
    const showBufferPanel =
      bufferStatus != null && (bufferActive || bufferStatus.segmentCount > 0 || bufferStatus.state === 'error');
    const canStartRecording = cameraReady && phase === 'idle' && !bufferActive;
    const canSaveReplay =
      bufferRequest === 'none' &&
      bufferStatus != null &&
      (bufferStatus.state === 'buffering' || bufferStatus.segmentCount > 0);
    // Hardware button saves only while the buffer runs on the live screen (not while watching a
    // replay or browsing the library, where the volume buttons keep their normal job).
    const hardwareReplayEnabled =
      hardwareSupported === true &&
      bufferStatus?.state === 'buffering' &&
      bufferRequest === 'none' &&
      !instantClip &&
      !libraryOpen;
    return (
      <View style={styles.cameraContainer}>
        <TripodCameraView
          style={StyleSheet.absoluteFill}
          onCameraStateChange={(e) => onCameraEvent(e.nativeEvent)}
          hardwareReplayEnabled={hardwareReplayEnabled}
          hardwareReplaySeconds={replayDuration}
        />
        <View style={styles.cameraTopBar} pointerEvents="none">
          {isRecording ? (
            <View style={styles.recIndicator}>
              <View style={styles.recDot} />
              <Text style={styles.recText}>REC {formatElapsed(elapsedMs)}</Text>
            </View>
          ) : (
            <Text style={styles.cameraStatusText}>{describeCameraStatus(cameraStatus)}</Text>
          )}
          {isRecording && !cameraReady && (
            <Text style={[styles.cameraStatusText, styles.topBarSpacing]}>
              {describeCameraStatus(cameraStatus)}
            </Text>
          )}
          {captureSettings && (
            <Text style={[styles.settingsText, styles.topBarSpacing]}>
              {formatSettings(captureSettings)}
              {captureSettings.note ? `\n${captureSettings.note}` : ''}
            </Text>
          )}
          {captureSettings?.videoShape && (
            <Text style={[styles.settingsText, styles.topBarSpacing]}>{describeOrientation(captureSettings)}</Text>
          )}
          {buttonFlash ? (
            <Text style={[styles.settingsText, styles.topBarSpacing, styles.buttonFlash]}>{buttonFlash}</Text>
          ) : hardwareReplayEnabled ? (
            <Text style={[styles.settingsText, styles.topBarSpacing]}>
              Volume button / clicker saves the last {replayDuration} s
            </Text>
          ) : null}
          {hardwareReplayEnabled && lastPress && (
            <Text style={[styles.settingsText, styles.topBarSpacing, styles.pressLog]}>{lastPress}</Text>
          )}
          {showBufferPanel && bufferStatus && <BufferPanel status={bufferStatus} />}
        </View>
        <View style={styles.cameraBottomBar}>
          {banner && <BannerView banner={banner} onPress={() => onBannerPress(banner)} />}
          {lensInfo && lensInfo.available.length > 1 && (
            <LensSelector
              available={lensInfo.available}
              current={captureSettings?.lens ?? lensInfo.current ?? lensInfo.preferred}
              blocked={lensSwitching || lensBlockReason() != null}
              switching={lensSwitching}
              onSelect={(lens) => void onSelectLens(lens)}
            />
          )}
          <View style={styles.durationRow} accessibilityRole="radiogroup">
            {REPLAY_DURATIONS.map((seconds) => (
              <Pressable
                key={seconds}
                accessibilityRole="radio"
                accessibilityState={{ selected: seconds === replayDuration }}
                onPress={() => setReplayDuration(seconds)}
                style={[styles.durationChip, seconds === replayDuration && styles.durationChipSelected]}
              >
                <Text style={[styles.durationText, seconds === replayDuration && styles.durationTextSelected]}>
                  {seconds}s
                </Text>
              </Pressable>
            ))}
          </View>
          <View style={styles.replayRow}>
            <Pressable
              accessibilityRole="button"
              disabled={!canSaveReplay}
              onPress={onSaveReplay}
              style={({ pressed }) => [
                styles.button,
                styles.replayButton,
                styles.replayRowButton,
                (pressed || !canSaveReplay) && styles.buttonDisabled,
              ]}
            >
              <Text style={styles.buttonText}>
                {savingCount > 0 ? `Saving (${savingCount})…` : `Save Last ${replayDuration}s`}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={!canSaveReplay || preparingInstant}
              onPress={onInstantReplay}
              style={({ pressed }) => [
                styles.button,
                styles.instantButton,
                styles.replayRowButton,
                (pressed || !canSaveReplay || preparingInstant) && styles.buttonDisabled,
              ]}
            >
              <Text style={styles.buttonText}>{preparingInstant ? 'Preparing…' : 'Instant Replay'}</Text>
            </Pressable>
          </View>
          {bufferActive ? (
            <Pressable
              accessibilityRole="button"
              disabled={bufferRequest !== 'none' || bufferStatus?.state === 'stopping'}
              onPress={onStopBuffer}
              style={({ pressed }) => [
                styles.button,
                styles.bufferButton,
                (pressed || bufferRequest !== 'none') && styles.buttonPressed,
              ]}
            >
              <Text style={styles.buttonText}>
                {bufferRequest === 'starting'
                  ? 'Starting…'
                  : bufferRequest === 'stopping' || bufferStatus?.state === 'stopping'
                    ? 'Stopping…'
                    : 'Stop Buffer'}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              disabled={!cameraReady || phase !== 'idle'}
              onPress={onStartBuffer}
              style={({ pressed }) => [
                styles.button,
                styles.bufferButton,
                (pressed || !cameraReady || phase !== 'idle') && styles.buttonDisabled,
              ]}
            >
              <Text style={styles.buttonText}>Start Buffer</Text>
            </Pressable>
          )}
          {isRecording ? (
            <Pressable
              accessibilityRole="button"
              disabled={phase === 'stopping'}
              onPress={onStopRecording}
              style={({ pressed }) => [
                styles.button,
                styles.recordButton,
                (pressed || phase === 'stopping') && styles.buttonPressed,
              ]}
            >
              <Text style={styles.buttonText}>{phase === 'stopping' ? 'Saving…' : 'Stop Recording'}</Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              disabled={!canStartRecording}
              onPress={onStartRecording}
              style={({ pressed }) => [
                styles.button,
                styles.recordButton,
                (pressed || !canStartRecording) && styles.buttonDisabled,
              ]}
            >
              <Text style={styles.buttonText}>{phase === 'starting' ? 'Starting…' : 'Start Recording'}</Text>
            </Pressable>
          )}
          <View style={styles.cameraLinks}>
            <Pressable accessibilityRole="button" onPress={() => setLibraryOpen(true)} style={styles.closeCameraButton}>
              <Text style={styles.closeCameraText}>My Replays</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={onStopCamera} style={styles.closeCameraButton}>
              <Text style={styles.closeCameraText}>Stop Camera</Text>
            </Pressable>
          </View>
        </View>
        {/* My Replays over the camera screen: the camera view stays mounted and keeps recording. */}
        {libraryOpen && <ReplayLibraryScreen cameraRunning onClose={() => setLibraryOpen(false)} />}
        {savedToast && (
          <View style={styles.savedToast} pointerEvents="none" accessibilityLiveRegion="polite">
            <Text style={styles.savedToastText}>✓ {savedToast}</Text>
          </View>
        )}
        {/* Covers the live screen; the camera view above stays mounted and keeps capturing. */}
        {instantClip && (
          <InstantReplayViewer key={instantClip.fileName} clip={instantClip} onClose={onCloseInstantReplay} />
        )}
        <StatusBar style="light" />
      </View>
    );
  }

  if (mode === 'denied') {
    return (
      <View style={styles.container}>
        <Text style={styles.deniedTitle}>Camera access is off</Text>
        <Text style={styles.deniedBody}>
          Tripod needs the camera to show the court. Turn on Camera for Tripod in Settings, then
          come back and tap Start Camera.
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => Linking.openSettings()}
          style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
        >
          <Text style={styles.buttonText}>Open Settings</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => setMode('home')} style={styles.linkButton}>
          <Text style={styles.linkText}>Back</Text>
        </Pressable>
        <StatusBar style="auto" />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Tripod</Text>
      <Text style={styles.subtitle}>Pickleball Instant Replay</Text>
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        onPress={onStartCamera}
        style={({ pressed }) => [styles.button, (pressed || busy) && styles.buttonPressed]}
      >
        <Text style={styles.buttonText}>Start Camera</Text>
      </Pressable>
      <Pressable accessibilityRole="button" onPress={() => setLibraryOpen(true)} style={styles.linkButton}>
        <Text style={styles.linkText}>My Replays</Text>
      </Pressable>
      {libraryOpen && <ReplayLibraryScreen onClose={() => setLibraryOpen(false)} />}
      {/* A recording finished by Stop Camera reports here. */}
      {banner && (
        <View style={styles.homeBanner}>
          <BannerView banner={banner} onPress={() => onBannerPress(banner)} />
        </View>
      )}
      <StatusBar style="auto" />
    </View>
  );
}

function BannerView({ banner, onPress }: { banner: Banner; onPress: () => void }) {
  const hint =
    banner.action?.kind === 'retryPhotos'
      ? 'Tries adding the replay to Photos again'
      : banner.action?.kind === 'openSettings'
        ? 'Opens Settings'
        : 'Dismisses the message';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={hint}
      onPress={onPress}
      style={[
        styles.banner,
        banner.kind === 'error' ? styles.bannerError : banner.kind === 'info' ? styles.bannerInfo : styles.bannerSuccess,
      ]}
    >
      <Text style={styles.bannerText}>{banner.text}</Text>
    </Pressable>
  );
}

/** 0.5× / 1× physical lens choice. Dimmed (but tappable, to explain why) while switching is unsafe. */
function LensSelector({
  available,
  current,
  blocked,
  switching,
  onSelect,
}: {
  available: CameraLens[];
  current: CameraLens;
  blocked: boolean;
  switching: boolean;
  onSelect: (lens: CameraLens) => void;
}) {
  // Wider lens first, like the Camera app.
  const ordered = (['ultraWide', 'wide'] as const).filter((lens) => available.includes(lens));
  return (
    <View style={styles.lensRow} accessibilityRole="radiogroup" accessibilityLabel="Camera lens">
      {ordered.map((lens) => {
        const selected = lens === current;
        return (
          <Pressable
            key={lens}
            accessibilityRole="radio"
            accessibilityState={{ selected, disabled: blocked && !selected }}
            onPress={() => onSelect(lens)}
            style={[styles.lensChip, selected && styles.lensChipSelected, blocked && !selected && styles.lensChipBlocked]}
          >
            <Text style={[styles.lensText, selected && styles.lensTextSelected]}>{LENS_LABELS[lens]}</Text>
          </Pressable>
        );
      })}
      {switching && <Text style={styles.lensNote}>Switching…</Text>}
    </View>
  );
}

/** Minimal replay-buffer diagnostics (Task 4A test UI). */
function BufferPanel({ status }: { status: BufferStatus }) {
  const last = status.lastSegment;
  const lines = [
    formatBufferSummary(status),
    `${status.codec.toUpperCase()} ${status.width}×${status.height} · ${Math.round(status.fps)} fps target · ${status.measuredFps.toFixed(1)} fps measured`,
    last
      ? `Last segment: ${last.durationSeconds.toFixed(2)} s · ${last.frameCount} frames · max gap ${last.maxFrameIntervalMs.toFixed(1)} ms`
      : 'Last segment: none yet',
    `Dropped ${status.captureDroppedFrames} (camera) + ${status.writerDroppedFrames} (encoder) · missing ${status.missingFrames}`,
    `Pauses ${status.gaps} · segment gaps ${status.segmentGaps} · overlaps ${status.segmentOverlaps} · failed ${status.failedSegments}`,
    `Disk ${formatMB(status.diskBytes)} in ${status.fileCount} files · RAM ${formatMB(status.memoryBytes)} · expired ${status.expiredSegments}`,
  ];
  if (status.message) lines.push(status.message);
  // Amber when continuity or file problems were detected (camera drops are shown but not flagged).
  const hasProblems =
    status.segmentGaps + status.segmentOverlaps + status.orderingErrors + status.failedSegments + status.outOfOrderFrames > 0;
  return (
    <View
      style={[
        styles.bufferPanel,
        hasProblems && styles.bufferPanelWarning,
        status.state === 'error' && styles.bufferPanelError,
      ]}
    >
      {lines.map((line, i) => (
        <Text key={i} style={[styles.bufferText, i === 0 && styles.bufferTitle]}>
          {line}
        </Text>
      ))}
    </View>
  );
}

function formatBufferSummary(s: BufferStatus): string {
  return [
    `BUFFER ${s.state.toUpperCase()}`,
    `${s.segmentCount} segments`,
    `${s.bufferedSeconds.toFixed(1)} s`,
    formatMB(s.storageBytes),
  ].join(' · ');
}

function formatMB(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(0)} MB`;
}

function describeReplaySaved(info: ReplayInfo): Banner {
  const details = [
    `${info.durationSeconds.toFixed(2)} s`,
    `${info.width}×${info.height}`,
    info.codec.toUpperCase(),
    formatMB(info.sizeBytes),
    `export ${info.exportSeconds.toFixed(1)} s`,
  ].join(' · ');
  const note = info.note ? `\n${info.note}` : '';
  if (!info.savedToPhotos) {
    // The replay itself is fine (kept in Files); only the Photos step failed.
    const failure = photosErrorBanner(info.fileName, info.photosErrorCode, info.photosErrorMessage ?? 'unknown error');
    return { ...failure, text: `${failure.text}\n${details}${note}` };
  }
  const already = info.alreadyInPhotos ? ' (it was already there)' : '';
  if (info.inLibrary === false) {
    return {
      kind: 'error',
      text: `Saved to Photos${already}, but it couldn't be added to My Replays (storage may be full).\n${details}${note}`,
    };
  }
  return { kind: 'success', text: `Saved to Photos${already}\n${details}${note}` };
}

/** "Replay Saved" means both: Photos confirmed the video, and My Replays registered it. */
function isReplayConfirmed(info: ReplayInfo): boolean {
  return info.savedToPhotos && info.inLibrary !== false;
}

function describePhotosResult(result: ReplayPhotosResult): Banner {
  if (!result.savedToPhotos) {
    return photosErrorBanner(result.fileName, result.photosErrorCode, result.photosErrorMessage ?? 'unknown error');
  }
  const already = result.alreadyInPhotos ? ' (it was already there, nothing duplicated)' : '';
  return { kind: 'success', text: `Saved to Photos${already}\n${result.fileName}` };
}

function photosErrorBanner(fileName: string, code: string | undefined, message: string): Banner {
  const denied = code === 'ERR_PHOTOS_DENIED';
  return {
    kind: 'error',
    text: `Not saved to Photos: ${message}\n${denied ? 'Tap to open Settings.' : 'Tap to retry.'}`,
    action: { kind: denied ? 'openSettings' : 'retryPhotos', fileName },
  };
}

function describeRecordingFinished(event: RecordingFinishedEvent): Banner {
  if (!event.ok) {
    return { kind: 'error', text: `Recording failed: ${event.message}` };
  }
  const details = [
    formatDuration(event.durationSeconds),
    `${event.width}×${event.height}`,
    `${Math.round(event.frameRate)} fps`,
    event.codec.toUpperCase(),
    `${(event.sizeBytes / 1_048_576).toFixed(1)} MB`,
  ].join(' · ');
  const reason =
    event.endedBy === 'system' ? `\nStopped by iOS: ${event.note ?? 'the camera was interrupted'}` : '';
  return { kind: 'success', text: `Saved ${event.fileName}\n${details}${reason}` };
}

function describeCameraStatus({ state, message }: CameraStateChangeEvent): string {
  switch (state) {
    case 'starting':
      return 'Starting camera…';
    case 'running':
      return 'LIVE';
    case 'interrupted':
      return message ?? 'Camera paused';
    case 'error':
      return `Camera error: ${message ?? 'unknown'}`;
  }
}

/** Landscape needs the phone mounted sideways; the orientation is fixed while a run is active. */
function describeOrientation(s: CaptureSettings): string {
  if (s.orientationLocked) {
    return s.videoShape === 'landscape'
      ? 'Recording landscape 16:9 (fixed until stopped)'
      : 'Recording portrait 9:16 (fixed until stopped)';
  }
  return s.videoShape === 'landscape'
    ? 'Landscape 16:9 ready'
    : 'Portrait 9:16 · turn iPhone sideways to record landscape 16:9';
}

function formatSettings(s: CaptureSettings): string {
  const lens = s.lens ? `${LENS_LABELS[s.lens]} · ` : '';
  const fov = s.fieldOfView ? ` · ${Math.round(s.fieldOfView)}° FOV` : '';
  return `${lens}${s.width}×${s.height} · ${Math.round(s.fps)} fps · ${s.codec.toUpperCase()}${fov}`;
}

function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function formatDuration(seconds: number): string {
  return seconds < 60 ? `${seconds.toFixed(1)} s` : formatElapsed(seconds * 1000);
}

/** Native rejections carry the code (e.g. ERR_PHOTOS_DENIED) on the error object. */
function errorCode(e: unknown): string | undefined {
  return typeof e === 'object' && e != null && 'code' in e && typeof e.code === 'string' ? e.code : undefined;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  title: {
    fontSize: 44,
    fontWeight: '700',
    color: '#111',
  },
  subtitle: {
    fontSize: 18,
    color: '#555',
    marginTop: 8,
    marginBottom: 40,
  },
  button: {
    backgroundColor: '#1f7a4d',
    paddingVertical: 14,
    paddingHorizontal: 32,
    borderRadius: 12,
  },
  buttonPressed: {
    opacity: 0.8,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  buttonText: {
    color: '#fff',
    fontSize: 18,
    fontWeight: '600',
  },
  deniedTitle: {
    fontSize: 24,
    fontWeight: '700',
    color: '#111',
    marginBottom: 12,
  },
  deniedBody: {
    fontSize: 16,
    color: '#555',
    textAlign: 'center',
    marginBottom: 32,
  },
  linkButton: {
    marginTop: 16,
    padding: 8,
  },
  linkText: {
    fontSize: 16,
    color: '#1f7a4d',
  },
  homeBanner: {
    position: 'absolute',
    bottom: 48,
    left: 16,
    right: 16,
  },
  cameraContainer: {
    flex: 1,
    backgroundColor: '#000',
  },
  cameraTopBar: {
    position: 'absolute',
    top: 60,
    left: 16,
    right: 16,
    alignItems: 'center',
  },
  topBarSpacing: {
    marginTop: 8,
  },
  cameraStatusText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
    backgroundColor: 'rgba(0,0,0,0.5)',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 8,
    overflow: 'hidden',
    textAlign: 'center',
  },
  settingsText: {
    color: '#fff',
    fontSize: 13,
    backgroundColor: 'rgba(0,0,0,0.45)',
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: 6,
    overflow: 'hidden',
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
  recIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.5)',
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 8,
  },
  recDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: '#ff3b30',
    marginRight: 8,
  },
  recText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  cameraBottomBar: {
    position: 'absolute',
    bottom: 40,
    left: 16,
    right: 16,
    alignItems: 'center',
  },
  recordButton: {
    backgroundColor: '#d70015',
    minWidth: 220,
    alignItems: 'center',
  },
  bufferButton: {
    backgroundColor: '#0a5fb4',
    minWidth: 220,
    alignItems: 'center',
    marginBottom: 10,
  },
  bufferPanel: {
    marginTop: 8,
    alignSelf: 'stretch',
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderRadius: 8,
    paddingVertical: 6,
    paddingHorizontal: 10,
  },
  replayButton: {
    backgroundColor: '#e07a00',
    minWidth: 220,
    alignItems: 'center',
    marginBottom: 10,
  },
  savedToast: {
    position: 'absolute',
    top: '42%',
    alignSelf: 'center',
    backgroundColor: 'rgba(31,122,77,0.95)',
    paddingVertical: 16,
    paddingHorizontal: 28,
    borderRadius: 16,
  },
  savedToastText: {
    color: '#fff',
    fontSize: 26,
    fontWeight: '800',
  },
  pressLog: {
    fontSize: 11,
  },
  buttonFlash: {
    backgroundColor: 'rgba(224,122,0,0.9)',
    fontWeight: '700',
  },
  lensRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 8,
  },
  lensChip: {
    width: 44,
    height: 44,
    borderRadius: 22,
    marginHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  lensChipSelected: {
    backgroundColor: 'rgba(0,0,0,0.75)',
    borderWidth: 1,
    borderColor: '#ffd60a',
  },
  lensChipBlocked: {
    opacity: 0.45,
  },
  lensText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '700',
  },
  lensTextSelected: {
    color: '#ffd60a',
  },
  lensNote: {
    color: '#fff',
    fontSize: 12,
    marginLeft: 6,
  },
  replayRow: {
    flexDirection: 'row',
    alignSelf: 'stretch',
    marginBottom: 10,
  },
  replayRowButton: {
    flex: 1,
    minWidth: 0,
    marginBottom: 0,
    marginHorizontal: 4,
    paddingHorizontal: 8,
  },
  instantButton: {
    backgroundColor: '#5b3cc4',
    alignItems: 'center',
  },
  durationRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    marginBottom: 10,
  },
  durationChip: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    marginHorizontal: 3,
    marginVertical: 3,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.6)',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  durationChipSelected: {
    backgroundColor: '#fff',
    borderColor: '#fff',
  },
  durationText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  durationTextSelected: {
    color: '#111',
  },
  bannerInfo: {
    backgroundColor: 'rgba(40,40,40,0.9)',
  },
  bufferPanelWarning: {
    backgroundColor: 'rgba(160,100,0,0.85)',
  },
  bufferPanelError: {
    backgroundColor: 'rgba(179,38,30,0.8)',
  },
  bufferText: {
    color: '#fff',
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  bufferTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  cameraLinks: {
    flexDirection: 'row',
    justifyContent: 'center',
  },
  closeCameraButton: {
    marginTop: 12,
    paddingVertical: 10,
    paddingHorizontal: 24,
  },
  closeCameraText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  banner: {
    alignSelf: 'stretch',
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginBottom: 12,
  },
  bannerSuccess: {
    backgroundColor: 'rgba(31,122,77,0.92)',
  },
  bannerError: {
    backgroundColor: 'rgba(179,38,30,0.92)',
  },
  bannerText: {
    color: '#fff',
    fontSize: 14,
  },
});
