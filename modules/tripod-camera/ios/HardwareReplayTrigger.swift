import Foundation
import os

/**
 Turns a hardware capture-button press (AVCaptureEventInteraction on the camera view) into the
 existing Save Replay. No separate export path: it calls `ReplaySaver.save`, which reads the
 replay endpoint from the capture clock as its first step, right after the press arrives.
 Duplicate presses are filtered by `PressDebouncer`.

 Events to JavaScript (`onHardwareReplay`):
 { stage: "pressed" | "ignored" | "savingToPhotos" | "saved" | "failed", id, button, seconds, ... }
 */
final class HardwareReplayTrigger: @unchecked Sendable {
  static let shared = HardwareReplayTrigger()

  private static let log = Logger(subsystem: "com.zenxol.tripod", category: "hardware-button")

  private let lock = NSLock()
  private var debouncer = PressDebouncer()
  private var eventHandler: (([String: Any]) -> Void)?
  private var nextId = 1

  func setEventHandler(_ handler: (([String: Any]) -> Void)?) {
    lock.lock()
    eventHandler = handler
    lock.unlock()
  }

  /// A capture button went down. `button` is "primary" or "secondary" (which physical button maps
  /// to which isn't documented; both trigger). `seconds` is the replay length chosen in the UI.
  func press(button: String, seconds: Double) {
    let now = ProcessInfo.processInfo.systemUptime
    lock.lock()
    let accepted = debouncer.accept(at: now)
    let id = nextId
    nextId += 1
    lock.unlock()

    guard accepted else {
      Self.log.info("Ignored \(button, privacy: .public) press (within \(PressDebouncer.defaultCooldown) s of the last one)")
      emit(["stage": "ignored", "id": id, "button": button, "seconds": seconds, "reason": "repeat"])
      return
    }

    // "pressed" first so the UI sees events in order (a save can fail synchronously); emitting
    // only queues a message, so the endpoint below is still taken microseconds after the press.
    emit(["stage": "pressed", "id": id, "button": button, "seconds": seconds])
    ReplaySaver.shared.save(
      seconds: seconds,
      progress: { [weak self] stage in
        self?.emit(["stage": stage, "id": id, "button": button, "seconds": seconds])
      },
      completion: { [weak self] result in
        switch result {
        case .success(var info):
          info["stage"] = "saved"
          info["id"] = id
          info["button"] = button
          info["seconds"] = seconds
          self?.emit(info)
        case .failure(let error):
          self?.emit([
            "stage": "failed", "id": id, "button": button, "seconds": seconds,
            "code": error.code, "message": error.message,
          ])
        }
      })
    Self.log.info("\(button, privacy: .public) button: saving the last \(Int(seconds)) s")
  }

  private func emit(_ event: [String: Any]) {
    lock.lock()
    let handler = eventHandler
    lock.unlock()
    handler?(event)
  }
}
