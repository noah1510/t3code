package expo.modules.t3androidauto

data class HandsFreeCarThreadItem(
  val environmentId: String,
  val threadId: String,
  val projectId: String,
  val project: String,
  val title: String,
  val status: String,
  val statusLabel: String,
  val isFocused: Boolean,
)

data class HandsFreeCarLabels(
  val threadsAction: String = "Threads",
  val threadsTitle: String = "Threads",
  val noThreadsText: String = "No active threads",
  val newTopicAction: String = "New topic",
  val muteAction: String = "Mute",
  val resumeAction: String = "Resume",
  val primaryAction: String = "Speak",
  val disabledTitle: String = "Hands-Free is off",
  val disabledMessage: String = "Enable Hands-Free in Settings > Labs on your phone.",
  val connectingTitle: String = "Starting Hands-Free",
  val connectingMessage: String = "Connecting to T3 Code on your phone...",
  val retryAction: String = "Retry",
  val notificationChannelName: String = "Hands-Free session",
  val notificationActionEnd: String = "End",
)

data class HandsFreeCarSnapshot(
  val enabled: Boolean = true,
  val connected: Boolean = false,
  val phase: String = "ready",
  val phaseLabel: String = "Ready",
  val headerTitle: String = "T3 Code",
  val focusLabel: String = "Hands-Free",
  val subtitle: String = "",
  val error: String? = null,
  val statusSummary: String = "",
  val muted: Boolean = false,
  val activeCount: Int = 0,
  val needsInputCount: Int = 0,
  val completedCount: Int = 0,
  val hasActiveTopic: Boolean = false,
  val labels: HandsFreeCarLabels = HandsFreeCarLabels(),
  val threads: List<HandsFreeCarThreadItem> = emptyList(),
) {
  companion object {
    val INITIAL_CONNECTING = HandsFreeCarSnapshot(
      enabled = true,
      connected = false,
      phase = "ready",
      phaseLabel = "Starting Hands-Free",
      headerTitle = "T3 Code",
      focusLabel = "Hands-Free",
      subtitle = "Connecting to T3 Code on your phone...",
    )

    fun fromMap(map: Map<String, Any?>): HandsFreeCarSnapshot {
      val labelsMap = (map["labels"] as? Map<*, *>)?.entries
        ?.mapNotNull { (key, value) ->
          val k = key as? String ?: return@mapNotNull null
          k to (value as? String)
        }
        ?.toMap()
        .orEmpty()

      val defaultLabels = HandsFreeCarLabels()
      val labels = HandsFreeCarLabels(
        threadsAction = nonBlankOr(labelsMap["threadsAction"], defaultLabels.threadsAction),
        threadsTitle = nonBlankOr(labelsMap["threadsTitle"], defaultLabels.threadsTitle),
        noThreadsText = nonBlankOr(labelsMap["noThreadsText"], defaultLabels.noThreadsText),
        newTopicAction = nonBlankOr(labelsMap["newTopicAction"], defaultLabels.newTopicAction),
        muteAction = nonBlankOr(labelsMap["muteAction"], defaultLabels.muteAction),
        resumeAction = nonBlankOr(labelsMap["resumeAction"], defaultLabels.resumeAction),
        primaryAction = nonBlankOr(labelsMap["primaryAction"], defaultLabels.primaryAction),
        disabledTitle = nonBlankOr(labelsMap["disabledTitle"], defaultLabels.disabledTitle),
        disabledMessage = nonBlankOr(labelsMap["disabledMessage"], defaultLabels.disabledMessage),
        connectingTitle = nonBlankOr(labelsMap["connectingTitle"], defaultLabels.connectingTitle),
        connectingMessage = nonBlankOr(labelsMap["connectingMessage"], defaultLabels.connectingMessage),
        retryAction = nonBlankOr(labelsMap["retryAction"], defaultLabels.retryAction),
        notificationChannelName = nonBlankOr(
          labelsMap["notificationChannelName"],
          defaultLabels.notificationChannelName,
        ),
        notificationActionEnd = nonBlankOr(
          labelsMap["notificationActionEnd"],
          defaultLabels.notificationActionEnd,
        ),
      )

      val rawThreads = map["threads"] as? List<*> ?: emptyList<Any?>()
      val threads = rawThreads.mapNotNull { entry ->
        val item = entry as? Map<*, *> ?: return@mapNotNull null
        val environmentId = (item["environmentId"] as? String)?.trim().orEmpty()
        val threadId = (item["threadId"] as? String)?.trim().orEmpty()
        if (environmentId.isEmpty() || threadId.isEmpty()) return@mapNotNull null
        HandsFreeCarThreadItem(
          environmentId = environmentId,
          threadId = threadId,
          projectId = (item["projectId"] as? String)?.trim().orEmpty(),
          project = nonBlankOr(item["project"] as? String, "Project"),
          title = nonBlankOr(item["title"] as? String, threadId),
          status = nonBlankOr(item["status"] as? String, "completed"),
          statusLabel = nonBlankOr(item["statusLabel"] as? String, ""),
          isFocused = item["isFocused"] as? Boolean ?: false,
        )
      }

      return HandsFreeCarSnapshot(
        enabled = map["enabled"] as? Boolean ?: false,
        connected = map["connected"] as? Boolean ?: false,
        phase = nonBlankOr(map["phase"] as? String, "ready"),
        phaseLabel = nonBlankOr(map["phaseLabel"] as? String, "Ready"),
        headerTitle = nonBlankOr(map["headerTitle"] as? String, "T3 Code"),
        focusLabel = nonBlankOr(map["focusLabel"] as? String, "Hands-Free"),
        subtitle = (map["subtitle"] as? String)?.trim().orEmpty(),
        error = (map["error"] as? String)?.trim()?.takeIf { it.isNotEmpty() },
        statusSummary = (map["statusSummary"] as? String)?.trim().orEmpty(),
        muted = map["muted"] as? Boolean ?: false,
        activeCount = numberToInt(map["activeCount"]),
        needsInputCount = numberToInt(map["needsInputCount"]),
        completedCount = numberToInt(map["completedCount"]),
        hasActiveTopic = map["hasActiveTopic"] as? Boolean ?: false,
        labels = labels,
        threads = threads,
      )
    }

    private fun nonBlankOr(value: String?, fallback: String): String {
      val trimmed = value?.trim()
      return if (trimmed.isNullOrEmpty()) fallback else trimmed
    }

    private fun numberToInt(value: Any?): Int = when (value) {
      is Int -> value
      is Long -> value.toInt()
      is Double -> value.toInt()
      is Float -> value.toInt()
      else -> 0
    }
  }
}
