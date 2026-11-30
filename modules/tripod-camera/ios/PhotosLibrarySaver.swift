import Foundation
import Photos

/**
 The PhotoKit side of "save replay to Photos". Add-only access: Tripod can add videos to the
 library but never sees or reads it (Info.plist: NSPhotoLibraryAddUsageDescription, set in
 app.json). The decisions (eligibility, permission outcomes, duplicates) live in PhotosSaving.swift.
 */
enum PhotosLibrarySaver {
  /// Current add-only permission; shows the system prompt the first time.
  static func authorization() async -> PhotosAuthorization {
    var status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
    if status == .notDetermined {
      status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
    }
    switch status {
    case .authorized, .limited:
      return .authorized
    case .denied:
      return .denied
    case .restricted:
      return .restricted
    case .notDetermined:
      return .notDetermined
    @unknown default:
      return .denied
    }
  }

  /// Adds the video as a new Photos item. Photos copies the file; the app keeps its own copy.
  /// Returns the new item's local identifier. Throws if Photos rejects it.
  static func addVideo(_ fileURL: URL) async throws -> String? {
    let identifier = IdentifierBox()
    try await PHPhotoLibrary.shared().performChanges {
      let request = PHAssetCreationRequest.forAsset()
      let options = PHAssetResourceCreationOptions()
      options.shouldMoveFile = false
      options.originalFilename = fileURL.lastPathComponent
      request.addResource(with: .video, fileURL: fileURL, options: options)
      identifier.value = request.placeholderForCreatedAsset?.localIdentifier
    }
    return identifier.value
  }

  private final class IdentifierBox: @unchecked Sendable {
    var value: String?
  }
}
