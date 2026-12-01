import { useEvent, useEventListener } from 'expo';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useEffect, useRef, useState } from 'react';
import {
  type GestureResponderEvent,
  type LayoutChangeEvent,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';

import {
  type InstantReplayClip,
  type InstantReplaySaveResult,
  saveInstantReplay,
} from '../modules/tripod-camera';

const SPEEDS = [0.25, 0.5, 1] as const;
type Speed = (typeof SPEEDS)[number];

type SaveState =
  | { kind: 'idle' }
  | { kind: 'exporting' }
  | { kind: 'savingToPhotos' }
  | { kind: 'saved'; result: InstantReplaySaveResult }
  | { kind: 'error'; message: string; openSettings: boolean };

/** What the viewer plays. Instant clips also carry the temporary file name used by Save to Photos. */
export type ViewerClip = Pick<InstantReplayClip, 'uri' | 'durationSeconds' | 'frameRate'> & {
  note?: string;
  /** Displayed size (after the file's rotation), used to frame landscape clips. */
  width?: number;
  height?: number;
};

type Props =
  | {
      /** Instant Replay over the live camera: Save to Photos and Return to Live. */
      mode?: 'instant';
      clip: InstantReplayClip;
      /** Return to Live. The parent unmounts the viewer and discards the clip. */
      onClose: () => void;
    }
  | {
      /** A saved replay from My Replays: Share and Close (it is already in Photos). */
      mode: 'library';
      clip: ViewerClip;
      title: string;
      onShare: () => void;
      onClose: () => void;
    };

/**
 * Plays a fixed Instant Replay clip over the live camera screen. The camera view stays mounted
 * underneath and the native capture/buffer keep running; this only plays a finished file.
 *
 * Frame stepping moves the playhead by one frame interval (1 / clip frame rate) with an exact
 * (zero-tolerance) seek. That lands on the neighbouring frame when frames are evenly spaced,
 * which capture at a locked frame rate normally gives, but it is not a decoder-level step.
 */
export function InstantReplayViewer(props: Props) {
  const { clip, onClose } = props;
  const isLibrary = props.mode === 'library';
  const player = useVideoPlayer(clip.uri, (p) => {
    p.muted = true; // the buffer records video only
    p.audioMixingMode = 'mixWithOthers';
    p.loop = false;
    p.timeUpdateEventInterval = 1 / 30;
    p.play();
  });

  const { status, error } = useEvent(player, 'statusChange', { status: player.status });
  const { isPlaying } = useEvent(player, 'playingChange', { isPlaying: player.playing });
  const [currentTime, setCurrentTime] = useState(0);
  const [loadedDuration, setLoadedDuration] = useState(0);
  const [speed, setSpeed] = useState<Speed>(1);
  const [saveState, setSaveState] = useState<SaveState>({ kind: 'idle' });
  const [fullscreen, setFullscreen] = useState(false);
  const scrubbing = useRef(false);
  const screen = useWindowDimensions();
  const videoWidth = clip.width ?? 0;
  const videoHeight = clip.height ?? 0;
  const isLandscapeClip = videoWidth > 0 && videoHeight > 0 && videoWidth > videoHeight;
  const mounted = useRef(true);

  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const duration = loadedDuration > 0 ? loadedDuration : clip.durationSeconds;
  const fps = clip.frameRate > 1 ? clip.frameRate : 60;
  const frameSeconds = 1 / fps;
  const ready = status === 'readyToPlay';

  useEventListener(player, 'timeUpdate', ({ currentTime: time }) => {
    if (!scrubbing.current) setCurrentTime(time);
  });
  useEventListener(player, 'sourceLoad', ({ duration: loaded }) => setLoadedDuration(loaded));
  useEventListener(player, 'playToEnd', () => setCurrentTime(duration));

  const seekTo = (seconds: number) => {
    const target = Math.min(Math.max(seconds, 0), Math.max(duration - frameSeconds / 2, 0));
    player.currentTime = target;
    setCurrentTime(target);
  };

  const onPlayPause = () => {
    if (isPlaying) {
      player.pause();
      return;
    }
    // At the end, Play starts over.
    if (currentTime >= duration - frameSeconds) seekTo(0);
    player.play();
  };

  const onStep = (direction: -1 | 1) => {
    player.pause();
    seekTo(player.currentTime + direction * frameSeconds);
  };

  const onSpeed = (value: Speed) => {
    setSpeed(value);
    player.playbackRate = value;
  };

  const onSave = async () => {
    if (props.mode === 'library') return;
    if (saveState.kind === 'exporting' || saveState.kind === 'savingToPhotos') return;
    setSaveState({ kind: 'exporting' });
    try {
      // Saves this exact clip (not a newer buffer window); a repeat save returns the first result.
      const result = await saveInstantReplay(props.clip.fileName, () => {
        if (mounted.current) setSaveState({ kind: 'savingToPhotos' });
      });
      if (!mounted.current) return;
      if (result.savedToPhotos) {
        setSaveState({ kind: 'saved', result });
      } else {
        setSaveState({
          kind: 'error',
          message: `Saved in Files, but not in Photos: ${result.photosErrorMessage ?? 'unknown error'}`,
          openSettings: result.photosErrorCode === 'ERR_PHOTOS_DENIED',
        });
      }
    } catch (e) {
      if (mounted.current) {
        setSaveState({ kind: 'error', message: e instanceof Error ? e.message : String(e), openSettings: false });
      }
    }
  };

  // Scrubbing: pause while dragging (smoother on iOS), resume afterwards if it was playing.
  const wasPlaying = useRef(false);
  const onScrubStart = () => {
    scrubbing.current = true;
    wasPlaying.current = player.playing;
    player.pause();
    player.scrubbingModeOptions = { scrubbingModeEnabled: true };
  };
  const onScrubEnd = () => {
    scrubbing.current = false;
    player.scrubbingModeOptions = { scrubbingModeEnabled: false };
    if (wasPlaying.current) player.play();
  };

  return (
    <View style={styles.overlay}>
      <View style={styles.header}>
        <Text style={styles.title} numberOfLines={1}>
          {props.mode === 'library' ? props.title : 'INSTANT REPLAY'}
        </Text>
        {!isLibrary && (
          <View style={styles.liveNote}>
            <View style={styles.liveDot} />
            <Text style={styles.liveText}>Still recording</Text>
          </View>
        )}
      </View>

      <View style={styles.videoArea}>
        {/* Landscape clips: a full-width 16:9 box, letterboxed above and below; never stretched
            or cropped. Portrait clips fill the area with "contain". */}
        {!fullscreen && (
          <View
            style={
              isLandscapeClip ? [styles.landscapeBox, { aspectRatio: videoWidth / videoHeight }] : StyleSheet.absoluteFill
            }
          >
            <VideoView player={player} style={StyleSheet.absoluteFill} nativeControls={false} contentFit="contain" />
          </View>
        )}
        {status === 'loading' && <Text style={styles.centerText}>Loading replay…</Text>}
        {status === 'error' && (
          <Text style={[styles.centerText, styles.errorText]}>
            This replay can't be played: {error?.message ?? 'unknown error'}
          </Text>
        )}
      </View>

      {clip.note ? <Text style={styles.note}>{clip.note}</Text> : null}

      <Timeline
        currentTime={currentTime}
        duration={duration}
        disabled={!ready}
        onSeek={seekTo}
        onScrubStart={onScrubStart}
        onScrubEnd={onScrubEnd}
      />
      <Text style={styles.time}>
        {formatClock(currentTime)} / {formatClock(duration)}
      </Text>

      <View style={styles.row}>
        <ControlButton label="◀ Frame" onPress={() => onStep(-1)} disabled={!ready} />
        <ControlButton label={isPlaying ? 'Pause' : 'Play'} onPress={onPlayPause} disabled={!ready} wide />
        <ControlButton label="Frame ▶" onPress={() => onStep(1)} disabled={!ready} />
      </View>
      <Text style={styles.hint}>Frame buttons step 1/{Math.round(fps)} s; on uneven frame timing a step can land a frame off.</Text>

      <View style={styles.row}>
        {SPEEDS.map((value) => (
          <ControlButton
            key={value}
            label={`${value}×`}
            selected={value === speed}
            onPress={() => onSpeed(value)}
            disabled={!ready}
          />
        ))}
        <ControlButton label="Full Screen" onPress={() => setFullscreen(true)} disabled={!ready} />
      </View>

      {!isLibrary && <SaveStatus state={saveState} />}

      <View style={styles.row}>
        {props.mode === 'library' ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              player.pause();
              props.onShare();
            }}
            style={({ pressed }) => [styles.bigButton, styles.saveButton, pressed && styles.dimmed]}
          >
            <Text style={styles.bigButtonText}>Share</Text>
          </Pressable>
        ) : (
        <Pressable
          accessibilityRole="button"
          onPress={
            saveState.kind === 'error' && saveState.openSettings
              ? () => {
                  void Linking.openSettings();
                  setSaveState({
                    kind: 'error',
                    message: 'After allowing Photos access ("Add Photos Only"), tap Retry Save.',
                    openSettings: false,
                  });
                }
              : onSave
          }
          disabled={saveState.kind === 'exporting' || saveState.kind === 'savingToPhotos' || saveState.kind === 'saved'}
          style={({ pressed }) => [
            styles.bigButton,
            styles.saveButton,
            (pressed || saveState.kind === 'exporting' || saveState.kind === 'savingToPhotos' || saveState.kind === 'saved') &&
              styles.dimmed,
          ]}
        >
          <Text style={styles.bigButtonText}>{saveButtonLabel(saveState)}</Text>
        </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            player.pause();
            onClose();
          }}
          style={({ pressed }) => [styles.bigButton, isLibrary ? styles.closeButton : styles.liveButton, pressed && styles.dimmed]}
        >
          <Text style={styles.bigButtonText}>{isLibrary ? 'Close' : 'Return to Live'}</Text>
        </Pressable>
      </View>

      {fullscreen && (
        <FullscreenPlayer
          player={player}
          landscape={isLandscapeClip}
          screenWidth={screen.width}
          screenHeight={screen.height}
          isPlaying={isPlaying}
          onPlayPause={onPlayPause}
          onExit={() => setFullscreen(false)}
        />
      )}
    </View>
  );
}

