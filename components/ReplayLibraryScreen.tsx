import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, FlatList, Image, Linking, Pressable, Share, StyleSheet, Text, View } from 'react-native';

import {
  type LibraryPermission,
  type LibraryReplay,
  type PreparedLibraryReplay,
  getLibraryPermission,
  getLibraryThumbnail,
  listLibrary,
  prepareLibraryReplay,
  releaseLibraryReplay,
  removeLibraryReplay,
  renameLibraryReplay,
  requestLibraryPermission,
} from '../modules/tripod-camera';
import { InstantReplayViewer } from './InstantReplayViewer';

type Props = {
  onClose: () => void;
  /** Shown as a reminder when the library is opened over the running camera. */
  cameraRunning?: boolean;
};

type Open = { replay: LibraryReplay; prepared: PreparedLibraryReplay };

/**
 * My Replays: Tripod's saved replays (from its own index; the rest of the Photos library is never
 * listed). Rendered as an overlay over the camera screen, so capture and the buffer keep running.
 * Photos read access is requested here, the first time the library is opened.
 */
export function ReplayLibraryScreen({ onClose, cameraRunning }: Props) {
  const [permission, setPermission] = useState<LibraryPermission | null>(null);
  const [replays, setReplays] = useState<LibraryReplay[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const load = useCallback(async () => {
    try {
      let status = await getLibraryPermission();
      if (status === 'notDetermined') status = await requestLibraryPermission();
      const list = await listLibrary();
      if (!mounted.current) return;
      setPermission(status);
      setReplays(list);
      setError(null);
    } catch (e) {
      if (mounted.current) setError(message(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  /** Gets a local file for the replay (copied from Photos if needed). One at a time. */
  const prepare = async (replay: LibraryReplay): Promise<PreparedLibraryReplay | null> => {
    if (busyId) return null;
    if (replay.availability === 'missing') {
      Alert.alert(
        'Video not found',
        'This replay is no longer in Photos (it was deleted, or isn\'t included in the photos Tripod may access). You can remove it from My Replays.',
        [
          { text: 'Keep', style: 'cancel' },
          { text: 'Remove from Library', style: 'destructive', onPress: () => void remove(replay, true) },
        ],
      );
      return null;
    }
    setBusyId(replay.id);
    try {
      return await prepareLibraryReplay(replay.id);
    } catch (e) {
      Alert.alert('Can\'t open replay', message(e));
      return null;
    } finally {
      if (mounted.current) setBusyId(null);
    }
  };

  const onPlay = async (replay: LibraryReplay) => {
    const prepared = await prepare(replay);
    if (!prepared) return;
    if (!mounted.current) {
      void releaseLibraryReplay(replay.id);
      return;
    }
    setOpen({ replay, prepared });
  };

  const closeViewer = () => {
    const current = open;
    setOpen(null);
    if (current) void releaseLibraryReplay(current.replay.id);
  };

  const shareFile = async (replay: LibraryReplay, uri: string) => {
    try {
      await Share.share({ url: uri, title: titleOf(replay) });
    } catch (e) {
      Alert.alert('Can\'t share', message(e));
    }
  };

  const onShare = async (replay: LibraryReplay) => {
    const prepared = await prepare(replay);
    if (!prepared) return;
    await shareFile(replay, prepared.uri);
    // Not being watched: the temporary copy is no longer needed.
    if (open?.replay.id !== replay.id) void releaseLibraryReplay(replay.id);
  };

  const onRename = (replay: LibraryReplay) => {
    Alert.prompt(
      'Rename replay',
      'Only the name in My Replays changes; the video in Photos stays the same. Leave empty to use the date.',
      async (text) => {
        try {
          const updated = await renameLibraryReplay(replay.id, text ?? '');
          setReplays((list) =>
            list?.map((item) => (item.id === replay.id ? { ...item, displayName: updated.displayName } : item)) ?? list,
          );
        } catch (e) {
          Alert.alert('Can\'t rename', message(e));
        }
      },
      'plain-text',
      replay.displayName ?? '',
    );
  };

  const remove = async (replay: LibraryReplay, confirmed = false) => {
    if (!confirmed) {
      const keepsVideo = replay.inPhotos && !replay.hasLocalCopy;
      Alert.alert(
        'Remove from Library?',
        keepsVideo
          ? 'The replay disappears from My Replays. The video stays in your Photos library.'
          : 'This replay isn\'t in Photos, so removing it from My Replays also deletes its only copy.',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Remove from Library', style: 'destructive', onPress: () => void remove(replay, true) },
        ],
      );
      return;
    }
    try {
      await removeLibraryReplay(replay.id);
      setReplays((list) => list?.filter((item) => item.id !== replay.id) ?? list);
    } catch (e) {
      Alert.alert('Can\'t remove', message(e));
    }
  };

  const needsAccess = permission === 'denied' || permission === 'restricted';

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.title}>My Replays</Text>
        <Pressable accessibilityRole="button" onPress={onClose} style={styles.headerButton}>
          <Text style={styles.headerButtonText}>{cameraRunning ? 'Back to Camera' : 'Done'}</Text>
        </Pressable>
      </View>
      {cameraRunning && <Text style={styles.recording}>● The camera keeps recording while you browse.</Text>}
      {needsAccess && (
        <Pressable accessibilityRole="button" onPress={() => void Linking.openSettings()} style={styles.notice}>
          <Text style={styles.noticeText}>
            Tripod can't read Photos, so replays saved there can't be played or shared. Tap to open Settings → Tripod →
            Photos and choose Limited Access (enough) or Full Access, then pull down to refresh.
          </Text>
        </Pressable>
      )}
      {error && <Text style={styles.error}>{error}</Text>}

      <FlatList
        data={replays ?? []}
        keyExtractor={(item) => item.id}
        refreshing={refreshing}
        onRefresh={onRefresh}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <Text style={styles.empty}>
            {replays == null
              ? 'Loading…'
              : 'No saved replays yet. Use "Save Last …" on the camera screen, or Save to Photos in Instant Replay.'}
          </Text>
        }
        renderItem={({ item }) => (
          <ReplayRow
            replay={item}
            busy={busyId === item.id}
            onPlay={() => void onPlay(item)}
            onShare={() => void onShare(item)}
            onRename={() => onRename(item)}
            onRemove={() => void remove(item)}
          />
        )}
      />

      {open && (
        <InstantReplayViewer
          key={open.prepared.uri}
          mode="library"
          title={titleOf(open.replay)}
          clip={{
            uri: open.prepared.uri,
            durationSeconds: open.prepared.durationSeconds,
            frameRate: open.prepared.frameRate,
            width: open.prepared.width,
            height: open.prepared.height,
          }}
          onShare={() => void shareFile(open.replay, open.prepared.uri)}
          onClose={closeViewer}
        />
      )}
    </View>
  );
}

function ReplayRow({
  replay,
  busy,
  onPlay,
  onShare,
  onRename,
  onRemove,
}: {
  replay: LibraryReplay;
  busy: boolean;
  onPlay: () => void;
  onShare: () => void;
  onRename: () => void;
  onRemove: () => void;
}) {
  const [thumbnail, setThumbnail] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (replay.availability === 'local' || replay.availability === 'photos') {
      getLibraryThumbnail(replay.id)
        .then((uri) => {
          if (active) setThumbnail(uri);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [replay.id, replay.availability]);

  const badge = badgeFor(replay);
  return (
    <View style={styles.row}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Play ${titleOf(replay)}`} onPress={onPlay} style={styles.rowMain}>
        <View style={styles.thumb}>
          {thumbnail ? <Image source={{ uri: thumbnail }} style={styles.thumbImage} /> : <Text style={styles.thumbIcon}>▶</Text>}
        </View>
        <View style={styles.rowText}>
          <Text style={styles.rowTitle} numberOfLines={1}>
            {titleOf(replay)}
          </Text>
          <Text style={styles.rowDetail}>
            {replay.displayName ? `${formatDate(replay.createdAt)} · ` : ''}
            {formatDuration(replay.durationSeconds)}
          </Text>
          {badge && <Text style={[styles.badge, badge.warning && styles.badgeWarning]}>{badge.text}</Text>}
          {busy && <Text style={styles.rowDetail}>Loading from Photos…</Text>}
        </View>
      </Pressable>
      <View style={styles.actions}>
        <RowAction label="Share" onPress={onShare} />
        <RowAction label="Rename" onPress={onRename} />
        <RowAction label="Remove from Library" onPress={onRemove} destructive />
      </View>
    </View>
  );
}

function RowAction({ label, onPress, destructive }: { label: string; onPress: () => void; destructive?: boolean }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.action, pressed && styles.pressed]}>
      <Text style={[styles.actionText, destructive && styles.actionDestructive]}>{label}</Text>
    </Pressable>
  );
}

function badgeFor(replay: LibraryReplay): { text: string; warning: boolean } | null {
  switch (replay.availability) {
    case 'local':
      return replay.inPhotos ? null : { text: 'Not in Photos yet (stored in Tripod only)', warning: true };
    case 'needsPermission':
      return { text: 'In Photos · Tripod needs Photos access to play it', warning: true };
    case 'missing':
      return { text: 'Missing from Photos', warning: true };
    default:
      return null;
  }
}

function titleOf(replay: LibraryReplay): string {
  return replay.displayName ?? formatDate(replay.createdAt);
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Replay';
  return `${date.toLocaleDateString()} ${date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const styles = StyleSheet.create({
  screen: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#111',
    paddingTop: 56,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  title: {
    color: '#fff',
    fontSize: 26,
    fontWeight: '700',
  },
  headerButton: {
    paddingVertical: 8,
    paddingHorizontal: 4,
  },
  headerButtonText: {
    color: '#4da3ff',
    fontSize: 16,
    fontWeight: '600',
  },
  recording: {
    color: '#ff6b60',
    fontSize: 12,
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  notice: {
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(160,100,0,0.85)',
  },
  noticeText: {
    color: '#fff',
    fontSize: 13,
  },
  error: {
    color: '#ff8a80',
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingBottom: 40,
  },
  empty: {
    color: '#aaa',
    textAlign: 'center',
    marginTop: 48,
    paddingHorizontal: 24,
  },
  row: {
    backgroundColor: '#1d1d1f',
    borderRadius: 12,
    padding: 10,
    marginBottom: 10,
  },
  rowMain: {
    flexDirection: 'row',
  },
  thumb: {
    width: 54,
    height: 96,
    borderRadius: 6,
    backgroundColor: '#333',
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbImage: {
    width: 54,
    height: 96,
  },
  thumbIcon: {
    color: '#aaa',
    fontSize: 20,
  },
  rowText: {
    flex: 1,
    marginLeft: 12,
    justifyContent: 'center',
  },
  rowTitle: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  rowDetail: {
    color: '#aaa',
    fontSize: 13,
    marginTop: 2,
    fontVariant: ['tabular-nums'],
  },
  badge: {
    color: '#aaa',
    fontSize: 12,
    marginTop: 4,
  },
  badgeWarning: {
    color: '#ffb74d',
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 8,
  },
  action: {
    paddingVertical: 6,
    paddingHorizontal: 10,
  },
  actionText: {
    color: '#4da3ff',
    fontSize: 14,
    fontWeight: '600',
  },
  actionDestructive: {
    color: '#ff6b60',
  },
  pressed: {
    opacity: 0.6,
  },
});
