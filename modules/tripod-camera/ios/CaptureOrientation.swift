import Foundation

/**
 Recording orientation (Task 7B), pure logic: unit-tested in modules/tripod-camera/tests.

 The camera sensor is 16:9 landscape and fixed to the phone, so the shape of the picture depends
 on how the phone is mounted, not on metadata:
 - Phone sideways → the sensor's long side is horizontal → true 16:9 landscape video (full field of
   view, including 0.5×), stored upright with a rotation of 0° or 180°.
 - Phone upright → the sensor's long side is vertical → the scene is tall. Calling that "landscape"
   would only turn the picture on its side, and a 16:9 crop would keep about a third of the
   pixels, so Tripod records it upright as portrait 9:16 and asks the user to turn the phone.

 The rotation is metadata (a track transform or the connection's rotation angle); pixels are never
 rotated or re-encoded. It is fixed when a recording or buffer run starts, so every segment of a
 run has the same orientation and size, whatever the phone does afterwards.
 */
enum DeviceOrientation: String, Equatable {
  /// Upright, top of the phone pointing up.
  case portrait
  case portraitUpsideDown
  /// Sideways, top of the phone pointing left (UIDeviceOrientation.landscapeLeft).
  case landscapeLeft
  /// Sideways, top of the phone pointing right (UIDeviceOrientation.landscapeRight).
  case landscapeRight

  /// Below this share of gravity along the phone's x/y axes (flat on a table), the previous
  /// orientation is kept.
  static let threshold = 0.6

  /// From the gravity vector in device coordinates (x: right edge, y: top edge, units of g).
  /// Returns `previous` when the phone is nearly flat or between two orientations.
  static func fromGravity(x: Double, y: Double, previous: DeviceOrientation) -> DeviceOrientation {
    guard max(abs(x), abs(y)) >= threshold else { return previous }
    if abs(x) > abs(y) {
      // Gravity toward the left edge (x < 0) means the top of the phone points left.
      return x < 0 ? .landscapeLeft : .landscapeRight
    }
    return y < 0 ? .portrait : .portraitUpsideDown
  }

  var isLandscape: Bool { self == .landscapeLeft || self == .landscapeRight }

  /// Rotation (degrees) that makes the back camera's frames upright for this orientation, as used
  /// by AVCaptureConnection.videoRotationAngle (0 = the sensor's native landscape).
  var rotationAngle: Double {
    switch self {
    case .landscapeLeft: return 0
    case .portrait: return 90
    case .landscapeRight: return 180
    case .portraitUpsideDown: return 270
    }
  }

  /// "landscape" or "portrait": the shape of the recorded video.
  var videoShape: String { isLandscape ? "landscape" : "portrait" }

  /// Displayed size of a recording from a sensor format of `width`×`height` (landscape) frames.
  static func displaySize(sensorWidth: Int, sensorHeight: Int, rotationAngle: Double) -> (width: Int, height: Int) {
    let quarterTurns = Int((rotationAngle / 90).rounded()) & 3
    return quarterTurns % 2 == 0 ? (sensorWidth, sensorHeight) : (sensorHeight, sensorWidth)
  }
}