/**
 * Full-screen playback without changing the app's orientation (Tripod's interface stays portrait,
 * so nothing is re-laid out and the camera underneath is untouched). A landscape clip is turned
 * 90° to fill the screen: hold the phone sideways to watch it. "Flip" turns it the other way.
 */
function FullscreenPlayer({
  player,
  landscape,
  screenWidth,
  screenHeight,
  isPlaying,
  onPlayPause,
  onExit,
}: {
  player: ReturnType<typeof useVideoPlayer>;
  landscape: boolean;
  screenWidth: number;
  screenHeight: number;
  isPlaying: boolean;
  onPlayPause: () => void;
  onExit: () => void;
}) {
  const [clockwise, setClockwise] = useState(false);
  // The rotated box is as wide as the screen is tall, centred, then turned a quarter turn.
  const frame = landscape
    ? {
        width: screenHeight,
        height: screenWidth,
        left: (screenWidth - screenHeight) / 2,
        top: (screenHeight - screenWidth) / 2,
        transform: [{ rotate: clockwise ? '90deg' : '-90deg' }],
      }
    : { width: screenWidth, height: screenHeight, left: 0, top: 0 };
  return (
    <View style={styles.fullscreen}>
      <View style={[styles.fullscreenFrame, frame]}>
        <VideoView player={player} style={StyleSheet.absoluteFill} nativeControls={false} contentFit="contain" />
        <View style={styles.fullscreenControls}>
          <ControlButton label={isPlaying ? 'Pause' : 'Play'} onPress={onPlayPause} wide />
          {landscape && <ControlButton label="Flip" onPress={() => setClockwise((value) => !value)} />}
          <ControlButton label="Exit Full Screen" onPress={onExit} wide />
        </View>
      </View>
    </View>
  );
}

