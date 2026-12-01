import Foundation
import GameController
import os

/**
 Turns a hardware capture-button press (AVCaptureEventInteraction on the camera view) into the
 existing Save Replay. No separate export path: it calls `ReplaySaver.save`, which reads the
 replay endpoint from the capture clock as its first step, right after the press arrives.
 Duplicate presses are filtered by `PressDebouncer` (one save per press; repeats ignored).

 Source of a press: AVCaptureEvent has no source/device field, so no public API says whether a
 press came from the iPhone's own button or a Bluetooth remote. For diagnosis only, each press is
 logged with two hints: how long the button was held (from .began to .ended), and whether a
 keyboard-type accessory is connected (GCKeyboard; many Bluetooth clickers appear as one). These
 are hints, not attribution.

 Events to JavaScript (`onHardwareReplay`):
 { stage: "pressed" | "ignored" | "released" | "savingToPhotos" | "saved" | "failed", id, button, ... }
 */
final class HardwareReplayTrigger: @unchecked Sendable {
  static let shared = HardwareReplayTrigger()

  private static let log = Logger(subsystem: "com.zenxol.tripod", category: "hardware-button")
  private static let maxLogEntries = 30

  private let lock = NSLock()
  private var debouncer = PressDebouncer()
  private var eventHandler: (([String: Any]) -> Void)?
  private var nextId = 1
  /// Per button: the id and uptime of the press that is currently down.
  private var openPresses: [String: (id: Int, began: Double, accepted: Bool)] = [:]
  /// Recent presses for diagnostics (newest last).
  private var recent: [[String: Any]] = []

  func setEventHandler(_ handler: (([String: Any]) -> Void)?) {
    lock.lock()
    eventHandler = handler
    lock.unlock()
  }

  /// Recent hardware presses, newest first: button, accepted, press duration, accessory hint.
  func recentPresses() -> [[String: Any]] {
    lock.lock()
    defer { lock.unlock() }
    return recent.reversed()
  }

  /// A capture button went down (main thread). `button` is "primary" or "secondary" (which
  /// physical button maps to which isn't documented; both trigger). `seconds` is the replay
  /// length chosen in the UI.
  func press(button: String, seconds: Double) {
    let now = ProcessInfo.processInfo.systemUptime
    let keyboardAccessory = Self.keyboardAccessoryConnected()
    lock.lock()
    let accepted = debouncer.accept(at: now)
    let id = nextId
    nextId += 1
    openPresses[button] = (id, now, accepted)
    lock.unlock()

    let base: [String: Any] = [
      "id": id, "button": button, "seconds": seconds, "keyboardAccessoryConnected": keyboardAccessory,
    ]
    guard accepted else {
      Self.log.info("Press \(id) (\(button, privacy: .public)) ignored: within \(PressDebouncer.defaultCooldown) s of the last accepted press")
      emit(base.merging(["stage": "ignored", "reason": "repeat"]) { _, new in new })
      return
    }

    // "pressed" first so the UI sees events in order (a save can fail synchronously); emitting
    // only queues a message, so the endpoint below is still taken microseconds after the press.
    emit(base.merging(["stage": "pressed"]) { _, new in new })
    ReplaySaver.shared.save(
      seconds: seconds,
      progress: { [weak self] stage in
        self?.emit(base.merging(["stage": stage]) { _, new in new })
      },
      completion: { [weak self] result in
        switch result {
        case .success(let info):
          var event = info.merging(base) { _, new in new }
          event["stage"] = "saved"
          Self.log.info("Press \(id): saved \(info["fileName"] as? String ?? "?", privacy: .public), Photos \(info["savedToPhotos"] as? Bool ?? false), library \(info["inLibrary"] as? Bool ?? false)")
          self?.emit(event)
        case .failure(let error):
          Self.log.error("Press \(id): save failed: \(error.code, privacy: .public) \(error.message, privacy: .public)")
          self?.emit(base.merging(["stage": "failed", "code": error.code, "message": error.message]) { _, new in new })
        }
      })
    Self.log.info("Press \(id) (\(button, privacy: .public)): saving the last \(Int(seconds)) s; keyboard-type accessory connected: \(keyboardAccessory)")
  }

  /// The button came back up (or the event was cancelled). Logs how long it was held.
  func release(button: String, cancelled: Bool) {
    let now = ProcessInfo.processInfo.systemUptime
    lock.lock()
    let open = openPresses.removeValue(forKey: button)
    lock.unlock()
    guard let open else { return }

    let durationMs = ((now - open.began) * 1000).rounded()
    let keyboardAccessory = Self.keyboardAccessoryConnected()
    Self.log.info("Press \(open.id) (\(button, privacy: .public)) \(cancelled ? "cancelled" : "released", privacy: .public) after \(durationMs) ms; accepted \(open.accepted); keyboard-type accessory connected: \(keyboardAccessory)")
    let entry: [String: Any] = [
      "id": open.id,
      "button": button,
      "accepted": open.accepted,
      "durationMs": durationMs,
      "cancelled": cancelled,
      "keyboardAccessoryConnected": keyboardAccessory,
      "at": ISO8601DateFormatter().string(from: Date()),
    ]
    lock.lock()
    recent.append(entry)
    if recent.count > Self.maxLogEntries {
      recent.removeFirst(recent.count - Self.maxLogEntries)
    }
    lock.unlock()
    emit(entry.merging(["stage": "released"]) { _, new in new })
  }

  /// A keyboard-class accessory is connected. Many Bluetooth clickers present themselves as one,
  /// but some present only as media/consumer controls, so "false" doesn't rule a clicker out.
  private static func keyboardAccessoryConnected() -> Bool {
    GCKeyboard.coalesced != nil
  }

  private func emit(_ event: [String: Any]) {
    lock.lock()
    let handler = eventHandler
    lock.unlock()
    handler?(event)
  }
}
