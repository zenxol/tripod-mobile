import AVFoundation
import AVKit
import ExpoModulesCore
import UIKit

/**
 Live rear-camera preview shown inside React Native.

 Frames go straight from the shared AVCaptureSession to AVCaptureVideoPreviewLayer on the
 GPU; nothing crosses the JavaScript bridge. The view attaches to the session only while it
 is both `active` (prop from JS) and in a window, so unmounting it in JS releases the camera
 (any recording in progress is finished and saved first, by the controller).
 */
final class TripodCameraView: ExpoView {
  let onCameraStateChange = EventDispatcher()

  private let camera = CameraSessionController.shared
  private let clientID = UUID()
  private let previewLayer = AVCaptureVideoPreviewLayer()
  private var isActive = true
  private var isAttached = false

  // Hardware replay button (Task 8A). The interaction is typed as UIInteraction because
  // AVCaptureEventInteraction needs iOS 17.2 and the app supports 16.4.
  private var captureInteraction: UIInteraction?
  private var hardwareReplayEnabled = false
  private var hardwareReplaySeconds: Double = 20

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    backgroundColor = .black

    previewLayer.videoGravity = .resizeAspectFill
    previewLayer.session = camera.session
    layer.addSublayer(previewLayer)
  }

  deinit {
    camera.detach(clientID)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    // Resize without the implicit Core Animation fade.
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    previewLayer.frame = bounds
    CATransaction.commit()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateAttachment()
  }

  func setActive(_ active: Bool) {
    guard active != isActive else { return }
    isActive = active
    updateAttachment()
  }

  /// JS enables the button only while the buffer runs on the live camera screen.
  func setHardwareReplayEnabled(_ enabled: Bool) {
    hardwareReplayEnabled = enabled
    updateCaptureInteraction()
  }

  /// Replay length (seconds) a button press saves: the length selected in the UI.
  func setHardwareReplaySeconds(_ seconds: Double) {
    hardwareReplaySeconds = seconds
  }

  /// Hardware capture buttons (AVCaptureEventInteraction): while enabled, iOS sends the volume
  /// buttons (and possibly accessories; see the README) to Tripod instead of changing the volume.
  /// Disabled, the buttons work normally again.
  private func updateCaptureInteraction() {
    guard #available(iOS 17.2, *) else { return }
    let shouldEnable = hardwareReplayEnabled && isAttached
    if shouldEnable && captureInteraction == nil {
      let interaction = AVCaptureEventInteraction(
        primary: { [weak self] event in
          self?.handleCaptureEvent(event, button: "primary")
        },
        secondary: { [weak self] event in
          self?.handleCaptureEvent(event, button: "secondary")
        })
      addInteraction(interaction)
      captureInteraction = interaction
    }
    (captureInteraction as? AVCaptureEventInteraction)?.isEnabled = shouldEnable
  }

  @available(iOS 17.2, *)
  private func handleCaptureEvent(_ event: AVCaptureEvent, button: String) {
    switch event.phase {
    case .began:
      // Act on press-down: the replay ends at the moment of the press, not the release.
      HardwareReplayTrigger.shared.press(button: button, seconds: hardwareReplaySeconds)
    case .ended:
      // Logged only (press duration is a diagnostic hint about where the press came from).
      HardwareReplayTrigger.shared.release(button: button, cancelled: false)
    case .cancelled:
      HardwareReplayTrigger.shared.release(button: button, cancelled: true)
    @unknown default:
      break
    }
  }

  private func updateAttachment() {
    let shouldAttach = isActive && window != nil
    guard shouldAttach != isAttached else { return }
    isAttached = shouldAttach

    // Keep the phone from auto-locking while the camera is on screen; auto-lock would
    // interrupt the session and end a recording.
    UIApplication.shared.isIdleTimerDisabled = shouldAttach

    updateCaptureInteraction()

    if shouldAttach {
      camera.attach(clientID) { [weak self] payload in
        DispatchQueue.main.async { [weak self] in
          self?.handleCameraEvent(payload)
        }
      }
    } else {
      camera.detach(clientID)
    }
  }

  /// `payload` is `{ state, message?, settings? }` from CameraSessionController.
  private func handleCameraEvent(_ payload: [String: Any]) {
    if payload["state"] as? String == CameraState.running.rawValue, let connection = previewLayer.connection {
      // Portrait interface: the preview always uses the portrait rotation (it stays correct on
      // screen however the phone is held). Recordings use the physical orientation instead.
      CaptureConfiguration.applyPreviewRotation(to: connection)
    }
    onCameraStateChange(payload)
  }
}
