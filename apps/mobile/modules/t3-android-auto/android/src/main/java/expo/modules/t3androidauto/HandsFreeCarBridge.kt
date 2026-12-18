package expo.modules.t3androidauto

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.interfaces.TaskInterface
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.jstasks.HeadlessJsTaskEventListener
import java.lang.ref.WeakReference
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Process-wide bridge between the native Android Auto CarAppService / MediaBrowserService /
 * ForegroundService and the JS HandsFreeSession controller via [T3AndroidAutoModule].
 */
object HandsFreeCarBridge {
  const val HEADLESS_TASK_NAME = "T3HandsFreeCarSession"
  private const val TAG = "HandsFreeCarBridge"

  data class PendingCommand(
    val command: String,
    val payload: Map<String, Any?>,
  )

  private data class ActiveHeadlessTask(
    val reactContextRef: WeakReference<ReactContext>,
    val taskId: Int,
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  private val snapshotRef = AtomicReference(HandsFreeCarSnapshot.INITIAL_CONNECTING)
  private val jsAttached = AtomicBoolean(false)
  private val carSessionCount = AtomicInteger(0)
  private val stateListeners = CopyOnWriteArraySet<() -> Unit>()
  private val commandListenerRef = AtomicReference<((String, Map<String, Any?>) -> Unit)?>(null)
  private val connectionListenerRef = AtomicReference<((Boolean) -> Unit)?>(null)
  private val pendingCommandRef = AtomicReference<PendingCommand?>(null)
  private val activeHeadlessTaskRef = AtomicReference<ActiveHeadlessTask?>(null)
  private val waitingForReactContext = AtomicBoolean(false)

  @Volatile
  private var pendingReactHostRef: WeakReference<ReactHost>? = null

  @Volatile
  private var pendingInstanceListener: ReactInstanceEventListener? = null

  @Volatile
  private var pendingStartTask: TaskInterface<Void>? = null

  @Volatile
  internal var runtimeBootstrapper: (Context) -> Boolean = ::defaultReactRuntimeBootstrap

  @Volatile
  internal var headlessTaskStarter: (ReactContext) -> Unit = ::startHeadlessKeepAliveTaskOnMainThread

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
      activeHeadlessTaskRef.set(null)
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
    val appContext = context.applicationContext ?: context
    val previous = carSessionCount.getAndIncrement()
    if (!jsAttached.get()) {
      // Keep the process warm while JS boots headlessly on cold start from the car.
      HandsFreeForegroundService.start(appContext, includeMicrophone = false)
    }
    // Always bootstrap/arm the HeadlessJsTask so JS timers run without MainActivity or with a locked screen.
    ensureReactRuntimeStarted(appContext)
    if (previous == 0) {
      connectionListenerRef.get()?.invoke(true)
      notifyStateListeners()
    }
  }

  fun onCarSessionStopped(context: Context) {
    val appContext = context.applicationContext ?: context
    val next = carSessionCount.updateAndGet { current -> if (current > 0) current - 1 else 0 }
    if (next == 0) {
      clearPendingReactHostListener()
      stopHeadlessKeepAliveTask()
      connectionListenerRef.get()?.invoke(false)
      if (!jsAttached.get()) {
        HandsFreeForegroundService.stop(appContext)
      }
      notifyStateListeners()
    }
  }

  fun ensureReactRuntimeStarted(context: Context): Boolean {
    val appContext = context.applicationContext ?: context
    return runCatching { runtimeBootstrapper(appContext) }.getOrDefault(false)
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
    clearPendingReactHostListener()
    activeHeadlessTaskRef.set(null)
    snapshotRef.set(HandsFreeCarSnapshot.INITIAL_CONNECTING)
    jsAttached.set(false)
    carSessionCount.set(0)
    stateListeners.clear()
    commandListenerRef.set(null)
    connectionListenerRef.set(null)
    pendingCommandRef.set(null)
    runtimeBootstrapper = ::defaultReactRuntimeBootstrap
    headlessTaskStarter = ::startHeadlessKeepAliveTaskOnMainThread
  }

