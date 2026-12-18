package expo.modules.t3androidauto

import android.os.Bundle
import android.support.v4.media.MediaBrowserCompat
import android.support.v4.media.MediaDescriptionCompat
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.media.MediaBrowserServiceCompat
import java.util.concurrent.atomic.AtomicReference

/**
 * Android Auto MediaBrowserService bridge for Hands-Free mode.
 *
 * Declaring `<uses name="media" />` alongside `<uses name="template" />` allows sideloaded
 * builds (with Android Auto Developer Settings -> Unknown Sources) to appear directly in the
 * Android Auto launcher and car display while sharing the exact same [HandsFreeCarBridge] state
 * and JS [HandsFreeSession] controller.
 */
class HandsFreeMediaBrowserService : MediaBrowserServiceCompat() {
  internal var mediaSession: MediaSessionCompat? = null
    private set

  private var unsubscribeBridge: (() -> Unit)? = null
  private var notifiedCarStart = false

  override fun onCreate() {
    super.onCreate()
    val session = MediaSessionCompat(this, MEDIA_SESSION_TAG).apply {
      setCallback(createCallback())
      isActive = true
    }
    mediaSession = session
    activeSessionTokenRef.set(session.sessionToken)
    sessionToken = session.sessionToken

    unsubscribeBridge = HandsFreeCarBridge.addStateListener {
      syncFromBridge()
    }
    syncFromBridge()
  }

  override fun onDestroy() {
    unsubscribeBridge?.invoke()
    unsubscribeBridge = null
    if (notifiedCarStart) {
      notifiedCarStart = false
      HandsFreeCarBridge.onCarSessionStopped(applicationContext)
    }
    mediaSession?.let { session ->
      if (activeSessionTokenRef.get() == session.sessionToken) {
        activeSessionTokenRef.set(null)
      }
      session.isActive = false
      session.release()
    }
    mediaSession = null
    super.onDestroy()
  }

  override fun onGetRoot(
    clientPackageName: String,
    clientUid: Int,
    rootHints: Bundle?,
  ): BrowserRoot {
    ensureCarSessionActive()
    val extras = Bundle().apply {
      putBoolean(CONTENT_STYLE_SUPPORTED, true)
      putInt(CONTENT_STYLE_BROWSABLE_HINT, CONTENT_STYLE_LIST_ITEM_HINT_VALUE)
      putInt(CONTENT_STYLE_PLAYABLE_HINT, CONTENT_STYLE_LIST_ITEM_HINT_VALUE)
    }
    return BrowserRoot(ROOT_ID, extras)
  }

  private fun ensureCarSessionActive() {
    if (!notifiedCarStart) {
      notifiedCarStart = true
      HandsFreeCarBridge.onCarSessionStarted(applicationContext)
    } else if (!HandsFreeCarBridge.isJsAttached()) {
      HandsFreeCarBridge.ensureReactRuntimeStarted(applicationContext)
    }
  }

  override fun onLoadChildren(
    parentId: String,
    result: Result<MutableList<MediaBrowserCompat.MediaItem>>,
  ) {
    val snapshot = HandsFreeCarBridge.getSnapshot()
    val jsAttached = HandsFreeCarBridge.isJsAttached()
    val items = buildChildrenForParent(parentId, snapshot, jsAttached)
    result.sendResult(items.toMutableList())
  }

  private fun syncFromBridge() {
    val snapshot = HandsFreeCarBridge.getSnapshot()
    val jsAttached = HandsFreeCarBridge.isJsAttached()
    updateMediaSession(snapshot, jsAttached)
    notifyChildrenChanged(ROOT_ID)
    notifyChildrenChanged(TAB_CONTROLS)
    notifyChildrenChanged(TAB_THREADS)
  }

