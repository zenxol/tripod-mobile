import Foundation

/**
 Pure logic for adding finished replays to the iPhone Photos library: which files may go to
 Photos, permission outcomes, and a persistent record of what was already added so a retry never
 creates a duplicate. No PhotoKit here (that is PhotosLibrarySaver in ReplayExporter.swift), so it
 is unit-tested on any machine with a Swift compiler (see modules/tripod-camera/tests).
 */

/// Photos add-only permission, independent of PhotoKit's enum.
enum PhotosAuthorization: Equatable {
  case authorized
  case denied
  case restricted
  case notDetermined
}

struct PhotosSaveOutcome: Equatable {
  /// Photos' identifier for the new item (nil if Photos didn't report one).
  let localIdentifier: String?
  /// The replay had already been added earlier; nothing new was added.
  let alreadySaved: Bool
}

/// Remembers which replay files were added to Photos, on disk, so that a retry (or a second tap)
/// never adds the same replay twice. With add-only access the app cannot look into the library to
/// check, so this record is the only reliable source.
final class PhotosSaveLedger: @unchecked Sendable {
  struct Entry: Codable, Equatable {
    let localIdentifier: String?
    let savedAt: Date
  }

  private let url: URL
  private let lock = NSLock()
  private var entries: [String: Entry]
  private var inFlight: Set<String> = []

  init(url: URL) {
    self.url = url
    if let data = try? Data(contentsOf: url),
       let decoded = try? JSONDecoder().decode([String: Entry].self, from: data) {
      entries = decoded
    } else {
      entries = [:]
    }
  }

  func entry(for fileName: String) -> Entry? {
    lock.lock()
    defer { lock.unlock() }
    return entries[fileName]
  }

  /// Claims a file for saving. False if a save of the same file is already running.
  func begin(_ fileName: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return inFlight.insert(fileName).inserted
  }

  func end(_ fileName: String) {
    lock.lock()
    inFlight.remove(fileName)
    lock.unlock()
  }

  /// Records a successful add and writes the record to disk atomically.
  func record(_ fileName: String, localIdentifier: String?, at date: Date = Date()) throws {
    lock.lock()
    entries[fileName] = Entry(localIdentifier: localIdentifier, savedAt: date)
    let snapshot = entries
    lock.unlock()
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try JSONEncoder().encode(snapshot).write(to: url, options: .atomic)
  }
}

enum PhotosSaveCoordinator {
  /// Only finished, verified replays may go to Photos: `replay_*.mp4` directly inside the
  /// replays folder. Buffer segments (tmp/rolling-buffer) and partial exports never qualify.
  static func isEligible(_ fileURL: URL, replaysDirectory: URL) -> Bool {
    let name = fileURL.lastPathComponent
    let parent = fileURL.deletingLastPathComponent().standardizedFileURL.path
    return parent == replaysDirectory.standardizedFileURL.path
      && name.hasPrefix("replay_")
      && name.lowercased().hasSuffix(".mp4")
  }

  /// Adds one replay to Photos, at most once.
  /// - `authorize`: current add-only permission, asking the user if it was never asked.
  /// - `addVideo`: adds the file (copying it, the app keeps its own) and returns Photos' identifier.
  /// The source file is never deleted or modified here, whatever the outcome.
  static func save(
    fileURL: URL,
    replaysDirectory: URL,
    ledger: PhotosSaveLedger,
    authorize: () async -> PhotosAuthorization,
    addVideo: (URL) async throws -> String?
  ) async -> Result<PhotosSaveOutcome, ReplayError> {
    let fileName = fileURL.lastPathComponent
    guard isEligible(fileURL, replaysDirectory: replaysDirectory) else {
      return .failure(ReplayError(code: "ERR_PHOTOS_NOT_A_REPLAY", message: "Only saved replays can be added to Photos."))
    }
    if let entry = ledger.entry(for: fileName) {
      return .success(PhotosSaveOutcome(localIdentifier: entry.localIdentifier, alreadySaved: true))
    }
    guard ledger.begin(fileName) else {
      return .failure(ReplayError(code: "ERR_PHOTOS_IN_PROGRESS", message: "This replay is already being added to Photos."))
    }
    defer { ledger.end(fileName) }

    guard FileManager.default.fileExists(atPath: fileURL.path) else {
      return .failure(ReplayError(code: "ERR_REPLAY_MISSING", message: "The replay file no longer exists, so it can't be added to Photos."))
    }

    switch await authorize() {
    case .authorized:
      break
    case .denied, .notDetermined:
      return .failure(ReplayError(
        code: "ERR_PHOTOS_DENIED",
        message: "Tripod isn't allowed to add videos to Photos. In Settings → Tripod → Photos, choose \"Add Photos Only\", then tap to retry. The replay is still saved in Files (On My iPhone → Tripod → Replays)."))
    case .restricted:
      return .failure(ReplayError(
        code: "ERR_PHOTOS_RESTRICTED",
        message: "Adding to Photos is blocked on this iPhone (Screen Time or device management). The replay is still saved in Files (On My iPhone → Tripod → Replays)."))
    }

    let identifier: String?
    do {
      identifier = try await addVideo(fileURL)
    } catch {
      let reason = (error as? ReplayError)?.message ?? error.localizedDescription
      return .failure(ReplayError(
        code: "ERR_PHOTOS_SAVE_FAILED",
        message: "Photos couldn't save the replay (\(reason)). It is still saved in Files (On My iPhone → Tripod → Replays); tap to retry."))
    }

    // Photos has the video now. If the record can't be written, the save still succeeded; only
    // duplicate protection for a later retry is weaker.
    try? ledger.record(fileName, localIdentifier: identifier)
    return .success(PhotosSaveOutcome(localIdentifier: identifier, alreadySaved: false))
  }
}
