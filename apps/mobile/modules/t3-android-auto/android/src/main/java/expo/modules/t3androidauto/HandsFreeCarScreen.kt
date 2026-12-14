package expo.modules.t3androidauto

import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.CarColor
import androidx.car.app.model.Pane
import androidx.car.app.model.PaneTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner

class HandsFreeCarScreen(carContext: CarContext) : Screen(carContext) {
  private var unsubscribeBridge: (() -> Unit)? = null

  private val lifecycleObserver = object : DefaultLifecycleObserver {
    override fun onStart(owner: LifecycleOwner) {
      if (unsubscribeBridge == null) {
        unsubscribeBridge = HandsFreeCarBridge.addStateListener {
          if (lifecycle.currentState.isAtLeast(Lifecycle.State.CREATED)) {
            invalidate()
          }
        }
      }
      invalidate()
    }

    override fun onStop(owner: LifecycleOwner) {
      unsubscribeBridge?.invoke()
      unsubscribeBridge = null
    }
  }

  init {
    lifecycle.addObserver(lifecycleObserver)
  }

  @Suppress("DEPRECATION") // setTitle/setHeaderAction/setActionStrip keep minCarApiLevel=1 compatibility.
  override fun onGetTemplate(): Template {
    val snapshot = HandsFreeCarBridge.getSnapshot()
    val jsAttached = HandsFreeCarBridge.isJsAttached()

    if (!jsAttached) {
      val connectingPane = Pane.Builder()
        .addRow(
          Row.Builder()
            .setTitle(snapshot.labels.connectingTitle)
            .addText(snapshot.labels.connectingMessage)
            .build(),
        )
        .addAction(
          Action.Builder()
            .setTitle(snapshot.labels.retryAction)
            .setBackgroundColor(CarColor.PRIMARY)
            .setOnClickListener {
              HandsFreeCarBridge.ensureReactRuntimeStarted(carContext.applicationContext)
              invalidate()
            }
            .build(),
        )
        .build()

      return PaneTemplate.Builder(connectingPane)
        .setTitle(snapshot.headerTitle)
        .setHeaderAction(Action.APP_ICON)
        .build()
    }

    if (!snapshot.enabled) {
      val disabledPane = Pane.Builder()
        .addRow(
          Row.Builder()
            .setTitle(snapshot.labels.disabledTitle)
            .addText(snapshot.labels.disabledMessage)
            .build(),
        )
        .build()

      return PaneTemplate.Builder(disabledPane)
        .setTitle(snapshot.headerTitle)
        .setHeaderAction(Action.APP_ICON)
        .build()
    }

    val primaryLine = snapshot.error
      ?: snapshot.subtitle.takeIf { it.isNotEmpty() }
      ?: snapshot.statusSummary.takeIf { it.isNotEmpty() }
      ?: snapshot.focusLabel

    val statusRow = Row.Builder()
      .setTitle(snapshot.phaseLabel)
      .addText(primaryLine)
      .build()

    val paneBuilder = Pane.Builder().addRow(statusRow)

    val secondaryText = snapshot.statusSummary.takeIf { it.isNotEmpty() && it != primaryLine }
    if (secondaryText != null || snapshot.focusLabel != primaryLine) {
      val focusRowBuilder = Row.Builder().setTitle(snapshot.focusLabel)
      if (secondaryText != null) {
        focusRowBuilder.addText(secondaryText)
      }
      paneBuilder.addRow(focusRowBuilder.build())
    }

    // PaneTemplate allows at most 2 actions and at most 1 custom-colored action.
    val primaryAction = Action.Builder()
      .setTitle(snapshot.labels.primaryAction)
      .setBackgroundColor(CarColor.PRIMARY)
      .setOnClickListener {
        HandsFreeCarBridge.dispatchCommand("primary_tap", mapOf("source" to "car_display"))
      }
      .build()

    val muteToggleAction = Action.Builder()
      .setTitle(if (snapshot.muted) snapshot.labels.resumeAction else snapshot.labels.muteAction)
      .setOnClickListener {
        HandsFreeCarBridge.dispatchCommand("toggle_mute", mapOf("source" to "car_display"))
      }
      .build()

    paneBuilder
      .addAction(primaryAction)
      .addAction(muteToggleAction)

    val actionStrip = ActionStrip.Builder()
      .addAction(
        Action.Builder()
          .setTitle(snapshot.labels.newTopicAction)
          .setOnClickListener {
            HandsFreeCarBridge.dispatchCommand("reset_topic", mapOf("source" to "car_display"))
          }
          .build(),
      )
      .addAction(
        Action.Builder()
          .setTitle(snapshot.labels.threadsAction)
          .setOnClickListener {
            screenManager.push(HandsFreeThreadsScreen(carContext))
          }
          .build(),
      )
      .build()

    return PaneTemplate.Builder(paneBuilder.build())
      .setTitle(snapshot.headerTitle)
      .setHeaderAction(Action.APP_ICON)
      .setActionStrip(actionStrip)
      .build()
  }
}