function saveButtonLabel(state: SaveState): string {
  switch (state.kind) {
    case 'idle':
      return 'Save to Photos';
    case 'exporting':
      return 'Exporting…';
    case 'savingToPhotos':
      return 'Saving to Photos…';
    case 'saved':
      return 'Saved ✓';
    case 'error':
      return state.openSettings ? 'Open Settings' : 'Retry Save';
  }
}

function SaveStatus({ state }: { state: SaveState }) {
  if (state.kind === 'saved') {
    const already = state.result.alreadyInPhotos ? ' (already there)' : '';
    return <Text style={styles.saveOk}>Saved to Photos{already} · {state.result.fileName}</Text>;
  }
  if (state.kind === 'error') {
    return <Text style={styles.saveError}>{state.message}</Text>;
  }
  return null;
}

function Timeline({
  currentTime,
  duration,
  disabled,
  onSeek,
  onScrubStart,
  onScrubEnd,
}: {
  currentTime: number;
  duration: number;
  disabled: boolean;
  onSeek: (seconds: number) => void;
  onScrubStart: () => void;
  onScrubEnd: () => void;
}) {
  const [width, setWidth] = useState(0);
  const fraction = duration > 0 ? Math.min(Math.max(currentTime / duration, 0), 1) : 0;

  const seekFromTouch = (event: GestureResponderEvent) => {
    if (width <= 0 || duration <= 0) return;
    const x = Math.min(Math.max(event.nativeEvent.locationX, 0), width);
    onSeek((x / width) * duration);
  };

  return (
    <View
      style={styles.timeline}
      onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
      accessibilityRole="adjustable"
      accessibilityLabel="Replay position"
      onStartShouldSetResponder={() => !disabled}
      onMoveShouldSetResponder={() => !disabled}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => {
        onScrubStart();
        seekFromTouch(e);
      }}
      onResponderMove={seekFromTouch}
      onResponderRelease={onScrubEnd}
      onResponderTerminate={onScrubEnd}
    >
      {/* Children ignore touches so locationX is always relative to the whole track. */}
      <View style={styles.track} pointerEvents="none">
        <View style={[styles.trackFill, { width: `${fraction * 100}%` }]} />
      </View>
      <View style={[styles.thumb, { left: Math.max(fraction * width - 9, 0) }]} pointerEvents="none" />
    </View>
  );
}

