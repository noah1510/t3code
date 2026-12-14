package expo.modules.t3androidauto

import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.model.Action
import androidx.car.app.model.ItemList
import androidx.car.app.model.ListTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner

class HandsFreeThreadsScreen(carContext: CarContext) : Screen(carContext) {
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

  @Suppress("DEPRECATION") // setTitle/setHeaderAction keep minCarApiLevel=1 compatibility.
  override fun onGetTemplate(): Template {
    val snapshot = HandsFreeCarBridge.getSnapshot()
    val listBuilder = ItemList.Builder()
      .setNoItemsMessage(snapshot.labels.noThreadsText)

    // Android Auto enforces a maximum of 6 list rows while driving.
    for (thread in snapshot.threads.take(MAX_VISIBLE_THREADS)) {
      val titlePrefix = if (thread.isFocused) "• " else ""
      val subtitle = if (thread.statusLabel.isNotEmpty()) {
        "${thread.project} · ${thread.statusLabel}"
      } else {
        thread.project
      }
      listBuilder.addItem(
        Row.Builder()
          .setTitle("$titlePrefix${thread.title}")
          .addText(subtitle)
          .setOnClickListener {
            HandsFreeCarBridge.dispatchCommand(
              "select_thread",
              mapOf(
                "source" to "car_display",
                "environmentId" to thread.environmentId,
                "threadId" to thread.threadId,
              ),
            )
            screenManager.pop()
          }
          .build(),
      )
    }

    return ListTemplate.Builder()
      .setSingleList(listBuilder.build())
      .setTitle(snapshot.labels.threadsTitle)
      .setHeaderAction(Action.BACK)
      .build()
  }

  companion object {
    const val MAX_VISIBLE_THREADS = 6
  }
}
