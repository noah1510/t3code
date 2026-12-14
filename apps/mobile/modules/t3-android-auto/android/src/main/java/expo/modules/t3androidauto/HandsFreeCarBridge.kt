package expo.modules.t3androidauto

import android.content.Context
import android.os.Handler
import android.os.Looper
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Process-wide bridge between the native Android Auto CarAppService / MediaSession / ForegroundService
 * and the JS HandsFreeSession controller via [T3AndroidAutoModule].
 */
object HandsFreeCarBridge {
  data class PendingCommand(
    val command: String,
    val payload: Map<String, Any?>,
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  private val snapshotRef = AtomicReference(HandsFreeCarSnapshot.INITIAL_CONNECTING)
  private val jsAttached = AtomicBoolean(false)
  private val carSessionCount = AtomicInteger(0)
  private val stateListeners = CopyOnWriteArraySet<() -> Unit>()
  private val commandListenerRef = AtomicReference<((String, Map<String, Any?>) -> Unit)?>(null)
  private val connectionListenerRef = AtomicReference<((Boolean) -> Unit)?>(null)
  private val pendingCommandRef = AtomicReference<PendingCommand?>(null)

  @Volatile
  internal var runtimeBootstrapper: (Context) -> Boolean = ::defaultReactRuntimeBootstrap

  fun getSnapshot(): HandsFreeCarSnapshot = snapshotRef.get()

  fun isJsAttached(): Boolean = jsAttached.get()

  fun isCarConnected(): Boolean = carSessionCount.get() > 0

  fun addStateListener(listener: () -> Unit): () -> Unit {
    stateListeners.add(listener)
    return { stateListeners.remove(listener) }
  }

  fun setCommandListener(listener: ((String, Map<String, Any?>) -> Unit)?) {
    commandListenerRef.set(listener)
  }

  fun setConnectionListener(listener: ((Boolean) -> Unit)?) {
    connectionListenerRef.set(listener)
  }

  fun setJsAttached(attached: Boolean) {
    val changed = jsAttached.getAndSet(attached) != attached
    if (attached) {
      val pending = pendingCommandRef.getAndSet(null)
      if (pending != null) {
        commandListenerRef.get()?.invoke(pending.command, pending.payload)
      }
      if (isCarConnected()) {
        connectionListenerRef.get()?.invoke(true)
      }
    } else {
      pendingCommandRef.set(null)
    }
    if (changed) {
      notifyStateListeners()
    }
  }

  fun updateSnapshot(snapshot: HandsFreeCarSnapshot) {
    snapshotRef.set(snapshot)
    notifyStateListeners()
  }

  fun onCarSessionStarted(context: Context) {
    val previous = carSessionCount.getAndIncrement()
    if (previous == 0) {
      if (!jsAttached.get()) {
        // Keep the process warm and boot the headless React runtime on cold start from the car.
        HandsFreeForegroundService.start(context.applicationContext, includeMicrophone = false)
        ensureReactRuntimeStarted(context.applicationContext)
      }
      connectionListenerRef.get()?.invoke(true)
      notifyStateListeners()
    }
  }

  fun onCarSessionStopped(context: Context) {
    val next = carSessionCount.updateAndGet { current -> if (current > 0) current - 1 else 0 }
    if (next == 0) {
      connectionListenerRef.get()?.invoke(false)
      if (!jsAttached.get()) {
        HandsFreeForegroundService.stop(context.applicationContext)
      }
      notifyStateListeners()
    }
  }

  fun ensureReactRuntimeStarted(context: Context): Boolean {
    return runCatching { runtimeBootstrapper(context.applicationContext) }.getOrDefault(false)
  }

  fun dispatchCommand(command: String, payload: Map<String, Any?> = emptyMap()): Boolean {
    val listener = commandListenerRef.get()
    if (listener != null && jsAttached.get()) {
      listener.invoke(command, payload)
      return true
    }
    // Buffer the latest user intent during cold start so it fires once JS finishes booting.
    if (command != "retry") {
      pendingCommandRef.set(PendingCommand(command, payload))
    }
    return false
  }

  internal fun resetForTests() {
    snapshotRef.set(HandsFreeCarSnapshot.INITIAL_CONNECTING)
    jsAttached.set(false)
    carSessionCount.set(0)
    stateListeners.clear()
    commandListenerRef.set(null)
    connectionListenerRef.set(null)
    pendingCommandRef.set(null)
    runtimeBootstrapper = ::defaultReactRuntimeBootstrap
  }

  private fun notifyStateListeners() {
    val notify = {
      for (listener in stateListeners) {
        listener.invoke()
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      notify()
    } else {
      mainHandler.post(notify)
    }
  }

  /**
   * Boots React Native's headless runtime via reflection on Application.reactHost (New Architecture)
   * or Application.reactNativeHost (legacy fallback) so t3-android-auto stays decoupled from RN internals.
   */
  private fun defaultReactRuntimeBootstrap(context: Context): Boolean {
    val app = context.applicationContext ?: return false

    // New Architecture (ReactApplication.getReactHost().start())
    val reactHost = runCatching {
      app.javaClass.getMethod("getReactHost").invoke(app)
    }.getOrNull()
    if (reactHost != null) {
      val currentContext = runCatching {
        reactHost.javaClass.getMethod("getCurrentReactContext").invoke(reactHost)
      }.getOrNull()
      if (currentContext != null) return true
      val started = runCatching {
        val startMethod = reactHost.javaClass.getMethod("start")
        mainHandler.post { runCatching { startMethod.invoke(reactHost) } }
        true
      }.getOrDefault(false)
      if (started) return true
    }

    // Legacy ReactNativeHost fallback
    val reactNativeHost = runCatching {
      app.javaClass.getMethod("getReactNativeHost").invoke(app)
    }.getOrNull() ?: return false
    val instanceManager = runCatching {
      reactNativeHost.javaClass.getMethod("getReactInstanceManager").invoke(reactNativeHost)
    }.getOrNull() ?: return false
    val hasStarted = runCatching {
      instanceManager.javaClass.getMethod("hasStartedCreatingInitialContext").invoke(instanceManager) as? Boolean
    }.getOrDefault(false) == true
    if (hasStarted) return true
    return runCatching {
      val createMethod = instanceManager.javaClass.getMethod("createReactContextInBackground")
      mainHandler.post { runCatching { createMethod.invoke(instanceManager) } }
      true
    }.getOrDefault(false)
  }
}
