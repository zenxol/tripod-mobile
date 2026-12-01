import Foundation

/**
 Lens choice rules (Task 7A), without AVFoundation so they are unit-tested on any machine with a
 Swift compiler (see modules/tripod-camera/tests). CaptureConfiguration maps lenses to physical
 cameras; CameraSessionController performs the switch.
 */

/// A physical rear camera. 0.5× is the ultra-wide camera itself, never digital zoom.
enum CameraLens: String, CaseIterable {
  case ultraWide
  case wide

  static let defaultLens: CameraLens = .wide

  /// How the lens is labelled in the UI.
  var label: String {
    switch self {
    case .ultraWide: return "0.5×"
    case .wide: return "1×"
    }
  }
}

/// What the camera is doing when a switch is requested.
struct LensSwitchConditions: Equatable {
  var isRecording = false
  /// The replay buffer is running (or still finishing its last segment).
  var isBuffering = false
  /// Save Replay / Instant Replay exports queued or running.
  var replayJobsPending = 0
}

enum LensSwitchDecision: Equatable {
  case allowed
  /// Already on that lens; nothing to do.
  case unchanged
  case blocked(code: String, message: String)
}

enum CameraLensPolicy {
  /// Switching reconfigures the capture session, which would cut a recording or the buffer, so it
  /// is only allowed while nothing is being captured or exported.
  static func decide(
    target: CameraLens, current: CameraLens?, available: [CameraLens], conditions: LensSwitchConditions
  ) -> LensSwitchDecision {
    guard available.contains(target) else {
      return .blocked(code: "ERR_LENS_UNAVAILABLE", message: "This iPhone doesn't have a \(target.label) camera.")
    }
    if conditions.isRecording {
      return .blocked(code: "ERR_LENS_BUSY", message: "Stop recording before switching lenses.")
    }
    if conditions.isBuffering {
      return .blocked(
        code: "ERR_LENS_BUSY",
        message: "Stop the replay buffer before switching lenses. Switching restarts the camera and would cut the buffer.")
    }
    if conditions.replayJobsPending > 0 {
      return .blocked(code: "ERR_LENS_BUSY", message: "Wait until the replay has finished saving, then switch lenses.")
    }
    if target == current {
      return .unchanged
    }
    return .allowed
  }

  /// The lens to use at camera start: the saved preference if this iPhone has it, else 1×.
  static func resolve(saved: String?, available: [CameraLens]) -> CameraLens {
    if let saved, let lens = CameraLens(rawValue: saved), available.contains(lens) {
      return lens
    }
    if available.contains(CameraLens.defaultLens) || available.isEmpty {
      return CameraLens.defaultLens
    }
    return available[0]
  }
}

/// The preferred lens, remembered across launches.
final class LensPreferenceStore: @unchecked Sendable {
  static let key = "tripod.preferredLens"

  private let defaults: UserDefaults

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
  }

  var saved: String? {
    defaults.string(forKey: Self.key)
  }

  func save(_ lens: CameraLens) {
    defaults.set(lens.rawValue, forKey: Self.key)
  }
}
