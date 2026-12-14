package expo.modules.t3androidauto

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicBoolean

data class BluetoothRecordingPrepResult(
  val bluetoothScoUsed: Boolean,
  val scoConnected: Boolean,
  val waitedMs: Int,
  val timedOut: Boolean,
) {
  fun toMap(): Map<String, Any> = mapOf(
    "bluetoothScoUsed" to bluetoothScoUsed,
    "scoConnected" to scoConnected,
    "waitedMs" to waitedMs,
    "timedOut" to timedOut,
  )
}

/**
 * Coordinates Android Bluetooth HFP/SCO routing before voice capture so the car microphone
 * link finishes negotiating before the listen-start chime and speech capture begin.
 */
class HandsFreeAudioRouter(
  private val mainHandler: Handler = Handler(Looper.getMainLooper()),
) {
  private val scoManagedByUs = AtomicBoolean(false)
  private var activeCleanup: (() -> Unit)? = null

  fun prepareBluetoothRecording(
    context: Context,
    timeoutMs: Int,
    onComplete: (BluetoothRecordingPrepResult) -> Unit,
  ) {
    cancelPendingWait()
    val audioManager = context.getSystemService(AudioManager::class.java)
    if (audioManager == null) {
      onComplete(
        BluetoothRecordingPrepResult(
          bluetoothScoUsed = false,
          scoConnected = false,
          waitedMs = 0,
          timedOut = false,
        ),
      )
      return
    }

    val boundedTimeoutMs = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      prepareApi31(context, audioManager, boundedTimeoutMs, onComplete)
    } else {
      prepareLegacy(context, audioManager, boundedTimeoutMs, onComplete)
    }
  }

  fun releaseBluetoothRecording(context: Context) {
    cancelPendingWait()
    if (!scoManagedByUs.getAndSet(false)) return
    val audioManager = context.getSystemService(AudioManager::class.java) ?: return
    runCatching {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        audioManager.clearCommunicationDevice()
      } else {
        @Suppress("DEPRECATION")
        audioManager.stopBluetoothSco()
        audioManager.mode = AudioManager.MODE_NORMAL
      }
    }
  }

  fun dispose(context: Context?) {
    if (context != null) {
      releaseBluetoothRecording(context)
    } else {
      cancelPendingWait()
      scoManagedByUs.set(false)
    }
  }

  private fun cancelPendingWait() {
    activeCleanup?.invoke()
    activeCleanup = null
  }

  @RequiresApi(Build.VERSION_CODES.S)
  private fun prepareApi31(
    context: Context,
    audioManager: AudioManager,
    timeoutMs: Int,
    onComplete: (BluetoothRecordingPrepResult) -> Unit,
  ) {
    val devices = runCatching { audioManager.availableCommunicationDevices }.getOrDefault(emptyList())
    val btDevice = devices.firstOrNull { isBluetoothCommunicationDevice(it) }
    if (btDevice == null) {
      onComplete(
        BluetoothRecordingPrepResult(
          bluetoothScoUsed = false,
          scoConnected = false,
          waitedMs = 0,
          timedOut = false,
        ),
      )
      return
    }

    val current = runCatching { audioManager.communicationDevice }.getOrNull()
    if (current != null && (current.id == btDevice.id || isBluetoothCommunicationDevice(current))) {
      onComplete(
        BluetoothRecordingPrepResult(
          bluetoothScoUsed = true,
          scoConnected = true,
          waitedMs = 0,
          timedOut = false,
        ),
      )
      return
    }

    val startedAt = SystemClock.elapsedRealtime()
    val settled = AtomicBoolean(false)
    lateinit var cleanup: () -> Unit

    val listener = AudioManager.OnCommunicationDeviceChangedListener { device ->
      if (device != null && (device.id == btDevice.id || isBluetoothCommunicationDevice(device))) {
        if (!settled.compareAndSet(false, true)) return@OnCommunicationDeviceChangedListener
        cleanup()
        val waited = (SystemClock.elapsedRealtime() - startedAt).toInt().coerceAtLeast(0)
        onComplete(
          BluetoothRecordingPrepResult(
            bluetoothScoUsed = true,
            scoConnected = true,
            waitedMs = waited,
            timedOut = false,
          ),
        )
      }
    }

    val timeoutRunnable = Runnable {
      if (!settled.compareAndSet(false, true)) return@Runnable
      cleanup()
      val activeNow = runCatching { audioManager.communicationDevice }.getOrNull()
      val connected = activeNow != null && isBluetoothCommunicationDevice(activeNow)
      val waited = (SystemClock.elapsedRealtime() - startedAt).toInt().coerceAtLeast(0)
      onComplete(
        BluetoothRecordingPrepResult(
          bluetoothScoUsed = true,
          scoConnected = connected,
          waitedMs = waited,
          timedOut = !connected,
        ),
      )
    }

    cleanup = {
      mainHandler.removeCallbacks(timeoutRunnable)
      runCatching { audioManager.removeOnCommunicationDeviceChangedListener(listener) }
      if (activeCleanup === cleanup) activeCleanup = null
    }
    activeCleanup = cleanup

    runCatching {
      audioManager.addOnCommunicationDeviceChangedListener(
        ContextCompat.getMainExecutor(context),
        listener,
      )
    }

    val requested = runCatching { audioManager.setCommunicationDevice(btDevice) }.getOrDefault(false)
    if (!requested) {
      if (settled.compareAndSet(false, true)) {
        cleanup()
        onComplete(
          BluetoothRecordingPrepResult(
            bluetoothScoUsed = false,
            scoConnected = false,
            waitedMs = 0,
            timedOut = false,
          ),
        )
      }
      return
    }
    scoManagedByUs.set(true)

    val alreadyActive = runCatching { audioManager.communicationDevice }.getOrNull()
    if (alreadyActive != null && isBluetoothCommunicationDevice(alreadyActive)) {
      if (settled.compareAndSet(false, true)) {
        cleanup()
        val waited = (SystemClock.elapsedRealtime() - startedAt).toInt().coerceAtLeast(0)
        onComplete(
          BluetoothRecordingPrepResult(
            bluetoothScoUsed = true,
            scoConnected = true,
            waitedMs = waited,
            timedOut = false,
          ),
        )
      }
      return
    }

    mainHandler.postDelayed(timeoutRunnable, timeoutMs.toLong())
  }

  @Suppress("DEPRECATION")
  private fun prepareLegacy(
    context: Context,
    audioManager: AudioManager,
    timeoutMs: Int,
    onComplete: (BluetoothRecordingPrepResult) -> Unit,
  ) {
    val hasBtScoInput = runCatching {
      audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)
        .any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
    }.getOrDefault(false)

    if (!hasBtScoInput || !audioManager.isBluetoothScoAvailableOffCall) {
      onComplete(
        BluetoothRecordingPrepResult(
          bluetoothScoUsed = false,
          scoConnected = false,
          waitedMs = 0,
          timedOut = false,
        ),
      )
      return
    }

    if (audioManager.isBluetoothScoOn) {
      onComplete(
        BluetoothRecordingPrepResult(
          bluetoothScoUsed = true,
          scoConnected = true,
          waitedMs = 0,
          timedOut = false,
        ),
      )
      return
    }

    val startedAt = SystemClock.elapsedRealtime()
    val settled = AtomicBoolean(false)
    lateinit var cleanup: () -> Unit

    val receiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        val state = intent?.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -1) ?: -1
        if (state == AudioManager.SCO_AUDIO_STATE_CONNECTED) {
          if (!settled.compareAndSet(false, true)) return
          cleanup()
          val waited = (SystemClock.elapsedRealtime() - startedAt).toInt().coerceAtLeast(0)
          onComplete(
            BluetoothRecordingPrepResult(
              bluetoothScoUsed = true,
              scoConnected = true,
              waitedMs = waited,
              timedOut = false,
            ),
          )
        }
      }
    }

    val timeoutRunnable = Runnable {
      if (!settled.compareAndSet(false, true)) return@Runnable
      cleanup()
      val connected = audioManager.isBluetoothScoOn
      val waited = (SystemClock.elapsedRealtime() - startedAt).toInt().coerceAtLeast(0)
      onComplete(
        BluetoothRecordingPrepResult(
          bluetoothScoUsed = true,
          scoConnected = connected,
          waitedMs = waited,
          timedOut = !connected,
        ),
      )
    }

    cleanup = {
      mainHandler.removeCallbacks(timeoutRunnable)
      runCatching { context.unregisterReceiver(receiver) }
      if (activeCleanup === cleanup) activeCleanup = null
    }
    activeCleanup = cleanup

    ContextCompat.registerReceiver(
      context,
      receiver,
      IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED),
      ContextCompat.RECEIVER_EXPORTED,
    )

    val started = runCatching {
      audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
      audioManager.startBluetoothSco()
      true
    }.getOrDefault(false)

    if (!started) {
      if (settled.compareAndSet(false, true)) {
        cleanup()
        onComplete(
          BluetoothRecordingPrepResult(
            bluetoothScoUsed = false,
            scoConnected = false,
            waitedMs = 0,
            timedOut = false,
          ),
        )
      }
      return
    }

    scoManagedByUs.set(true)
    mainHandler.postDelayed(timeoutRunnable, timeoutMs.toLong())
  }

  companion object {
    const val MIN_TIMEOUT_MS = 100
    const val MAX_TIMEOUT_MS = 2_500

    private fun isBluetoothCommunicationDevice(device: AudioDeviceInfo): Boolean {
      if (device.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) return true
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        device.type == AudioDeviceInfo.TYPE_BLE_HEADSET
      ) {
        return true
      }
      return false
    }
  }
}
