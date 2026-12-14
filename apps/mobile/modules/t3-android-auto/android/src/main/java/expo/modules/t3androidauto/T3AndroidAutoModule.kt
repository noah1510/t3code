package expo.modules.t3androidauto

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3AndroidAutoModule : Module() {
  private val audioRouter = HandsFreeAudioRouter()

  override fun definition() = ModuleDefinition {
    Name("T3AndroidAuto")

    Constants("bridgeRevision" to 1)

    Events("onCarCommand", "onCarConnectionChanged")

    OnCreate {
      HandsFreeCarBridge.setCommandListener { command, payload ->
        val body = HashMap<String, Any?>(payload.size + 1)
        body.putAll(payload)
        body["command"] = command
        sendEvent("onCarCommand", body)
      }
      HandsFreeCarBridge.setConnectionListener { connected ->
        sendEvent("onCarConnectionChanged", mapOf("connected" to connected))
      }
    }

    Function("isCarConnected") {
      HandsFreeCarBridge.isCarConnected()
    }

    Function("setJsBridgeReady") { ready: Boolean ->
      HandsFreeCarBridge.setJsAttached(ready)
    }

    Function("publishState") { state: Map<String, Any?> ->
      val snapshot = HandsFreeCarSnapshot.fromMap(state)
      HandsFreeCarBridge.updateSnapshot(snapshot)
    }

    Function("startForegroundService") { includeMicrophone: Boolean ->
      val context = appContext.reactContext ?: return@Function false
      HandsFreeForegroundService.start(context.applicationContext, includeMicrophone)
    }

    Function("stopForegroundService") {
      appContext.reactContext?.let { context ->
        HandsFreeForegroundService.stop(context.applicationContext)
      }
    }

    AsyncFunction("prepareBluetoothRecording") { timeoutMs: Int, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(
          BluetoothRecordingPrepResult(
            bluetoothScoUsed = false,
            scoConnected = false,
            waitedMs = 0,
            timedOut = false,
          ).toMap(),
        )
        return@AsyncFunction
      }
      audioRouter.prepareBluetoothRecording(context.applicationContext, timeoutMs) { result ->
        promise.resolve(result.toMap())
      }
    }

    Function("releaseBluetoothRecording") {
      appContext.reactContext?.let { context ->
        audioRouter.releaseBluetoothRecording(context.applicationContext)
      }
    }

    OnDestroy {
      HandsFreeCarBridge.setJsAttached(false)
      HandsFreeCarBridge.setCommandListener(null)
      HandsFreeCarBridge.setConnectionListener(null)
      audioRouter.dispose(appContext.reactContext?.applicationContext)
    }
  }
}
