import AVFoundation
import Foundation
import os

/**
 Save Replay: exports the previous X seconds of the rolling buffer as one MP4, while the camera
 and the buffer keep running.

 1. Endpoint: the capture-session clock is read the moment the request arrives (`captureNow`),
    on the same timeline as the frames' presentation timestamps.
 2. The recorder cuts the open segment at the first frame after the endpoint and finalizes it
    (`reserveReplay`); capture continues in a new segment with no gap.
 3. The window [endpoint - X, endpoint) is selected from finalized segments by their real
    timestamps (`ReplayPlanner`) and protected from retention (`SegmentLease`).
 4. Exports run one at a time (`SerialJobQueue`): an AVMutableComposition of the trimmed
    pieces, exported with the passthrough preset (no re-encoding), to
    `tmp/replay-export/<name>.mp4`, verified, then moved to `Documents/Replays/<name>.mp4`
    (`ReplaySaveRunner`). The protection is released afterwards in every case.
 5. The verified replay is added to the Photos library (add-only access) as a copy; the app keeps
    its own file whatever happens. A ledger of added replays prevents duplicates on retry
    (`PhotosSaveCoordinator`). A failed Photos step is reported; `saveToPhotos` retries it.

 Instant Replay uses steps 1–4 with `tmp/instant-replay/instant_*.mp4` as the destination: a fixed,
 self-contained snapshot the viewer plays while recording continues. Saving from the viewer copies
 that exact file into Documents/Replays (once) and then runs step 5. `InstantReplayRegistry` keeps
 the clip until the viewer closes it and no save is still copying it.
 */
final class ReplaySaver: @unchecked Sendable {
  static let shared = ReplaySaver(buffer: CameraSessionController.shared.buffer)

  /// Permanent clips (visible in the Files app under On My iPhone → Tripod → Replays).
  static var replaysDirectory: URL {
    FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Replays", isDirectory: true)
  }

