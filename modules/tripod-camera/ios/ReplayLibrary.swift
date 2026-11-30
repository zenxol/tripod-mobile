import AVFoundation
import Foundation
import Photos
import UIKit
import os

/**
 My Replays (Task 6). Photos is the permanent home of saved replays; Tripod keeps only an index
 (`ReplayLibraryIndex`) of the Photos items it created, and deletes its own copy once Photos has
 confirmed a save. It keeps its copy only while Photos doesn't have the video (save failed or denied).

 Reading Photos needs read access (`.readWrite`; "Limit Access" is enough, because items Tripod
 creates stay visible to it). It is requested only when My Replays is opened, never for saving.

 Playback and sharing need a file: the video is copied from Photos into
 `tmp/library-playback/` (`PHAssetResourceManager`, downloading from iCloud if needed) and that
 copy is deleted when the viewer or share sheet is done, and on launch. Thumbnails are cached in
 Library/Caches. Nothing else in the user's library is ever listed or read.
 */
final class ReplayLibrary: @unchecked Sendable {
  static let shared = ReplayLibrary()

  static var indexURL: URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Tripod", isDirectory: true)
      .appendingPathComponent("replay-library.json")
  }

  /// Temporary copies of Photos videos for the viewer and the share sheet.
  static var playbackDirectory: URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("library-playback", isDirectory: true)
  }

  static var thumbnailDirectory: URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Tripod/thumbnails", isDirectory: true)
  }

  private static let log = Logger(subsystem: "com.zenxol.tripod", category: "library")
  private static let isoFormatter = ISO8601DateFormatter()

  let index = ReplayLibraryIndex(url: ReplayLibrary.indexURL)
  private let lock = NSLock()
  private var hasMigrated = false

  private var replaysDirectory: URL { ReplaySaver.replaysDirectory }

  // MARK: - Called by the save pipeline

  /// A replay was exported into Documents/Replays: add it to My Replays.
  func recordExported(fileName: String, createdAt: Date, info: [String: Any]) {
    let entry = ReplayLibraryEntry(
      id: fileName,
      displayName: nil,
      createdAt: createdAt,
      durationSeconds: info["durationSeconds"] as? Double ?? 0,
      width: info["width"] as? Int ?? 0,
      height: info["height"] as? Int ?? 0,
      frameRate: info["frameRate"] as? Double ?? 0,
      photosAssetId: nil,
      hasLocalCopy: true)
    do {
      try index.add(entry)
    } catch {
      Self.log.error("Could not index \(fileName, privacy: .public): \(error.localizedDescription, privacy: .public)")
    }
  }

  /// Photos confirmed the save: remember its identifier and delete Tripod's own copy, so the video
  /// is stored once (in Photos). Without an identifier the local copy is kept.
  func recordInPhotos(fileName: String, assetId: String?) {
    guard let assetId else { return }
    do {
      try index.setPhotosAsset(fileName, assetId)
    } catch {
      // Keep the local copy: without the identifier saved, the library couldn't find the video.
      Self.log.error("Could not record the Photos item for \(fileName, privacy: .public); keeping the app copy")
      return
    }
    removeLocalCopy(fileName)
  }

  // MARK: - Permission

  /// Read access to Photos: "full", "limited", "denied", "restricted" or "notDetermined".
  func permission() -> String {
    Self.describe(PHPhotoLibrary.authorizationStatus(for: .readWrite))
  }

  /// Asks for read access (system prompt the first time only).
  func requestPermission() async -> String {
    let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    guard current == .notDetermined else { return Self.describe(current) }
    return Self.describe(await PHPhotoLibrary.requestAuthorization(for: .readWrite))
  }

  private var canReadPhotos: Bool {
    let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    return status == .authorized || status == .limited
  }

  // MARK: - Listing

  /// Newest first, with where each replay can be played from. Also adds older replays saved
  /// before the library existed, and frees Tripod's copies that Photos is confirmed to hold.
  func list() async -> [[String: Any]] {
    await migrateIfNeeded()
    let entries = index.all()
    let canRead = canReadPhotos
    let existing = canRead ? Self.existingAssetIds(entries.compactMap(\.photosAssetId)) : []

    var result: [[String: Any]] = []
    for var entry in entries {
      let localURL = replaysDirectory.appendingPathComponent(entry.id)
      var localExists = FileManager.default.fileExists(atPath: localURL.path)
      if entry.hasLocalCopy && !localExists {
        // Deleted outside Tripod (e.g. in the Files app).
        try? index.setLocalCopy(entry.id, false)
        entry.hasLocalCopy = false
      }
      let assetExists = entry.photosAssetId.map { existing.contains($0) }
      if ReplayAvailability.shouldDeleteLocalCopy(entry, photosAssetConfirmed: assetExists == true) {
        removeLocalCopy(entry.id)
        entry.hasLocalCopy = false
        localExists = false
      }
      let availability = ReplayAvailability.evaluate(
        entry, localFileExists: localExists, canReadPhotos: canRead, photosAssetExists: assetExists)
      result.append(Self.dictionary(entry, availability: availability))
    }
    return result
  }

  // MARK: - Playback, sharing, thumbnails

  /// A playable file for the viewer or the share sheet: Tripod's own copy if it has one, otherwise
  /// a temporary copy from Photos. Call `release` when done.
  func prepare(_ id: String) async -> Result<[String: Any], ReplayError> {
    guard let entry = index.entry(id) else {
      return .failure(ReplayError(code: "ERR_NOT_IN_LIBRARY", message: "That replay is no longer in My Replays."))
    }
    let localURL = replaysDirectory.appendingPathComponent(id)
    if entry.hasLocalCopy, FileManager.default.fileExists(atPath: localURL.path) {
      return .success(Self.playable(entry, url: localURL))
    }
    guard let assetId = entry.photosAssetId else {
      return .failure(ReplayError(code: "ERR_REPLAY_MISSING", message: "This replay's video can't be found."))
    }
    guard canReadPhotos else {
      return .failure(ReplayError(
        code: "ERR_PHOTOS_READ_DENIED",
        message: "Tripod needs access to Photos to play replays saved there. Allow it in Settings → Tripod → Photos (Limited Access is enough)."))
    }
    guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject else {
      return .failure(ReplayError(
        code: "ERR_PHOTOS_ASSET_MISSING",
        message: "This replay is no longer in Photos (deleted, or not included in Tripod's limited Photos access). You can remove it from My Replays."))
    }
    let resources = PHAssetResource.assetResources(for: asset)
    guard let resource = resources.first(where: { $0.type == .video }) ?? resources.first(where: { $0.type == .fullSizeVideo }) else {
      return .failure(ReplayError(code: "ERR_PHOTOS_ASSET_MISSING", message: "The Photos item has no video."))
    }

    let destination = Self.playbackURL(for: id)
    do {
      try FileManager.default.createDirectory(at: Self.playbackDirectory, withIntermediateDirectories: true)
      try? FileManager.default.removeItem(at: destination)
      try await Self.write(resource, to: destination)
    } catch {
      try? FileManager.default.removeItem(at: destination)
      return .failure(ReplayError(
        code: "ERR_PHOTOS_READ_FAILED",
        message: "The replay couldn't be loaded from Photos (\(error.localizedDescription)). If it's in iCloud, check your connection and try again."))
    }
    return .success(Self.playable(entry, url: destination))
  }

  /// Deletes the temporary Photos copy made by `prepare` (Tripod's own copies are never touched).
  func release(_ id: String) {
    try? FileManager.default.removeItem(at: Self.playbackURL(for: id))
  }

  /// A cached JPEG thumbnail URI, or nil if none can be made (no access, missing video).
  func thumbnail(_ id: String) async -> String? {
    guard let entry = index.entry(id) else { return nil }
    let cached = Self.thumbnailDirectory.appendingPathComponent((id as NSString).deletingPathExtension + ".jpg")
    if FileManager.default.fileExists(atPath: cached.path) {
      return cached.absoluteString
    }

    var image: UIImage?
    let localURL = replaysDirectory.appendingPathComponent(id)
    if entry.hasLocalCopy, FileManager.default.fileExists(atPath: localURL.path) {
      image = await Self.firstFrame(of: localURL)
    } else if let assetId = entry.photosAssetId, canReadPhotos,
              let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject {
      image = await Self.photosThumbnail(asset)
    }
    guard let data = image?.jpegData(compressionQuality: 0.7) else { return nil }
    do {
      try FileManager.default.createDirectory(at: Self.thumbnailDirectory, withIntermediateDirectories: true)
      try data.write(to: cached, options: .atomic)
      return cached.absoluteString
    } catch {
      return nil
    }
  }

  // MARK: - Rename and remove

  func rename(_ id: String, to name: String?) -> Result<[String: Any], ReplayError> {
    do {
      let entry = try index.rename(id, to: name)
      return .success(Self.dictionary(entry, availability: nil))
    } catch {
      return .failure((error as? ReplayError) ?? ReplayError(code: "ERR_LIBRARY_WRITE", message: error.localizedDescription))
    }
  }

  /// Removes the replay from My Replays. The Photos item is never deleted. Tripod's own copy (only
  /// present when Photos doesn't have the video) is deleted with it; the UI warns about that case.
  func remove(_ id: String) -> Result<Void, ReplayError> {
    do {
      guard let removed = try index.remove(id) else {
        return .success(())
      }
      if removed.hasLocalCopy {
        try? FileManager.default.removeItem(at: replaysDirectory.appendingPathComponent(id))
      }
      release(id)
      try? FileManager.default.removeItem(
        at: Self.thumbnailDirectory.appendingPathComponent((id as NSString).deletingPathExtension + ".jpg"))
      Self.log.info("Removed \(id, privacy: .public) from My Replays (Photos item kept)")
      return .success(())
    } catch {
      return .failure((error as? ReplayError) ?? ReplayError(code: "ERR_LIBRARY_WRITE", message: error.localizedDescription))
    }
  }

  // MARK: - Internals

  private func removeLocalCopy(_ fileName: String) {
    do {
      try FileManager.default.removeItem(at: replaysDirectory.appendingPathComponent(fileName))
    } catch CocoaError.fileNoSuchFile {
      // Already gone.
    } catch {
      Self.log.error("Could not delete the app copy of \(fileName, privacy: .public): \(error.localizedDescription, privacy: .public)")
      return
    }
    try? index.setLocalCopy(fileName, false)
    Self.log.info("\(fileName, privacy: .public) is in Photos; app copy deleted")
  }

  /// Indexes replays saved before My Replays existed (files in Documents/Replays), once per launch.
  private func migrateIfNeeded() async {
    lock.lock()
    let done = hasMigrated
    hasMigrated = true
    lock.unlock()
    guard !done else { return }

    let urls = (try? FileManager.default.contentsOfDirectory(
      at: replaysDirectory, includingPropertiesForKeys: [.creationDateKey])) ?? []
    let ledger = PhotosSaveLedger(url: ReplaySaver.photosLedgerURL)
    var candidates: [ReplayLibraryEntry] = []
    for url in urls where url.lastPathComponent.hasPrefix("replay_") && url.pathExtension.lowercased() == "mp4" {
      let id = url.lastPathComponent
      guard index.entry(id) == nil else { continue }
      let created = (try? url.resourceValues(forKeys: [.creationDateKey]))?.creationDate ?? Date()
      let asset = AVURLAsset(url: url)
      let duration = (try? await asset.load(.duration))?.seconds ?? 0
      var width = 0
      var height = 0
      var frameRate: Double = 0
      if let track = (try? await asset.loadTracks(withMediaType: .video))?.first,
         case let (size, transform, rate)? = try? await track.load(.naturalSize, .preferredTransform, .nominalFrameRate) {
        let display = size.applying(transform)
        width = Int(abs(display.width).rounded())
        height = Int(abs(display.height).rounded())
        frameRate = Double(rate)
      }
      candidates.append(ReplayLibraryEntry(
        id: id, displayName: nil, createdAt: created, durationSeconds: duration,
        width: width, height: height, frameRate: frameRate,
        photosAssetId: ledger.entry(for: id)?.localIdentifier, hasLocalCopy: true))
    }
    if let added = try? index.importMissing(candidates), added > 0 {
      Self.log.info("Added \(added) earlier replay(s) to My Replays")
    }
  }

  /// Which of these Photos identifiers still exist and are visible to Tripod (one fetch).
  private static func existingAssetIds(_ ids: [String]) -> Set<String> {
    guard !ids.isEmpty else { return [] }
    var found = Set<String>()
    PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil).enumerateObjects { asset, _, _ in
      found.insert(asset.localIdentifier)
    }
    return found
  }

  private static func write(_ resource: PHAssetResource, to url: URL) async throws {
    let options = PHAssetResourceRequestOptions()
    options.isNetworkAccessAllowed = true // the video may be optimized away to iCloud
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      PHAssetResourceManager.default().writeData(for: resource, toFile: url, options: options) { error in
        if let error {
          continuation.resume(throwing: error)
        } else {
          continuation.resume()
        }
      }
    }
  }

  private static func photosThumbnail(_ asset: PHAsset) async -> UIImage? {
    let options = PHImageRequestOptions()
    options.deliveryMode = .highQualityFormat // one callback, not a degraded one first
    options.resizeMode = .fast
    options.isNetworkAccessAllowed = true
    options.isSynchronous = false
    return await withCheckedContinuation { (continuation: CheckedContinuation<UIImage?, Never>) in
      let once = ResumeOnce()
      PHImageManager.default().requestImage(
        for: asset, targetSize: CGSize(width: 240, height: 426), contentMode: .aspectFill, options: options
      ) { image, info in
        // High-quality mode calls back once; ignore a degraded preview just in case.
        if (info?[PHImageResultIsDegradedKey] as? Bool) == true, image != nil { return }
        if once.claim() {
          continuation.resume(returning: image)
        }
      }
    }
  }

  /// Guards a continuation against being resumed twice.
  private final class ResumeOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var used = false

    func claim() -> Bool {
      lock.lock()
      defer { lock.unlock() }
      if used { return false }
      used = true
      return true
    }
  }

  private static func firstFrame(of url: URL) async -> UIImage? {
    let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 240, height: 426)
    guard let frame = try? await generator.image(at: .zero) else { return nil }
    return UIImage(cgImage: frame.image)
  }

  private static func playbackURL(for id: String) -> URL {
    playbackDirectory.appendingPathComponent(id)
  }

  private static func playable(_ entry: ReplayLibraryEntry, url: URL) -> [String: Any] {
    [
      "id": entry.id,
      "uri": url.absoluteString,
      "durationSeconds": entry.durationSeconds,
      "frameRate": entry.frameRate,
      "width": entry.width,
      "height": entry.height,
    ]
  }

  private static func dictionary(_ entry: ReplayLibraryEntry, availability: ReplayAvailability?) -> [String: Any] {
    var result: [String: Any] = [
      "id": entry.id,
      "createdAt": isoFormatter.string(from: entry.createdAt),
      "durationSeconds": entry.durationSeconds,
      "width": entry.width,
      "height": entry.height,
      "frameRate": entry.frameRate,
      "inPhotos": entry.photosAssetId != nil,
      "hasLocalCopy": entry.hasLocalCopy,
    ]
    if let name = entry.displayName {
      result["displayName"] = name
    }
    if let availability {
      result["availability"] = availability.rawValue
    }
    return result
  }

  private static func describe(_ status: PHAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "full"
    case .limited: return "limited"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "denied"
    }
  }
}
