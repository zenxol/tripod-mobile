import Foundation

/**
 Hardware replay button (Task 8A), pure logic: unit-tested in modules/tripod-camera/tests.

 One physical press can arrive as more than one capture event (press/release pairs, key repeat
 while held, a clicker that sends two reports, a double tap). Only the first press in each
 cooldown window triggers a save; the rest are reported as ignored.
 */
struct PressDebouncer {
  /// Presses closer together than this (seconds) count as one.
  static let defaultCooldown: Double = 1.5

  let cooldown: Double
  private(set) var lastAccepted: Double?

  init(cooldown: Double = PressDebouncer.defaultCooldown) {
    self.cooldown = cooldown
  }

  /// `time` is a monotonic clock in seconds (system uptime). Returns true if this press should
  /// trigger a save. Ignored presses don't extend the window, so holding the button can't block
  /// the next real press indefinitely.
  mutating func accept(at time: Double) -> Bool {
    if let last = lastAccepted, time - last < cooldown, time >= last {
      return false
    }
    lastAccepted = time
    return true
  }
}