  /// Exports in progress. Emptied on launch, so a crash never leaves a partial clip in Replays.
  static var workDirectory: URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("replay-export", isDirectory: true)
  }

  /// Which replays were already added to Photos (app-private, not visible in the Files app).
  static var photosLedgerURL: URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Tripod", isDirectory: true)
      .appendingPathComponent("photos-saved.json")
  }

  private static let log = Logger(subsystem: "com.zenxol.tripod", category: "replay")
  private static let isoFormatter = ISO8601DateFormatter()

  private let buffer: RollingBufferRecorder
  private let jobs = SerialJobQueue()
  private let photosLedger = PhotosSaveLedger(url: ReplaySaver.photosLedgerURL)

  init(buffer: RollingBufferRecorder) {
    self.buffer = buffer
  }

  /// Exports (Save Replay, Instant Replay, Photos retries) queued or running. Lens switching
  /// waits until this is 0.
  var pendingJobs: Int { jobs.pendingCount }

  /// Saves the previous `seconds` of footage to Documents/Replays, then adds it to Photos.
  /// `progress("savingToPhotos")` is reported once the export is verified. Completes (on a
  /// background thread) with the clip's metadata plus the Photos outcome (`savedToPhotos`,
  /// `photosErrorCode`, `photosErrorMessage`), or a ReplayError if the export itself failed.
  func save(
    seconds: Double,
    progress: @escaping (String) -> Void,
    completion: @escaping (Result<[String: Any], ReplayError>) -> Void
  ) {
    reserve(seconds: seconds, purpose: "Replay") { [self] reserved in
      guard case .success(let (reservation, pressedAt)) = reserved else {
        if case .failure(let error) = reserved { completion(.failure(error)) }
        return
      }
      jobs.enqueue { [self] in
        let exported = await export(reservation, pressedAt: pressedAt, into: Self.replaysDirectory, prefix: "replay")
        guard case .success(var info) = exported, let fileName = info["fileName"] as? String else {
          completion(exported)
          return
        }
        // Only a verified replay in Documents/Replays reaches this point.
        ReplayLibrary.shared.recordExported(fileName: fileName, createdAt: pressedAt, info: info)
        progress("savingToPhotos")
        let photos = await addToPhotos(fileName: fileName)
        info.merge(Self.photosFields(photos)) { _, new in new }
        // Confirmed in My Replays (the index write can fail, e.g. disk full).
        info["inLibrary"] = ReplayLibrary.shared.index.entry(fileName) != nil
        completion(.success(info))
      }
    }
  }

  // MARK: - Instant Replay

  /// Temporary clips for the Instant Replay viewer. App-private, never added to Photos directly,
  /// deleted when the viewer closes them and emptied on launch.
  static var instantDirectory: URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("instant-replay", isDirectory: true)
  }

  private let instantClips = InstantReplayRegistry()

  /// Snapshots the previous `seconds` into a fixed temporary clip for the viewer, using the same
  /// endpoint capture, cut, protection and export as Save Replay. Nothing goes to Photos.
  /// Completes with { uri, fileName, durationSeconds, frameRate, width, height, ... }.
  func prepareInstantReplay(seconds: Double, completion: @escaping (Result<[String: Any], ReplayError>) -> Void) {
    reserve(seconds: seconds, purpose: "Instant replay") { [self] reserved in
      guard case .success(let (reservation, pressedAt)) = reserved else {
        if case .failure(let error) = reserved { completion(.failure(error)) }
        return
      }
      jobs.enqueue { [self] in
        let exported = await export(reservation, pressedAt: pressedAt, into: Self.instantDirectory, prefix: "instant")
        if case .success(let info) = exported, let fileName = info["fileName"] as? String {
          instantClips.register(fileName, pressedAt: pressedAt)
        }
        completion(exported)
      }
    }
  }

  /// Saves exactly the clip shown in the viewer: copies it into Documents/Replays as a permanent
  /// replay (once), then adds that to Photos. A second call returns the first result without
  /// copying or adding again. Completes like `save` (savedToPhotos, photosErrorCode, ...).
  func saveInstantReplay(
    fileName: String,
    progress: @escaping (String) -> Void,
    completion: @escaping (Result<[String: Any], ReplayError>) -> Void
  ) {
    guard Self.isInstantClipName(fileName) else {
      return completion(.failure(ReplayError(code: "ERR_REPLAY_CLOSED", message: "That replay is no longer available.")))
    }
    switch instantClips.beginSave(fileName) {
    case .unknown:
      completion(.failure(ReplayError(code: "ERR_REPLAY_CLOSED", message: "That replay is no longer available.")))
    case .busy:
      completion(.failure(ReplayError(code: "ERR_SAVE_IN_PROGRESS", message: "This replay is already being saved.")))
    case .alreadySaved(let replayName):
      // Already copied: only make sure it is in Photos (the ledger prevents a duplicate).
      jobs.enqueue { [self] in
        progress("savingToPhotos")
        completion(.success(await finishSavedInstant(replayName: replayName, source: fileName, alreadySaved: true)))
      }
    case .start(let pressedAt):
      jobs.enqueue { [self] in
        let copied = await copyInstantToReplays(fileName, pressedAt: pressedAt)
        var replayName: String?
        if case .success(let name) = copied {
          replayName = name
        }
        if instantClips.endSave(fileName, savedReplayName: replayName) {
          // The viewer was closed while copying; the temporary clip is no longer needed.
          try? FileManager.default.removeItem(at: Self.instantDirectory.appendingPathComponent(fileName))
        }
        guard let replayName else {
          if case .failure(let error) = copied { completion(.failure(error)) }
          return
        }
        progress("savingToPhotos")
        completion(.success(await finishSavedInstant(replayName: replayName, source: fileName, alreadySaved: false)))
      }
    }
  }

  /// The viewer closed this clip: delete it now, or as soon as a running save has copied it.
  func discardInstantReplay(fileName: String) {
    guard Self.isInstantClipName(fileName) else { return }
    if instantClips.requestClose(fileName) {
      try? FileManager.default.removeItem(at: Self.instantDirectory.appendingPathComponent(fileName))
      Self.log.info("Instant replay \(fileName, privacy: .public) discarded")
    }
  }

  private static func isInstantClipName(_ fileName: String) -> Bool {
    fileName.hasPrefix("instant_") && !fileName.contains("/") && fileName.hasSuffix(".mp4")
  }

  /// Copies a viewed clip into Documents/Replays under a new `replay_` name (via the work folder
  /// and a rename, so Replays never holds a partial file). Returns the permanent file name.
  private func copyInstantToReplays(_ fileName: String, pressedAt: Date) async -> Result<String, ReplayError> {
    let fileManager = FileManager.default
    let source = Self.instantDirectory.appendingPathComponent(fileName)
    guard fileManager.fileExists(atPath: source.path) else {
      return .failure(ReplayError(code: "ERR_REPLAY_MISSING", message: "The replay file is missing, so it can't be saved."))
    }
    guard let replayName = ReplayFileNaming.makeFileName(date: pressedAt, fileExtension: "mp4", isTaken: { name in
      fileManager.fileExists(atPath: Self.replaysDirectory.appendingPathComponent(name).path)
        || fileManager.fileExists(atPath: Self.workDirectory.appendingPathComponent(name).path)
    }) else {
      return .failure(ReplayError(code: "ERR_FILE", message: "Could not find a free file name for the replay."))
    }
    let temp = Self.workDirectory.appendingPathComponent(replayName)
    let destination = Self.replaysDirectory.appendingPathComponent(replayName)
    do {
      try fileManager.createDirectory(at: Self.workDirectory, withIntermediateDirectories: true)
      try fileManager.createDirectory(at: Self.replaysDirectory, withIntermediateDirectories: true)
      try fileManager.copyItem(at: source, to: temp)
      let sourceSize = (try fileManager.attributesOfItem(atPath: source.path)[.size] as? NSNumber)?.int64Value
      let copySize = (try fileManager.attributesOfItem(atPath: temp.path)[.size] as? NSNumber)?.int64Value
      guard sourceSize != nil, sourceSize == copySize else {
        throw ReplayError(code: "ERR_FILE", message: "The copy is incomplete.")
      }
      try fileManager.moveItem(at: temp, to: destination)
    } catch {
      try? fileManager.removeItem(at: temp)
      let reason = (error as? ReplayError)?.message ?? error.localizedDescription
      return .failure(ReplayError(code: "ERR_SAVE_FAILED", message: "The replay could not be saved: \(reason)"))
    }
    Self.log.info("Instant replay \(fileName, privacy: .public) saved as \(replayName, privacy: .public)")
    if let details = try? await Self.inspect(destination) {
      ReplayLibrary.shared.recordExported(fileName: replayName, createdAt: pressedAt, info: [
        "durationSeconds": details.durationSeconds,
        "width": details.width,
        "height": details.height,
        "frameRate": details.frameRate,
      ])
    }
    return .success(replayName)
  }

  private func finishSavedInstant(replayName: String, source: String, alreadySaved: Bool) async -> [String: Any] {
    var info = Self.photosFields(await addToPhotos(fileName: replayName))
    info["fileName"] = replayName
    info["uri"] = Self.replaysDirectory.appendingPathComponent(replayName).absoluteString
    info["sourceFileName"] = source
    info["alreadySavedReplay"] = alreadySaved
    info["inLibrary"] = ReplayLibrary.shared.index.entry(replayName) != nil
    return info
  }

  // MARK: - Reservation

  /// Reads the endpoint immediately, then cuts, selects and protects the window (see
  /// RollingBufferRecorder.reserveReplay). Completes with the reservation and the press time.
  private func reserve(
    seconds: Double,
    purpose: String,
    completion: @escaping (Result<(RollingBufferRecorder.ReplayReservation, Date), ReplayError>) -> Void
  ) {
    // The endpoint first, before any queue hop.
    let endpoint = buffer.captureNow()
    let pressedAt = Date()

    guard ReplayDurations.allowed.contains(seconds) else {
      return completion(.failure(ReplayError(
        code: "ERR_INVALID_DURATION",
        message: "Replay length must be one of \(ReplayDurations.allowed.map { Int($0) }) seconds.")))
    }
    guard let endpoint else {
      return completion(.failure(ReplayError(
        code: "ERR_BUFFER_NOT_STARTED", message: "Start the replay buffer first.")))
    }

    buffer.reserveReplay(endpoint: endpoint, seconds: seconds) { [self] result in
      switch result {
      case .failure(let error):
        Self.log.error("\(purpose, privacy: .public) not prepared: \(error.code, privacy: .public) \(error.message, privacy: .public)")
        completion(.failure(error))
      case .success(let reservation):
        let plan = reservation.plan
        let ahead = jobs.pendingCount
        Self.log.info("\(purpose, privacy: .public) \(Int(seconds)) s requested: \(plan.duration) s available in \(plan.pieces.count) segment piece(s), \(ahead) export(s) ahead")
        completion(.success((reservation, pressedAt)))
      }
    }
  }

  /// Adds an already saved replay to Photos (retry after a failed or denied Photos step).
  /// Never adds the same replay twice. Completes with { fileName, uri, savedToPhotos, alreadyInPhotos }.
  func saveToPhotos(fileName: String, completion: @escaping (Result<[String: Any], ReplayError>) -> Void) {
    guard !fileName.contains("/"), !fileName.hasPrefix(".") else {
      return completion(.failure(ReplayError(code: "ERR_PHOTOS_NOT_A_REPLAY", message: "Only saved replays can be added to Photos.")))
    }
    jobs.enqueue { [self] in
      switch await addToPhotos(fileName: fileName) {
      case .failure(let error):
        completion(.failure(error))
      case .success(let outcome):
        var info = Self.photosFields(.success(outcome))
        info["fileName"] = fileName
        info["uri"] = Self.replaysDirectory.appendingPathComponent(fileName).absoluteString
        completion(.success(info))
      }
    }
  }

  private func addToPhotos(fileName: String) async -> Result<PhotosSaveOutcome, ReplayError> {
    let fileURL = Self.replaysDirectory.appendingPathComponent(fileName)
    let result = await PhotosSaveCoordinator.save(
      fileURL: fileURL,
      replaysDirectory: Self.replaysDirectory,
      ledger: photosLedger,
      authorize: { await PhotosLibrarySaver.authorization() },
      addVideo: { try await PhotosLibrarySaver.addVideo($0) })
    switch result {
    case .success(let outcome):
      Self.log.info("\(fileName, privacy: .public) \(outcome.alreadySaved ? "was already in" : "added to", privacy: .public) Photos")
      // Photos now holds the video: My Replays points at it and Tripod's own copy goes away.
      if ReplayLibrary.shared.index.entry(fileName) != nil {
        ReplayLibrary.shared.recordInPhotos(fileName: fileName, assetId: outcome.localIdentifier)
      }
    case .failure(let error):
      Self.log.error("\(fileName, privacy: .public) not added to Photos: \(error.code, privacy: .public) \(error.message, privacy: .public)")
    }
    return result
  }

  private static func photosFields(_ result: Result<PhotosSaveOutcome, ReplayError>) -> [String: Any] {
    switch result {
    case .success(let outcome):
      var fields: [String: Any] = ["savedToPhotos": true, "alreadyInPhotos": outcome.alreadySaved]
      if let identifier = outcome.localIdentifier {
        fields["photosAssetId"] = identifier
      }
      return fields
    case .failure(let error):
      return ["savedToPhotos": false, "photosErrorCode": error.code, "photosErrorMessage": error.message]
    }
  }

  // MARK: - Export job (one at a time)

  /// Exports a reservation to `directory/<prefix>_<press time>_<hex>.mp4` (via the work folder),
  /// verifies it, and releases the segment protection.
  private func export(
    _ reservation: RollingBufferRecorder.ReplayReservation, pressedAt: Date, into directory: URL, prefix: String
  ) async -> Result<[String: Any], ReplayError> {
    let plan = reservation.plan
    let fileManager = FileManager.default
    let started = Date()

    guard let fileName = ReplayFileNaming.makeFileName(date: pressedAt, fileExtension: "mp4", prefix: prefix, isTaken: { name in
      fileManager.fileExists(atPath: directory.appendingPathComponent(name).path)
        || fileManager.fileExists(atPath: Self.workDirectory.appendingPathComponent(name).path)
    }) else {
      buffer.releaseSegments(reservation.lease)
      return .failure(ReplayError(code: "ERR_FILE", message: "Could not find a free file name for the replay."))
    }
    let tempURL = Self.workDirectory.appendingPathComponent(fileName)
    let finalURL = directory.appendingPathComponent(fileName)

    var details: ClipDetails?
    var skippedPieces = 0
    let result = await ReplaySaveRunner.run(
      plan: plan,
      tempURL: tempURL,
      finalURL: finalURL,
      export: { plan, url in
        skippedPieces = try await Self.exportComposition(plan, from: RollingBufferRecorder.directory, to: url)
      },
      verify: { url in
        let inspected = try await Self.inspect(url)
        details = inspected
        return inspected.durationSeconds
      },
      release: { [buffer] in
        buffer.releaseSegments(reservation.lease)
      })

    let exportSeconds = Date().timeIntervalSince(started)
    switch result {
    case .failure(let error):
      Self.log.error("Replay export failed after \(exportSeconds) s: \(error.code, privacy: .public) \(error.message, privacy: .public)")
      return .failure(error)
    case .success(let output):
      var notes: [String] = []
      if plan.isShort {
        notes.append("Only \(Self.oneDecimal(plan.duration)) s of the requested \(Int(plan.requestedSeconds)) s was buffered.")
      }
      if plan.missingInside > 0.05 {
        notes.append("Includes a \(Self.oneDecimal(plan.missingInside)) s gap where capture was paused.")
      }
      if skippedPieces > 0 {
        notes.append("\(skippedPieces) buffer segment(s) were missing and skipped.")
      }
      var info: [String: Any] = [
        "uri": output.url.absoluteString,
        "fileName": fileName,
        "durationSeconds": RollingBufferRecorder.round(output.durationSeconds, places: 3),
        "requestedSeconds": plan.requestedSeconds,
        "plannedSeconds": RollingBufferRecorder.round(plan.duration, places: 3),
        "sizeBytes": Double(details?.sizeBytes ?? 0),
        "width": details?.width ?? 0,
        "height": details?.height ?? 0,
        "codec": details?.codec ?? "unknown",
        "frameRate": RollingBufferRecorder.round(details?.frameRate ?? 0, places: 2),
        "pressedAt": Self.isoFormatter.string(from: pressedAt),
        "startedAt": Self.isoFormatter.string(from: reservation.startedAt),
        "endedAt": Self.isoFormatter.string(from: reservation.endedAt),
        "segmentCount": plan.pieces.count,
        "exportSeconds": RollingBufferRecorder.round(exportSeconds, places: 2),
      ]
      if !notes.isEmpty {
        info["note"] = notes.joined(separator: " ")
      }
      Self.log.info("Exported \(fileName, privacy: .public): \(output.durationSeconds) s (planned \(plan.duration) s), export took \(exportSeconds) s")
      return .success(info)
    }
  }

  // MARK: - AVFoundation

  /// Builds a composition of the plan's pieces (back to back) and exports it without
  /// re-encoding. Returns how many pieces had to be skipped because their file was missing.
  private static func exportComposition(_ plan: ReplayPlan, from directory: URL, to url: URL) async throws -> Int {
    let composition = AVMutableComposition()
    guard let track = composition.addMutableTrack(
      withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)
    else {
      throw ReplayError(code: "ERR_EXPORT_FAILED", message: "Could not create the replay video track.")
    }

    var cursor = CMTime.zero
    var transform: CGAffineTransform?
    var skipped = 0
    for piece in plan.pieces {
      let fileURL = directory.appendingPathComponent(piece.fileName)
      guard FileManager.default.fileExists(atPath: fileURL.path) else {
        log.error("Replay: segment file \(piece.fileName, privacy: .public) is missing; skipped")
        skipped += 1
        continue
      }
      let asset = AVURLAsset(url: fileURL)
      guard let source = try await asset.loadTracks(withMediaType: .video).first else {
        log.error("Replay: segment \(piece.fileName, privacy: .public) has no video track; skipped")
        skipped += 1
        continue
      }
      let (range, sourceTransform) = try await source.load(.timeRange, .preferredTransform)
      // The segment file's timeline starts at its first frame (the writer session start), so
      // the piece's offset into the file is its offset from the segment's first timestamp.
      let start = max(range.start + time(piece.fileOffset), range.start)
      let end = min(start + time(piece.duration), range.end)
      guard end > start else { continue }
      try track.insertTimeRange(CMTimeRange(start: start, end: end), of: source, at: cursor)
      cursor = cursor + (end - start)
      if transform == nil {
        transform = sourceTransform
      }
    }
    guard cursor > .zero else {
      throw ReplayError(code: "ERR_NO_FOOTAGE", message: "The buffered footage for this replay is missing.")
    }
    // Portrait, like the buffer segments and recordings.
    track.preferredTransform = transform ?? .identity

    guard let session = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetPassthrough) else {
      throw ReplayError(code: "ERR_EXPORT_FAILED", message: "The replay exporter could not be created.")
    }
    session.shouldOptimizeForNetworkUse = true
    if #available(iOS 18.0, *) {
      try await session.export(to: url, as: .mp4)
    } else {
      session.outputURL = url
      session.outputFileType = .mp4
      await session.export()
      guard session.status == .completed else {
        throw session.error ?? ReplayError(code: "ERR_EXPORT_FAILED", message: "The export did not complete.")
      }
    }
    return skipped
  }

  private struct ClipDetails {
    let durationSeconds: Double
    let width: Int
    let height: Int
    let codec: String
    let sizeBytes: Int64
    /// Average frame rate of the file (used by the viewer's frame stepping).
    let frameRate: Double
  }

  /// Opens the exported file; throws if it can't be read or has no video.
  private static func inspect(_ url: URL) async throws -> ClipDetails {
    let asset = AVURLAsset(url: url)
    let duration = try await asset.load(.duration)
    guard let track = try await asset.loadTracks(withMediaType: .video).first else {
      throw ReplayError(code: "ERR_VERIFY_FAILED", message: "The exported replay has no video.")
    }
    let (naturalSize, transform, formatDescriptions) = try await track.load(
      .naturalSize, .preferredTransform, .formatDescriptions)
    let frameRate = try await track.load(.nominalFrameRate)
    let displaySize = naturalSize.applying(transform)
    let codec = formatDescriptions.first.map {
      CaptureConfiguration.codecName(fourCC: CMFormatDescriptionGetMediaSubType($0))
    } ?? "unknown"
    let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
    let size = (attributes?[.size] as? NSNumber)?.int64Value ?? 0
    return ClipDetails(
      durationSeconds: duration.seconds,
      width: Int(abs(displaySize.width).rounded()),
      height: Int(abs(displaySize.height).rounded()),
      codec: codec,
      sizeBytes: size,
      frameRate: Double(frameRate))
  }

  private static func time(_ seconds: Double) -> CMTime {
    CMTime(seconds: seconds, preferredTimescale: 1_000_000)
  }

  private static func oneDecimal(_ value: Double) -> String {
    String(format: "%.1f", value)
  }
}