function ControlButton({
  label,
  onPress,
  disabled,
  selected,
  wide,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
  wide?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.control,
        wide && styles.controlWide,
        selected && styles.controlSelected,
        (pressed || disabled) && styles.dimmed,
      ]}
    >
      <Text style={[styles.controlText, selected && styles.controlTextSelected]}>{label}</Text>
    </Pressable>
  );
}

/** m:ss.cc */
function formatClock(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const minutes = Math.floor(safe / 60);
  const rest = safe - minutes * 60;
  return `${minutes}:${rest.toFixed(2).padStart(5, '0')}`;
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#000',
    paddingTop: 56,
    paddingBottom: 32,
    paddingHorizontal: 16,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  title: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 1,
  },
  liveNote: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#ff3b30',
    marginRight: 6,
  },
  liveText: {
    color: '#ccc',
    fontSize: 13,
  },
  videoArea: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#111',
    borderRadius: 8,
    overflow: 'hidden',
  },
  landscapeBox: {
    width: '100%',
    backgroundColor: '#000',
  },
  fullscreen: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#000',
  },
  fullscreenFrame: {
    position: 'absolute',
    backgroundColor: '#000',
  },
  fullscreenControls: {
    position: 'absolute',
    bottom: 12,
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'center',
  },
  centerText: {
    color: '#fff',
    fontSize: 15,
    textAlign: 'center',
    paddingHorizontal: 24,
  },
  errorText: {
    color: '#ff8a80',
  },
  note: {
    color: '#ffd180',
    fontSize: 12,
    marginTop: 6,
    textAlign: 'center',
  },
  timeline: {
    height: 36,
    justifyContent: 'center',
    marginTop: 10,
  },
  track: {
    height: 6,
    borderRadius: 3,
    backgroundColor: 'rgba(255,255,255,0.25)',
    overflow: 'hidden',
  },
  trackFill: {
    height: 6,
    backgroundColor: '#e07a00',
  },
  thumb: {
    position: 'absolute',
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: '#fff',
    top: 9,
  },
  time: {
    color: '#fff',
    fontSize: 14,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
    marginBottom: 8,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginTop: 8,
  },
  control: {
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginHorizontal: 4,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.15)',
    minWidth: 64,
    alignItems: 'center',
  },
  controlWide: {
    minWidth: 110,
  },
  controlSelected: {
    backgroundColor: '#fff',
  },
  controlText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
  controlTextSelected: {
    color: '#111',
  },
  hint: {
    color: '#888',
    fontSize: 11,
    textAlign: 'center',
    marginTop: 4,
  },
  saveOk: {
    color: '#69f0ae',
    fontSize: 13,
    textAlign: 'center',
    marginTop: 10,
  },
  saveError: {
    color: '#ff8a80',
    fontSize: 13,
    textAlign: 'center',
    marginTop: 10,
  },
  bigButton: {
    flex: 1,
    paddingVertical: 14,
    marginHorizontal: 4,
    borderRadius: 12,
    alignItems: 'center',
  },
  saveButton: {
    backgroundColor: '#1f7a4d',
  },
  liveButton: {
    backgroundColor: '#d70015',
  },
  closeButton: {
    backgroundColor: 'rgba(255,255,255,0.2)',
  },
  bigButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700',
  },
  dimmed: {
    opacity: 0.55,
  },
});