  private fun runOnMainThread(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      block()
    } else {
      mainHandler.post(block)
    }
  }

  private fun notifyStateListeners() {
    runOnMainThread {
      for (listener in stateListeners) {
        listener.invoke()
      }
    }
  }

  /**
   * Boots React Native's headless runtime via [ReactApplication.reactHost] and arms a long-lived
   * [HeadlessJsTaskConfig] while Android Auto is connected so [JavaTimerManager] runs JS timers
   * (startup, WebSocket reconnects, VAD, timeouts) without a resumed MainActivity.
   */
  private fun defaultReactRuntimeBootstrap(context: Context): Boolean {
    val app = context.applicationContext ?: context
    val reactApplication = app as? ReactApplication ?: return false
    runOnMainThread {
      bootstrapReactHostOnMainThread(reactApplication)
    }
    return true
  }

  private fun bootstrapReactHostOnMainThread(reactApplication: ReactApplication) {
    val reactHost = runCatching { reactApplication.reactHost }
      .onFailure { error ->
        Log.w(TAG, "Failed to resolve ReactHost from ReactApplication", error)
      }
      .getOrNull() ?: return

    val currentContext = reactHost.currentReactContext
    if (currentContext != null) {
      headlessTaskStarter(currentContext)
      return
    }

    val inFlightTask = pendingStartTask
    if (waitingForReactContext.get()) {
      val stillPending = inFlightTask != null &&
        !inFlightTask.isCompleted() &&
        !inFlightTask.isFaulted() &&
        !inFlightTask.isCancelled()
      if (stillPending) {
        return
      }
      clearPendingReactHostListener()
    }

    if (!waitingForReactContext.compareAndSet(false, true)) {
      return
    }

    val listener = object : ReactInstanceEventListener {
      override fun onReactContextInitialized(context: ReactContext) {
        reactHost.removeReactInstanceEventListener(this)
        if (pendingInstanceListener === this) {
          pendingInstanceListener = null
          pendingReactHostRef = null
          pendingStartTask = null
        }
        waitingForReactContext.set(false)
        if (isCarConnected()) {
          runOnMainThread {
            headlessTaskStarter(context)
          }
        }
      }
    }

    pendingReactHostRef = WeakReference(reactHost)
    pendingInstanceListener = listener
    reactHost.addReactInstanceEventListener(listener)

    val startTask = runCatching {
      reactHost.start()
    }.onFailure { error ->
      Log.w(TAG, "ReactHost.start() failed during Android Auto cold start", error)
      clearPendingReactHostListener()
    }.getOrNull()

    if (startTask != null && pendingInstanceListener === listener) {
      pendingStartTask = startTask
    }
  }

  private fun clearPendingReactHostListener() {
    val listener = pendingInstanceListener
    val host = pendingReactHostRef?.get()
    pendingInstanceListener = null
    pendingReactHostRef = null
    pendingStartTask = null
    waitingForReactContext.set(false)
    if (listener != null && host != null) {
      runCatching { host.removeReactInstanceEventListener(listener) }
    }
  }

  private fun startHeadlessKeepAliveTaskOnMainThread(reactContext: ReactContext) {
    if (!isCarConnected()) return
    val taskContext = HeadlessJsTaskContext.getInstance(reactContext)
    val existing = activeHeadlessTaskRef.get()
    if (
      existing != null &&
      existing.reactContextRef.get() === reactContext &&
      taskContext.isTaskRunning(existing.taskId)
    ) {
      return
    }

    runCatching {
      val taskId = taskContext.startTask(
        HeadlessJsTaskConfig(
          HEADLESS_TASK_NAME,
          Arguments.createMap(),
          0L,
          true,
        ),
      )
      val active = ActiveHeadlessTask(WeakReference(reactContext), taskId)
      activeHeadlessTaskRef.set(active)

      val finishListener = object : HeadlessJsTaskEventListener {
        override fun onHeadlessJsTaskStart(startedTaskId: Int) = Unit

        override fun onHeadlessJsTaskFinish(finishedTaskId: Int) {
          if (finishedTaskId != taskId) return
          taskContext.removeTaskEventListener(this)
          activeHeadlessTaskRef.compareAndSet(active, null)
        }
      }
      taskContext.addTaskEventListener(finishListener)
      if (!taskContext.isTaskRunning(taskId)) {
        taskContext.removeTaskEventListener(finishListener)
        activeHeadlessTaskRef.compareAndSet(active, null)
      }
    }.onFailure { error ->
      Log.w(TAG, "Failed to start Android Auto HeadlessJsTask", error)
    }
  }

  private fun stopHeadlessKeepAliveTask() {
    val active = activeHeadlessTaskRef.getAndSet(null) ?: return
    val reactContext = active.reactContextRef.get() ?: return
    runOnMainThread {
      runCatching {
        val taskContext = HeadlessJsTaskContext.getInstance(reactContext)
        if (taskContext.isTaskRunning(active.taskId)) {
          taskContext.finishTask(active.taskId)
        }
      }.onFailure { error ->
        Log.w(TAG, "Failed to finish Android Auto HeadlessJsTask", error)
      }
    }
  }
}
