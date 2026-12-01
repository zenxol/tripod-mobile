import AVFoundation
import ExpoModulesCore

public final class TripodCameraModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TripodCamera")

    /// Sent every time a recording ends: Stop Recording, camera closed, interruption,
    /// low storage or failure. Payload has `ok: true` + metadata, or `ok: false` + code/message.
    /// `onBufferStatus`: replay buffer diagnostics, sent on every state change and finished segment.
    /// `onReplayProgress`: { requestId, stage } while a Save Replay runs ("savingToPhotos").
    /// `onHardwareReplay`: a hardware capture button press (Task 8A) and its Save Replay progress.
    Events("onRecordingFinished", "onBufferStatus", "onReplayProgress", "onHardwareReplay")

    OnCreate {
      CameraSessionController.shared.setRecordingFinishedHandler { [weak self] event in
        self?.sendEvent("onRecordingFinished", event.mapValues { $0 as Any? })
      }
      CameraSessionController.shared.buffer.setStatusHandler { [weak self] status in
        self?.sendEvent("onBufferStatus", status.mapValues { $0 as Any? })
      }
      HardwareReplayTrigger.shared.setEventHandler { [weak self] event in
        self?.sendEvent("onHardwareReplay", event.mapValues { $0 as Any? })
      }
    }

    /// Recent hardware button presses (newest first) with diagnostic hints: button, accepted,
    /// durationMs, keyboardAccessoryConnected.
    AsyncFunction("getHardwareButtonLog") { (promise: Promise) in
      promise.resolve(HardwareReplayTrigger.shared.recentPresses())
    }

    /// True when this iOS version has AVCaptureEventInteraction (iOS 17.2+).
    AsyncFunction("isHardwareButtonSupported") { () -> Bool in
      if #available(iOS 17.2, *) {
        return true
      }
      return false
    }

    /// "granted" | "denied" | "undetermined"
    AsyncFunction("getPermissionStatusAsync") { () -> String in
      return Self.permissionStatus()
    }

    /// Shows the system prompt the first time; afterwards iOS returns the stored answer
    /// without prompting (the user must change it in Settings).
    AsyncFunction("requestPermissionAsync") { (promise: Promise) in
      AVCaptureDevice.requestAccess(for: .video) { _ in
        promise.resolve(Self.permissionStatus())
      }
    }

    /// Resolves with { fileName, startedAt } once the file is being written.
    AsyncFunction("startRecording") { (promise: Promise) in
      CameraSessionController.shared.startRecording { result in
        Self.settle(promise, result)
      }
    }

    /// Resolves with the saved recording's metadata (uri, fileName, durationSeconds, ...).
    AsyncFunction("stopRecording") { (promise: Promise) in
      CameraSessionController.shared.stopRecording { result in
        Self.settle(promise, result)
      }
    }

    /// Starts the rolling replay buffer; resolves with its status. Rejects while recording.
    AsyncFunction("startBuffer") { (promise: Promise) in
      CameraSessionController.shared.startBuffer { result in
        Self.settle(promise, result)
      }
    }

    /// Stops the buffer after its last segment is written; resolves with the final status.
    AsyncFunction("stopBuffer") { (promise: Promise) in
      CameraSessionController.shared.stopBuffer { result in
        Self.settle(promise, result)
      }
    }

    AsyncFunction("getBufferStatus") { (promise: Promise) in
      promise.resolve(CameraSessionController.shared.buffer.currentStatus())
    }

    /// Finished segments currently kept, oldest first.
    AsyncFunction("getBufferSegments") { (promise: Promise) in
      promise.resolve(CameraSessionController.shared.buffer.currentSegments())
    }

    /// Saves the previous `seconds` (10, 15, 20, 30, 60 or 120) of the replay buffer as an MP4 in
    /// Documents/Replays without interrupting capture, then adds it to Photos. Resolves with
    /// { uri, durationSeconds, ..., savedToPhotos, photosErrorCode?, photosErrorMessage? }.
    /// Progress for this call arrives as onReplayProgress events tagged with `requestId`.
    AsyncFunction("saveReplay") { (seconds: Double, requestId: String, promise: Promise) in
      ReplaySaver.shared.save(
        seconds: seconds,
        progress: { [weak self] stage in
          self?.sendEvent("onReplayProgress", ["requestId": requestId, "stage": stage])
        },
        completion: { result in
          Self.settleReplay(promise, result)
        })
    }

    /// Instant Replay: snapshots the previous `seconds` into a temporary app-private clip for the
    /// viewer (same endpoint capture and export as saveReplay; nothing goes to Photos).
    AsyncFunction("prepareInstantReplay") { (seconds: Double, promise: Promise) in
      ReplaySaver.shared.prepareInstantReplay(seconds: seconds) { result in
        Self.settleReplay(promise, result)
      }
    }

    /// Saves exactly the clip shown in the viewer as a permanent replay, then adds it to Photos.
    /// A repeat call for the same clip returns the first result instead of duplicating it.
    AsyncFunction("saveInstantReplay") { (fileName: String, requestId: String, promise: Promise) in
      ReplaySaver.shared.saveInstantReplay(
        fileName: fileName,
        progress: { [weak self] stage in
          self?.sendEvent("onReplayProgress", ["requestId": requestId, "stage": stage])
        },
        completion: { result in
          Self.settleReplay(promise, result)
        })
    }

    /// The viewer closed the clip; the temporary file is deleted (after any running save copies it).
    AsyncFunction("discardInstantReplay") { (fileName: String) in
      ReplaySaver.shared.discardInstantReplay(fileName: fileName)
    }

    // MARK: Lenses (Task 7A)

    /// { available: ["ultraWide"?, "wide"], current?, preferred }.
    AsyncFunction("getCameraLenses") { (promise: Promise) in
      CameraSessionController.shared.lensInfo { info in
        promise.resolve(info)
      }
    }

    /// Switches to the physical "ultraWide" (0.5×) or "wide" (1×) camera. Rejects with
    /// ERR_LENS_BUSY while recording, buffering or exporting, ERR_LENS_UNAVAILABLE, ...
    AsyncFunction("setCameraLens") { (lens: String, promise: Promise) in
      guard let target = CameraLens(rawValue: lens) else {
        promise.reject("ERR_LENS_UNAVAILABLE", "Unknown lens \(lens).")
        return
      }
      CameraSessionController.shared.switchLens(target) { result in
        Self.settle(promise, result)
      }
    }

    // MARK: My Replays (Task 6)

    /// Photos read access for My Replays: "full" | "limited" | "denied" | "restricted" | "notDetermined".
    AsyncFunction("getLibraryPermission") { () -> String in
      ReplayLibrary.shared.permission()
    }

    /// Asks for Photos read access ("Limit Access" is enough). Only My Replays calls this.
    AsyncFunction("requestLibraryPermission") { (promise: Promise) in
      Task {
        promise.resolve(await ReplayLibrary.shared.requestPermission())
      }
    }

    /// Saved replays, newest first, with where each can be played from (`availability`).
    AsyncFunction("listLibrary") { (promise: Promise) in
      Task {
        promise.resolve(await ReplayLibrary.shared.list())
      }
    }

    /// A playable/shareable file for one replay (Tripod's copy, or a temporary copy from Photos).
    AsyncFunction("prepareLibraryReplay") { (id: String, promise: Promise) in
      Task {
        Self.settleReplay(promise, await ReplayLibrary.shared.prepare(id))
      }
    }

    /// Deletes the temporary copy made by prepareLibraryReplay.
    AsyncFunction("releaseLibraryReplay") { (id: String) in
      ReplayLibrary.shared.release(id)
    }

    AsyncFunction("getLibraryThumbnail") { (id: String, promise: Promise) in
      Task {
        promise.resolve(await ReplayLibrary.shared.thumbnail(id))
      }
    }

    /// Display name only; the Photos item is not changed. An empty name clears it.
    AsyncFunction("renameLibraryReplay") { (id: String, name: String, promise: Promise) in
      Self.settleReplay(promise, ReplayLibrary.shared.rename(id, to: name))
    }

    /// Removes the replay from My Replays; the Photos item is never deleted.
    AsyncFunction("removeLibraryReplay") { (id: String, promise: Promise) in
      switch ReplayLibrary.shared.remove(id) {
      case .success:
        promise.resolve(nil)
      case .failure(let error):
        promise.reject(error.code, error.message)
      }
    }

    /// Adds an already saved replay (by file name) to Photos; used to retry. Never duplicates.
    AsyncFunction("saveReplayToPhotos") { (fileName: String, promise: Promise) in
      ReplaySaver.shared.saveToPhotos(fileName: fileName) { result in
        Self.settleReplay(promise, result)
      }
    }

    View(TripodCameraView.self) {
      Events("onCameraStateChange")

      Prop("active", true) { (view: TripodCameraView, active: Bool) in
        view.setActive(active)
      }

      /// Hardware capture buttons (volume buttons, compatible remotes) trigger Save Replay.
      Prop("hardwareReplayEnabled", false) { (view: TripodCameraView, enabled: Bool) in
        view.setHardwareReplayEnabled(enabled)
      }

      /// Replay length a hardware press saves, seconds.
      Prop("hardwareReplaySeconds", 20.0) { (view: TripodCameraView, seconds: Double) in
        view.setHardwareReplaySeconds(seconds)
      }
    }
  }

  private static func settle(_ promise: Promise, _ result: Result<[String: Any], RecordingError>) {
    switch result {
    case .success(let value):
      promise.resolve(value)
    case .failure(let error):
      promise.reject(error.code, error.message)
    }
  }

  private static func settleReplay(_ promise: Promise, _ result: Result<[String: Any], ReplayError>) {
    switch result {
    case .success(let info):
      promise.resolve(info)
    case .failure(let error):
      promise.reject(error.code, error.message)
    }
  }

  private static func permissionStatus() -> String {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
      return "granted"
    case .notDetermined:
      return "undetermined"
    case .denied, .restricted:
      return "denied"
    @unknown default:
      return "denied"
    }
  }
}