  private fun updateMediaSession(snapshot: HandsFreeCarSnapshot, jsAttached: Boolean) {
    val session = mediaSession ?: return
    val playbackState = when {
      !jsAttached -> PlaybackStateCompat.STATE_BUFFERING
      snapshot.phase in ACTIVE_PHASES -> PlaybackStateCompat.STATE_PLAYING
      else -> PlaybackStateCompat.STATE_PAUSED
    }

    val stateBuilder = PlaybackStateCompat.Builder()
      .setActions(
        PlaybackStateCompat.ACTION_PLAY or
          PlaybackStateCompat.ACTION_PAUSE or
          PlaybackStateCompat.ACTION_PLAY_PAUSE or
          PlaybackStateCompat.ACTION_STOP or
          PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
          PlaybackStateCompat.ACTION_PLAY_FROM_MEDIA_ID,
      )
      .setState(playbackState, PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, 1.0f)

    if (jsAttached && snapshot.enabled) {
      val muteTitle = if (snapshot.muted) snapshot.labels.resumeAction else snapshot.labels.muteAction
      val muteIcon = if (snapshot.muted) {
        android.R.drawable.ic_lock_silent_mode_off
      } else {
        android.R.drawable.ic_lock_silent_mode
      }
      stateBuilder.addCustomAction(
        PlaybackStateCompat.CustomAction.Builder(CUSTOM_ACTION_TOGGLE_MUTE, muteTitle, muteIcon)
          .build(),
      )
      stateBuilder.addCustomAction(
        PlaybackStateCompat.CustomAction.Builder(
          CUSTOM_ACTION_RESET_TOPIC,
          snapshot.labels.newTopicAction,
          android.R.drawable.ic_menu_revert,
        ).build(),
      )
    }

    session.setPlaybackState(stateBuilder.build())

    val title = when {
      !jsAttached -> snapshot.labels.connectingTitle
      !snapshot.enabled -> snapshot.labels.disabledTitle
      else -> "${snapshot.phaseLabel} · ${snapshot.headerTitle}"
    }
    val subtitle = when {
      !jsAttached -> snapshot.labels.connectingMessage
      !snapshot.enabled -> snapshot.labels.disabledMessage
      else -> snapshot.error
        ?: snapshot.subtitle.takeIf { it.isNotEmpty() }
        ?: snapshot.statusSummary.takeIf { it.isNotEmpty() }
        ?: snapshot.focusLabel
    }

    val metadata = MediaMetadataCompat.Builder()
      .putString(MediaMetadataCompat.METADATA_KEY_MEDIA_ID, ITEM_SPEAK)
      .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
      .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, subtitle)
      .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, snapshot.focusLabel)
      .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_TITLE, title)
      .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE, subtitle)
      .build()
    session.setMetadata(metadata)
  }

  private fun createCallback(): MediaSessionCompat.Callback {
    val baseCallback = HandsFreeForegroundService.createMediaSessionCallback { command, payload ->
      ensureCarSessionActive()
      HandsFreeCarBridge.dispatchCommand(command, payload + ("source" to "android_auto_media"))
    }
    return object : MediaSessionCompat.Callback() {
      override fun onPlay() = baseCallback.onPlay()
      override fun onPause() = baseCallback.onPause()
      override fun onStop() = baseCallback.onStop()
      override fun onMediaButtonEvent(mediaButtonEvent: android.content.Intent): Boolean =
        baseCallback.onMediaButtonEvent(mediaButtonEvent)

      override fun onSkipToNext() {
        ensureCarSessionActive()
        HandsFreeCarBridge.dispatchCommand("reset_topic", mapOf("source" to "android_auto_media"))
      }

      override fun onCustomAction(action: String?, extras: Bundle?) {
        handleCustomAction(action)
      }

      override fun onPlayFromMediaId(mediaId: String?, extras: Bundle?) {
        handlePlayFromMediaId(mediaId)
      }
    }
  }

  internal fun handleCustomAction(action: String?) {
    ensureCarSessionActive()
    when (action) {
      CUSTOM_ACTION_TOGGLE_MUTE -> {
        HandsFreeCarBridge.dispatchCommand("toggle_mute", mapOf("source" to "android_auto_media"))
      }
      CUSTOM_ACTION_RESET_TOPIC -> {
        HandsFreeCarBridge.dispatchCommand("reset_topic", mapOf("source" to "android_auto_media"))
      }
    }
  }

  internal fun handlePlayFromMediaId(mediaId: String?) {
    if (mediaId.isNullOrBlank()) return
    ensureCarSessionActive()
    when {
      mediaId == ITEM_SPEAK -> {
        HandsFreeCarBridge.dispatchCommand("primary_tap", mapOf("source" to "android_auto_media"))
      }
      mediaId == ITEM_MUTE -> {
        HandsFreeCarBridge.dispatchCommand("toggle_mute", mapOf("source" to "android_auto_media"))
      }
      mediaId == ITEM_NEW_TOPIC -> {
        HandsFreeCarBridge.dispatchCommand("reset_topic", mapOf("source" to "android_auto_media"))
      }
      mediaId == ITEM_RETRY -> {
        HandsFreeCarBridge.ensureReactRuntimeStarted(applicationContext)
        syncFromBridge()
      }
      mediaId.startsWith(THREAD_ITEM_PREFIX) -> {
        val parsed = parseThreadMediaId(mediaId) ?: return
        HandsFreeCarBridge.dispatchCommand(
          "select_thread",
          mapOf(
            "source" to "android_auto_media",
            "environmentId" to parsed.first,
            "threadId" to parsed.second,
          ),
        )
      }
    }
  }

  companion object {
    const val ROOT_ID = "t3_hands_free_root"
    const val TAB_CONTROLS = "t3_hands_free_controls"
    const val TAB_THREADS = "t3_hands_free_threads"

    const val ITEM_SPEAK = "t3_hf_speak"
    const val ITEM_MUTE = "t3_hf_mute"
    const val ITEM_NEW_TOPIC = "t3_hf_new_topic"
    const val ITEM_RETRY = "t3_hf_retry"
    const val ITEM_DISABLED = "t3_hf_disabled"
    const val ITEM_EMPTY_THREADS = "t3_hf_empty_threads"
    const val THREAD_ITEM_PREFIX = "t3_hf_thread:"

    const val CUSTOM_ACTION_TOGGLE_MUTE = "expo.modules.t3androidauto.CUSTOM_TOGGLE_MUTE"
    const val CUSTOM_ACTION_RESET_TOPIC = "expo.modules.t3androidauto.CUSTOM_RESET_TOPIC"

    private const val MEDIA_SESSION_TAG = "T3HandsFreeAutoMediaSession"
    private const val CONTENT_STYLE_SUPPORTED = "android.media.browse.CONTENT_STYLE_SUPPORTED"
    private const val CONTENT_STYLE_BROWSABLE_HINT = "android.media.browse.CONTENT_STYLE_BROWSABLE_HINT"
    private const val CONTENT_STYLE_PLAYABLE_HINT = "android.media.browse.CONTENT_STYLE_PLAYABLE_HINT"
    private const val CONTENT_STYLE_LIST_ITEM_HINT_VALUE = 1

    private val ACTIVE_PHASES = setOf("speaking", "listening", "auto_listen", "thinking", "processing_input")
    private val activeSessionTokenRef = AtomicReference<MediaSessionCompat.Token?>(null)

    fun activeSessionToken(): MediaSessionCompat.Token? = activeSessionTokenRef.get()

    internal fun buildThreadMediaId(environmentId: String, threadId: String): String =
      "$THREAD_ITEM_PREFIX$environmentId/$threadId"

    internal fun parseThreadMediaId(mediaId: String): Pair<String, String>? {
      if (!mediaId.startsWith(THREAD_ITEM_PREFIX)) return null
      val rest = mediaId.removePrefix(THREAD_ITEM_PREFIX)
      val separator = rest.indexOf('/')
      if (separator <= 0 || separator >= rest.length - 1) return null
      return rest.substring(0, separator) to rest.substring(separator + 1)
    }

    internal fun buildChildrenForParent(
      parentId: String,
      snapshot: HandsFreeCarSnapshot,
      jsAttached: Boolean,
    ): List<MediaBrowserCompat.MediaItem> {
      return when (parentId) {
        ROOT_ID -> listOf(
          browsableItem(
            id = TAB_CONTROLS,
            title = "Hands-Free",
            subtitle = if (jsAttached) snapshot.phaseLabel else snapshot.labels.connectingTitle,
          ),
          browsableItem(
            id = TAB_THREADS,
            title = snapshot.labels.threadsTitle,
            subtitle = snapshot.statusSummary.ifEmpty { snapshot.headerTitle },
          ),
        )
        TAB_CONTROLS -> buildControlItems(snapshot, jsAttached)
        TAB_THREADS -> buildThreadItems(snapshot, jsAttached)
        else -> emptyList()
      }
    }

    private fun buildControlItems(
      snapshot: HandsFreeCarSnapshot,
      jsAttached: Boolean,
    ): List<MediaBrowserCompat.MediaItem> {
      if (!jsAttached) {
        return listOf(
          playableItem(
            id = ITEM_RETRY,
            title = snapshot.labels.connectingTitle,
            subtitle = snapshot.labels.connectingMessage,
          ),
        )
      }
      if (!snapshot.enabled) {
        return listOf(
          playableItem(
            id = ITEM_DISABLED,
            title = snapshot.labels.disabledTitle,
            subtitle = snapshot.labels.disabledMessage,
          ),
        )
      }
      val primaryLine = snapshot.error
        ?: snapshot.subtitle.takeIf { it.isNotEmpty() }
        ?: snapshot.statusSummary.takeIf { it.isNotEmpty() }
        ?: snapshot.focusLabel
      val muteTitle = if (snapshot.muted) snapshot.labels.resumeAction else snapshot.labels.muteAction

      return listOf(
        playableItem(
          id = ITEM_SPEAK,
          title = "${snapshot.labels.primaryAction} · ${snapshot.phaseLabel}",
          subtitle = primaryLine,
        ),
        playableItem(
          id = ITEM_MUTE,
          title = muteTitle,
          subtitle = snapshot.statusSummary.ifEmpty { snapshot.headerTitle },
        ),
        playableItem(
          id = ITEM_NEW_TOPIC,
          title = snapshot.labels.newTopicAction,
          subtitle = snapshot.focusLabel,
        ),
      )
    }

    private fun buildThreadItems(
      snapshot: HandsFreeCarSnapshot,
      jsAttached: Boolean,
    ): List<MediaBrowserCompat.MediaItem> {
      if (!jsAttached) {
        return listOf(
          playableItem(
            id = ITEM_RETRY,
            title = snapshot.labels.connectingTitle,
            subtitle = snapshot.labels.connectingMessage,
          ),
        )
      }
      if (!snapshot.enabled) {
        return listOf(
          playableItem(
            id = ITEM_DISABLED,
            title = snapshot.labels.disabledTitle,
            subtitle = snapshot.labels.disabledMessage,
          ),
        )
      }
      if (snapshot.threads.isEmpty()) {
        return listOf(
          playableItem(
            id = ITEM_EMPTY_THREADS,
            title = snapshot.labels.noThreadsText,
            subtitle = snapshot.headerTitle,
          ),
        )
      }
      return snapshot.threads.take(HandsFreeThreadsScreen.MAX_VISIBLE_THREADS).map { thread ->
        val prefix = if (thread.isFocused) "• " else ""
        val subtitle = if (thread.statusLabel.isNotEmpty()) {
          "${thread.project} · ${thread.statusLabel}"
        } else {
          thread.project
        }
        playableItem(
          id = buildThreadMediaId(thread.environmentId, thread.threadId),
          title = "$prefix${thread.title}",
          subtitle = subtitle,
        )
      }
    }

    private fun browsableItem(
      id: String,
      title: String,
      subtitle: String,
    ): MediaBrowserCompat.MediaItem {
      val description = MediaDescriptionCompat.Builder()
        .setMediaId(id)
        .setTitle(title)
        .setSubtitle(subtitle)
        .build()
      return MediaBrowserCompat.MediaItem(description, MediaBrowserCompat.MediaItem.FLAG_BROWSABLE)
    }

    private fun playableItem(
      id: String,
      title: String,
      subtitle: String,
    ): MediaBrowserCompat.MediaItem {
      val description = MediaDescriptionCompat.Builder()
        .setMediaId(id)
        .setTitle(title)
        .setSubtitle(subtitle)
        .build()
      return MediaBrowserCompat.MediaItem(description, MediaBrowserCompat.MediaItem.FLAG_PLAYABLE)
    }
  }
}
