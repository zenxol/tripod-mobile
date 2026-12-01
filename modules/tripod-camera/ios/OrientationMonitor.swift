import CoreMotion
import Foundation

/**
 How the phone is physically held, from gravity (CoreMotion device motion, 5 updates per second).
 Works with the iOS orientation lock on and with Tripod's portrait-only interface, because it
 reads the motion sensors rather than the interface orientation. No permission is needed.
 Runs only while the camera is running.
 */
final class OrientationMonitor: @unchecked Sendable {
  private let motion = CMMotionManager()
  private let queue: OperationQueue = {
    let queue = OperationQueue()
    queue.name = "com.zenxol.tripod.orientation"
    queue.maxConcurrentOperationCount = 1
    return queue
  }()
  private let lock = NSLock()
  private var latest: DeviceOrientation = .portrait
  private var onChange: ((DeviceOrientation) -> Void)?

  /// The most recent orientation (portrait until the first reading).
  var current: DeviceOrientation {
    lock.lock()
    defer { lock.unlock() }
    return latest
  }

  /// Starts updates; `onChange` is called (on a background queue) when the orientation changes.
  func start(onChange: @escaping (DeviceOrientation) -> Void) {
    lock.lock()
    self.onChange = onChange
    lock.unlock()
    guard motion.isDeviceMotionAvailable, !motion.isDeviceMotionActive else { return }
    motion.deviceMotionUpdateInterval = 0.2
    motion.startDeviceMotionUpdates(to: queue) { [weak self] data, _ in
      guard let self, let gravity = data?.gravity else { return }
      self.update(x: gravity.x, y: gravity.y)
    }
  }

  func stop() {
    motion.stopDeviceMotionUpdates()
    lock.lock()
    onChange = nil
    lock.unlock()
  }

  private func update(x: Double, y: Double) {
    lock.lock()
    let previous = latest
    let next = DeviceOrientation.fromGravity(x: x, y: y, previous: previous)
    latest = next
    let callback = next != previous ? onChange : nil
    lock.unlock()
    callback?(next)
  }
}
