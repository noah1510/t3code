package expo.modules.t3androidauto

import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.view.KeyEvent
import androidx.car.app.OnDoneCallback
import androidx.car.app.model.ListTemplate
import androidx.car.app.model.PaneTemplate
import androidx.car.app.model.Row
import androidx.car.app.serialization.Bundleable
import androidx.car.app.testing.ScreenController
import androidx.car.app.testing.TestCarContext
import androidx.lifecycle.Lifecycle
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class HandsFreeAndroidAutoTest {
  private val noopDoneCallback = object : OnDoneCallback {
    override fun onSuccess(result: Bundleable?) = Unit
    override fun onFailure(result: Bundleable) = Unit
  }

  @Before
  fun setUp() {
    HandsFreeCarBridge.resetForTests()
  }

  @After
  fun tearDown() {
    HandsFreeCarBridge.resetForTests()
  }

  @Test
  fun coldStartBootstrapsRuntimeAndFlushesBufferedCommandWhenJsAttaches() {
    val context = RuntimeEnvironment.getApplication()
    var bootstrapCalls = 0
    HandsFreeCarBridge.runtimeBootstrapper = {
      bootstrapCalls += 1
      true
    }
    val receivedCommands = mutableListOf<Pair<String, Map<String, Any?>>>()
    val connectionEvents = mutableListOf<Boolean>()
    HandsFreeCarBridge.setCommandListener { cmd, payload -> receivedCommands.add(cmd to payload) }
    HandsFreeCarBridge.setConnectionListener { connected -> connectionEvents.add(connected) }

    HandsFreeCarBridge.onCarSessionStarted(context)

    assertEquals(1, bootstrapCalls)
    assertTrue(HandsFreeCarBridge.isCarConnected())
    assertEquals(listOf(true), connectionEvents)

    // User taps Speak before JS finishes booting -> buffered, not dropped.
    assertFalse(HandsFreeCarBridge.dispatchCommand("primary_tap", mapOf("source" to "car_display")))
    assertTrue(receivedCommands.isEmpty())

    HandsFreeCarBridge.setJsAttached(true)

    assertEquals(1, receivedCommands.size)
    assertEquals("primary_tap", receivedCommands.single().first)
    assertEquals("car_display", receivedCommands.single().second["source"])

    HandsFreeCarBridge.onCarSessionStopped(context)
    assertFalse(HandsFreeCarBridge.isCarConnected())
  }

  @Test
  fun carSessionStartStillArmsBootstrapWhenJsIsAlreadyAttached() {
    val context = RuntimeEnvironment.getApplication()
    var bootstrapCalls = 0
    HandsFreeCarBridge.runtimeBootstrapper = {
      bootstrapCalls += 1
      true
    }
    HandsFreeCarBridge.setJsAttached(true)

    HandsFreeCarBridge.onCarSessionStarted(context)

    assertEquals(1, bootstrapCalls)
    assertTrue(HandsFreeCarBridge.isCarConnected())

    HandsFreeCarBridge.onCarSessionStopped(context)
    assertFalse(HandsFreeCarBridge.isCarConnected())
  }

  @Test
  fun mediaBrowserPlayCommandStartsCarSessionAndBootstrapsWhenCold() {
    var bootstrapCalls = 0
    HandsFreeCarBridge.runtimeBootstrapper = {
      bootstrapCalls += 1
      true
    }

    val controller = Robolectric.buildService(HandsFreeMediaBrowserService::class.java)
    val service = controller.create().get()

    service.handlePlayFromMediaId(HandsFreeMediaBrowserService.ITEM_SPEAK)

    assertTrue(HandsFreeCarBridge.isCarConnected())
    assertEquals(1, bootstrapCalls)

    controller.destroy()
    assertFalse(HandsFreeCarBridge.isCarConnected())
  }

  @Test
  fun carScreenShowsConnectingStateBeforeJsAttachesAndDisabledStateWhenLabsOff() {
    val context = RuntimeEnvironment.getApplication()
    val carContext = TestCarContext.createCarContext(context)
    var retryBootstraps = 0
    HandsFreeCarBridge.runtimeBootstrapper = {
      retryBootstraps += 1
      true
    }

    val screen = HandsFreeCarScreen(carContext)
    val controller = ScreenController(screen)
    controller.moveToState(Lifecycle.State.RESUMED)

    val connectingTemplate = controller.templatesReturned.last() as PaneTemplate
    assertEquals(1, connectingTemplate.pane.rows.size)
    assertEquals(1, connectingTemplate.pane.actions.size)
    connectingTemplate.pane.actions.single().onClickDelegate?.sendClick(noopDoneCallback)
    assertEquals(1, retryBootstraps)

    HandsFreeCarBridge.setJsAttached(true)
    HandsFreeCarBridge.updateSnapshot(
      HandsFreeCarSnapshot.fromMap(
        mapOf(
          "enabled" to false,
          "headerTitle" to "T3 Code",
          "labels" to mapOf(
            "disabledTitle" to "Hands-Free is off",
            "disabledMessage" to "Enable Hands-Free in Settings > Labs.",
          ),
        ),
      ),
    )

    val disabledTemplate = controller.templatesReturned.last() as PaneTemplate
    val row = disabledTemplate.pane.rows.single() as Row
    assertEquals("Hands-Free is off", row.title.toString())
    assertTrue(disabledTemplate.pane.actions.isEmpty())
  }

  @Test
  fun carScreenRendersActivePaneTemplateDispatchesActionsAndOpensThreadsList() {
    val context = RuntimeEnvironment.getApplication()
    val carContext = TestCarContext.createCarContext(context)
    val dispatched = mutableListOf<Pair<String, Map<String, Any?>>>()
    HandsFreeCarBridge.setCommandListener { cmd, payload -> dispatched.add(cmd to payload) }
    HandsFreeCarBridge.setJsAttached(true)
    HandsFreeCarBridge.updateSnapshot(
      HandsFreeCarSnapshot.fromMap(
        mapOf(
          "enabled" to true,
          "connected" to true,
          "phase" to "ready",
          "phaseLabel" to "Ready",
          "headerTitle" to "t3code · 2 active",
          "focusLabel" to "t3code · Auth Fix",
          "subtitle" to "Tests are green.",
          "statusSummary" to "2 active · 1 waiting",
          "muted" to false,
          "labels" to mapOf(
            "primaryAction" to "Speak",
            "muteAction" to "Mute",
            "resumeAction" to "Resume",
            "newTopicAction" to "New topic",
            "threadsAction" to "Threads",
            "threadsTitle" to "Threads",
          ),
          "threads" to (1..8).map { idx ->
            mapOf(
              "environmentId" to "env_1",
              "threadId" to "thr_$idx",
              "projectId" to "proj_1",
              "project" to "t3code",
              "title" to "Thread $idx",
              "status" to "running",
              "statusLabel" to "Running",
              "isFocused" to (idx == 1),
            )
          },
        ),
      ),
    )

    val screen = HandsFreeCarScreen(carContext)
    val controller = ScreenController(screen)
    controller.moveToState(Lifecycle.State.RESUMED)

    val template = controller.templatesReturned.last() as PaneTemplate
    assertEquals(2, template.pane.actions.size)
    assertEquals("Speak", template.pane.actions[0].title.toString())
    assertEquals("Mute", template.pane.actions[1].title.toString())

    // Trigger primary speak, mute toggle, and new topic action strip button.
    template.pane.actions[0].onClickDelegate?.sendClick(noopDoneCallback)
    template.pane.actions[1].onClickDelegate?.sendClick(noopDoneCallback)
    val stripActions = requireNotNull(template.actionStrip).actions
    assertEquals(2, stripActions.size)
    stripActions[0].onClickDelegate?.sendClick(noopDoneCallback)

    assertEquals(listOf("primary_tap", "toggle_mute", "reset_topic"), dispatched.map { it.first })

    // Open secondary ListTemplate screen and verify max 6 items + thread selection.
    val threadsScreen = HandsFreeThreadsScreen(carContext)
    val threadsController = ScreenController(threadsScreen)
    threadsController.moveToState(Lifecycle.State.RESUMED)

    val listTemplate = threadsController.templatesReturned.last() as ListTemplate
    val items = requireNotNull(listTemplate.singleList).items
    assertEquals(HandsFreeThreadsScreen.MAX_VISIBLE_THREADS, items.size)
    val secondRow = items[1] as Row
    assertEquals("Thread 2", secondRow.title.toString())
    secondRow.onClickDelegate?.sendClick(noopDoneCallback)

    val selectEvent = dispatched.last()
    assertEquals("select_thread", selectEvent.first)
    assertEquals("env_1", selectEvent.second["environmentId"])
    assertEquals("thr_2", selectEvent.second["threadId"])
  }

  @Test
  fun foregroundServiceTypeRespectsAndroid14RecordAudioPermissionGating() {
    assertEquals(
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
      HandsFreeForegroundService.resolveForegroundServiceType(
        sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
        includeMicrophone = true,
        hasRecordAudioPermission = false,
      ),
    )
    assertEquals(
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
      HandsFreeForegroundService.resolveForegroundServiceType(
        sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
        includeMicrophone = true,
        hasRecordAudioPermission = true,
      ),
    )
    assertEquals(
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
      HandsFreeForegroundService.resolveForegroundServiceType(
        sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
        includeMicrophone = false,
        hasRecordAudioPermission = true,
      ),
    )
  }

  @Test
  fun mediaSessionCallbackMapsSteeringWheelButtonsWithoutDoubleFiring() {
    val events = mutableListOf<Pair<String, Map<String, Any?>>>()
    val callback = HandsFreeForegroundService.createMediaSessionCallback { cmd, payload ->
      events.add(cmd to payload)
    }

    val downIntent = Intent(Intent.ACTION_MEDIA_BUTTON).putExtra(
      Intent.EXTRA_KEY_EVENT,
      KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE),
    )
    val upIntent = Intent(Intent.ACTION_MEDIA_BUTTON).putExtra(
      Intent.EXTRA_KEY_EVENT,
      KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE),
    )
    val repeatIntent = Intent(Intent.ACTION_MEDIA_BUTTON).putExtra(
      Intent.EXTRA_KEY_EVENT,
      KeyEvent(0L, 0L, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_HEADSETHOOK, 1),
    )
    val stopIntent = Intent(Intent.ACTION_MEDIA_BUTTON).putExtra(
      Intent.EXTRA_KEY_EVENT,
      KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_STOP),
    )

    assertTrue(callback.onMediaButtonEvent(downIntent))
    assertTrue(callback.onMediaButtonEvent(upIntent))
    assertTrue(callback.onMediaButtonEvent(repeatIntent))
    assertTrue(callback.onMediaButtonEvent(stopIntent))
    callback.onPlay()
    callback.onPause()

    assertEquals(
      listOf("primary_tap", "cancel", "primary_tap", "primary_tap"),
      events.map { it.first },
    )
    assertTrue(events.all { it.second["source"] == "media_button" })
  }

  @Test
  fun foregroundServiceInitializesAndReleasesActiveMediaSession() {
    val controller = Robolectric.buildService(HandsFreeForegroundService::class.java)
    val service = controller.create().get()
    assertNotNull(service.mediaSession)
    assertTrue(service.mediaSession!!.isActive)

    controller.startCommand(0, 1)
    assertTrue(HandsFreeForegroundService.isRunning())

    controller.destroy()
    assertFalse(HandsFreeForegroundService.isRunning())
    assertNull(service.mediaSession)
  }

  @Test
  fun mediaBrowserServiceExposesControlsAndThreadsAndDispatchesCommands() {
    val dispatched = mutableListOf<Pair<String, Map<String, Any?>>>()
    HandsFreeCarBridge.setCommandListener { cmd, payload -> dispatched.add(cmd to payload) }
    HandsFreeCarBridge.setJsAttached(true)
    HandsFreeCarBridge.updateSnapshot(
      HandsFreeCarSnapshot.fromMap(
        mapOf(
          "enabled" to true,
          "connected" to true,
          "phase" to "ready",
          "phaseLabel" to "Ready",
          "headerTitle" to "t3code · 1 active",
          "focusLabel" to "t3code · Auth Fix",
          "subtitle" to "Ready for your voice",
          "statusSummary" to "1 active · 0 ready",
          "muted" to false,
          "threads" to listOf(
            mapOf(
              "environmentId" to "env_1",
              "threadId" to "thr_1",
              "projectId" to "proj_1",
              "project" to "t3code",
              "title" to "Auth Fix",
              "status" to "running",
              "statusLabel" to "Working",
              "isFocused" to true,
            ),
          ),
        ),
      ),
    )

    val controller = Robolectric.buildService(HandsFreeMediaBrowserService::class.java)
    val service = controller.create().get()
    assertNotNull(service.sessionToken)

    val root = service.onGetRoot("com.google.android.projection.gearhead", 1000, null)
    assertEquals(HandsFreeMediaBrowserService.ROOT_ID, root.rootId)
    assertTrue(HandsFreeCarBridge.isCarConnected())

    val rootTabs = HandsFreeMediaBrowserService.buildChildrenForParent(
      HandsFreeMediaBrowserService.ROOT_ID,
      HandsFreeCarBridge.getSnapshot(),
      true,
    )
    assertEquals(2, rootTabs.size)

    val controls = HandsFreeMediaBrowserService.buildChildrenForParent(
      HandsFreeMediaBrowserService.TAB_CONTROLS,
      HandsFreeCarBridge.getSnapshot(),
      true,
    )
    assertEquals(3, controls.size)

    val threads = HandsFreeMediaBrowserService.buildChildrenForParent(
      HandsFreeMediaBrowserService.TAB_THREADS,
      HandsFreeCarBridge.getSnapshot(),
      true,
    )
    assertEquals(1, threads.size)

    service.handlePlayFromMediaId(HandsFreeMediaBrowserService.ITEM_SPEAK)
    service.handleCustomAction(HandsFreeMediaBrowserService.CUSTOM_ACTION_TOGGLE_MUTE)
    service.handleCustomAction(HandsFreeMediaBrowserService.CUSTOM_ACTION_RESET_TOPIC)
    service.handlePlayFromMediaId(
      HandsFreeMediaBrowserService.buildThreadMediaId("env_1", "thr_1"),
    )

    assertEquals(
      listOf("primary_tap", "toggle_mute", "reset_topic", "select_thread"),
      dispatched.map { it.first },
    )
    assertEquals("env_1", dispatched.last().second["environmentId"])
    assertEquals("thr_1", dispatched.last().second["threadId"])

    controller.destroy()
    assertFalse(HandsFreeCarBridge.isCarConnected())
  }

  @Test
  fun audioRouterReturnsImmediatelyWhenNoBluetoothScoDeviceIsConnected() {
    val context = RuntimeEnvironment.getApplication()
    val router = HandsFreeAudioRouter()
    var result: BluetoothRecordingPrepResult? = null

    router.prepareBluetoothRecording(context, timeoutMs = 500) { prep ->
      result = prep
    }

    assertNotNull(result)
    assertFalse(result!!.bluetoothScoUsed)
    assertFalse(result!!.scoConnected)
    assertFalse(result!!.timedOut)
  }
}
