import Foundation

/**
 Bookkeeping for Instant Replay clips: temporary, app-private files that the viewer plays.
 Pure logic (no AVFoundation, no file access) so it is unit-tested in modules/tripod-camera/tests.

 Rules:
 - A clip is registered when its export finishes, and deleted when the viewer closes it.
 - Closing while "Save to Photos" is copying it only marks it; it is deleted when that save ends.
 - A clip is saved as a permanent replay at most once: a second save returns the first result,
   and a save while another save of the same clip is running is refused.
 */
final class InstantReplayRegistry: @unchecked Sendable {
  enum SaveStart: Equatable {
    /// Go ahead; the clip was taken at `pressedAt` (used to name the permanent replay).
    case start(pressedAt: Date)
    /// Already saved earlier as this permanent replay file; don't copy it again.
    case alreadySaved(String)
    /// A save of this clip is running right now.
    case busy
    /// Not a known clip (closed, or never prepared).
    case unknown
  }

  private struct Entry {
    let pressedAt: Date
    var savingNow = false
    var closeRequested = false
    var savedReplayName: String?
  }

  private let lock = NSLock()
  private var entries: [String: Entry] = [:]

  var openCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return entries.count
  }

  func isOpen(_ fileName: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return entries[fileName] != nil
  }

  func register(_ fileName: String, pressedAt: Date) {
    lock.lock()
    entries[fileName] = Entry(pressedAt: pressedAt)
    lock.unlock()
  }

  func beginSave(_ fileName: String) -> SaveStart {
    lock.lock()
    defer { lock.unlock() }
    guard var entry = entries[fileName], !entry.closeRequested else { return .unknown }
    if let saved = entry.savedReplayName { return .alreadySaved(saved) }
    if entry.savingNow { return .busy }
    entry.savingNow = true
    entries[fileName] = entry
    return .start(pressedAt: entry.pressedAt)
  }

  /// Ends a save started with `.start`. `savedReplayName` is the permanent file it produced (nil
  /// if the copy failed). Returns true if the temporary clip should be deleted now (it was closed
  /// during the save).
  func endSave(_ fileName: String, savedReplayName: String?) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard var entry = entries[fileName] else { return false }
    entry.savingNow = false
    if let savedReplayName {
      entry.savedReplayName = savedReplayName
    }
    if entry.closeRequested {
      entries[fileName] = nil
      return true
    }
    entries[fileName] = entry
    return false
  }

  /// The viewer is done with the clip. Returns true if it may be deleted now; false if a save is
  /// still copying it (then `endSave` returns true later).
  func requestClose(_ fileName: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard var entry = entries[fileName] else { return true }
    if entry.savingNow {
      entry.closeRequested = true
      entries[fileName] = entry
      return false
    }
    entries[fileName] = nil
    return true
  }
}
