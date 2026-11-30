import Foundation

/**
 My Replays: a small persistent index of the replays Tripod saved. Photos holds the videos; this
 index only remembers which Photos items are Tripod's, plus date, length, size and an optional
 display name. Pure logic (no PhotoKit, no AVFoundation), unit-tested in modules/tripod-camera/tests.
 */

struct ReplayLibraryEntry: Codable, Equatable {
  /// The replay's file name when it was exported (`replay_…mp4`); unique and stable.
  let id: String
  /// Optional name chosen by the user. Never written to Photos.
  var displayName: String?
  /// When Save was pressed (the replay's end).
  let createdAt: Date
  let durationSeconds: Double
  let width: Int
  let height: Int
  let frameRate: Double
  /// Photos' local identifier once Photos confirmed the save.
  var photosAssetId: String?
  /// Tripod still has its own copy in Documents/Replays (until Photos has it, or if Photos failed).
  var hasLocalCopy: Bool
}

/// Where a replay can be played from right now.
enum ReplayAvailability: String, Equatable {
  /// Tripod's own copy exists.
  case local
  /// In Photos and readable.
  case photos
  /// In Photos, but Tripod isn't allowed to read Photos.
  case needsPermission
  /// Neither copy can be found (deleted from Photos, or not in a limited Photos selection).
  case missing

  static func evaluate(
    _ entry: ReplayLibraryEntry, localFileExists: Bool, canReadPhotos: Bool, photosAssetExists: Bool?
  ) -> ReplayAvailability {
    if entry.hasLocalCopy && localFileExists { return .local }
    guard entry.photosAssetId != nil else { return .missing }
    guard canReadPhotos else { return .needsPermission }
    return photosAssetExists == true ? .photos : .missing
  }

  /// Tripod's own copy may be deleted only once Photos is confirmed to hold the video.
  static func shouldDeleteLocalCopy(_ entry: ReplayLibraryEntry, photosAssetConfirmed: Bool) -> Bool {
    entry.hasLocalCopy && entry.photosAssetId != nil && photosAssetConfirmed
  }
}

/// Thread-safe, persisted (atomic JSON) list of library entries.
final class ReplayLibraryIndex: @unchecked Sendable {
  static let maxDisplayNameLength = 60

  private let url: URL
  private let lock = NSLock()
  private var entries: [String: ReplayLibraryEntry] = [:]

  /// Loads the index; an unreadable file starts an empty index (the bad file is kept aside as
  /// `<name>.corrupt` rather than overwritten).
  init(url: URL) {
    self.url = url
    guard let data = try? Data(contentsOf: url) else { return }
    if let list = try? Self.decoder.decode([ReplayLibraryEntry].self, from: data) {
      for entry in list {
        entries[entry.id] = entry
      }
    } else {
      let aside = url.appendingPathExtension("corrupt")
      try? FileManager.default.removeItem(at: aside)
      try? FileManager.default.moveItem(at: url, to: aside)
    }
  }

  /// Newest first (ties: name, newest first).
  func all() -> [ReplayLibraryEntry] {
    lock.lock()
    defer { lock.unlock() }
    return entries.values.sorted {
      $0.createdAt != $1.createdAt ? $0.createdAt > $1.createdAt : $0.id > $1.id
    }
  }

  func entry(_ id: String) -> ReplayLibraryEntry? {
    lock.lock()
    defer { lock.unlock() }
    return entries[id]
  }

  /// Adds a new replay. If it is already indexed, its Photos/local state is updated and the
  /// user's display name kept.
  func add(_ entry: ReplayLibraryEntry) throws {
    try mutate { entries in
      var merged = entry
      if let existing = entries[entry.id] {
        merged.displayName = existing.displayName
        merged.photosAssetId = entry.photosAssetId ?? existing.photosAssetId
      }
      entries[entry.id] = merged
    }
  }

  /// Adds entries that aren't indexed yet (migration of older replays). Returns how many were added.
  @discardableResult
  func importMissing(_ candidates: [ReplayLibraryEntry]) throws -> Int {
    var added = 0
    try mutate { entries in
      for candidate in candidates where entries[candidate.id] == nil {
        entries[candidate.id] = candidate
        added += 1
      }
    }
    return added
  }

  func setPhotosAsset(_ id: String, _ assetId: String) throws {
    try mutate { entries in
      entries[id]?.photosAssetId = assetId
    }
  }

  func setLocalCopy(_ id: String, _ exists: Bool) throws {
    try mutate { entries in
      entries[id]?.hasLocalCopy = exists
    }
  }

  /// Sets or clears (empty name) the display name. Returns the updated entry.
  func rename(_ id: String, to name: String?) throws -> ReplayLibraryEntry {
    var updated: ReplayLibraryEntry?
    try mutate { entries in
      guard entries[id] != nil else { return }
      entries[id]?.displayName = Self.normalizeDisplayName(name)
      updated = entries[id]
    }
    guard let updated else {
      throw ReplayError(code: "ERR_NOT_IN_LIBRARY", message: "That replay is no longer in My Replays.")
    }
    return updated
  }

  /// Removes the entry from the index only (the caller decides about files). Returns it.
  @discardableResult
  func remove(_ id: String) throws -> ReplayLibraryEntry? {
    var removed: ReplayLibraryEntry?
    try mutate { entries in
      removed = entries.removeValue(forKey: id)
    }
    return removed
  }

  /// Trimmed, single line, at most `maxDisplayNameLength` characters; empty means "no name".
  static func normalizeDisplayName(_ name: String?) -> String? {
    guard let name else { return nil }
    let oneLine = name.components(separatedBy: .newlines).joined(separator: " ")
    let trimmed = oneLine.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    return String(trimmed.prefix(maxDisplayNameLength))
  }

  // MARK: - Persistence

  private static let encoder: JSONEncoder = {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    encoder.outputFormatting = [.sortedKeys]
    return encoder
  }()

  private static let decoder: JSONDecoder = {
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    return decoder
  }()

  /// Applies a change and writes the whole index atomically. If the write fails, the change is
  /// rolled back so memory and disk never disagree.
  private func mutate(_ change: (inout [String: ReplayLibraryEntry]) -> Void) throws {
    lock.lock()
    defer { lock.unlock() }
    let before = entries
    change(&entries)
    guard entries != before else { return }
    do {
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      let list = entries.values.sorted { $0.id < $1.id }
      try Self.encoder.encode(list).write(to: url, options: .atomic)
    } catch {
      entries = before
      throw ReplayError(code: "ERR_LIBRARY_WRITE", message: "My Replays couldn't be updated: \(error.localizedDescription)")
    }
  }
}
