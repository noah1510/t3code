package expo.modules.t3androidauto

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import android.view.KeyEvent
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.media.app.NotificationCompat as MediaNotificationCompat
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Foreground service that keeps WebSocket, audio, timers, and [MediaSessionCompat] alive
 * while Hands-Free is active (including with a locked phone screen on Android Auto).
 */
class HandsFreeForegroundService : Service() {
  internal var mediaSession: MediaSessionCompat? = null
    private set

  private var unsubscribeBridge: (() -> Unit)? = null
  private var includeMicrophone = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    setupMediaSession()
    unsubscribeBridge = HandsFreeCarBridge.addStateListener {
      refreshPresentation()
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        running.set(false)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_PRIMARY_TAP -> {
        HandsFreeCarBridge.dispatchCommand("primary_tap", mapOf("source" to "notification"))
        refreshPresentation()
        return START_STICKY
      }
      ACTION_END_SESSION -> {
        HandsFreeCarBridge.dispatchCommand("end_session", mapOf("source" to "notification"))
        running.set(false)
        stopSelf()
        return START_NOT_STICKY
      }
      else -> {
        includeMicrophone = intent?.getBooleanExtra(EXTRA_INCLUDE_MICROPHONE, includeMicrophone)
          ?: includeMicrophone
        running.set(true)
        promoteToForeground()
        updateMediaSessionState(HandsFreeCarBridge.getSnapshot())
        return START_STICKY
      }
    }
  }

  override fun onDestroy() {
    running.set(false)
    unsubscribeBridge?.invoke()
    unsubscribeBridge = null
    mediaSession?.let { session ->
      session.isActive = false
      session.release()
    }
    mediaSession = null
    super.onDestroy()
  }

  private fun setupMediaSession() {
    val session = MediaSessionCompat(this, MEDIA_SESSION_TAG)
    session.setCallback(createMediaSessionCallback())
    session.isActive = true
    mediaSession = session
    updateMediaSessionState(HandsFreeCarBridge.getSnapshot())
  }

  private fun refreshPresentation() {
    val snapshot = HandsFreeCarBridge.getSnapshot()
    updateMediaSessionState(snapshot)
    if (!running.get()) return
    ensureNotificationChannel(this, snapshot.labels.notificationChannelName)
    val manager = getSystemService(NotificationManager::class.java)
    manager?.notify(NOTIFICATION_ID, buildNotification(snapshot))
  }

  private fun promoteToForeground() {
    val snapshot = HandsFreeCarBridge.getSnapshot()
    ensureNotificationChannel(this, snapshot.labels.notificationChannelName)
    val notification = buildNotification(snapshot)
    val hasRecordPermission =
      ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
        PackageManager.PERMISSION_GRANTED
    val fgsType = resolveForegroundServiceType(
      sdkInt = Build.VERSION.SDK_INT,
      includeMicrophone = includeMicrophone,
      hasRecordAudioPermission = hasRecordPermission,
    )

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        try {
          startForeground(NOTIFICATION_ID, notification, fgsType)
        } catch (_: SecurityException) {
          // Android 14+ may deny starting a microphone FGS from background; fall back to mediaPlayback.
          startForeground(
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
          )
        }
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (_: Exception) {
      // Keep running if foreground promotion is restricted by OS background launch rules.
    }
  }

  private fun updateMediaSessionState(snapshot: HandsFreeCarSnapshot) {
    val session = mediaSession ?: return
    val playbackState = when (snapshot.phase) {
      "speaking", "listening", "auto_listen", "thinking", "processing_input" ->
        PlaybackStateCompat.STATE_PLAYING
      else -> PlaybackStateCompat.STATE_PAUSED
    }
    val state = PlaybackStateCompat.Builder()
      .setActions(
        PlaybackStateCompat.ACTION_PLAY or
          PlaybackStateCompat.ACTION_PAUSE or
          PlaybackStateCompat.ACTION_PLAY_PAUSE or
          PlaybackStateCompat.ACTION_STOP,
      )
      .setState(playbackState, PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, 1.0f)
      .build()
    session.setPlaybackState(state)

    val metadata = MediaMetadataCompat.Builder()
      .putString(MediaMetadataCompat.METADATA_KEY_TITLE, snapshot.headerTitle)
      .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, snapshot.phaseLabel)
      .putString(
        MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE,
        snapshot.subtitle.ifEmpty { snapshot.focusLabel },
      )
      .build()
    session.setMetadata(metadata)
  }

  private fun buildNotification(snapshot: HandsFreeCarSnapshot): Notification {
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
    val contentIntent = launchIntent?.let {
      PendingIntent.getActivity(
        this,
        NOTIFICATION_ID,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }

    val primaryTapIntent = PendingIntent.getService(
      this,
      NOTIFICATION_ID + 1,
      Intent(this, HandsFreeForegroundService::class.java).setAction(ACTION_PRIMARY_TAP),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val endIntent = PendingIntent.getService(
      this,
      NOTIFICATION_ID + 2,
      Intent(this, HandsFreeForegroundService::class.java).setAction(ACTION_END_SESSION),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    val iconRes = applicationInfo.icon.takeIf { it != 0 }
      ?: android.R.drawable.ic_btn_speak_now
    val contentText = snapshot.error
      ?: snapshot.subtitle.takeIf { it.isNotEmpty() }
      ?: snapshot.statusSummary.takeIf { it.isNotEmpty() }
      ?: snapshot.focusLabel

    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(iconRes)
      .setContentTitle("${snapshot.headerTitle} · ${snapshot.phaseLabel}")
      .setContentText(contentText)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .addAction(0, snapshot.labels.primaryAction, primaryTapIntent)
      .addAction(0, snapshot.labels.notificationActionEnd, endIntent)

    if (contentIntent != null) {
      builder.setContentIntent(contentIntent)
    }
    val sessionToken = HandsFreeMediaBrowserService.activeSessionToken() ?: mediaSession?.sessionToken
    sessionToken?.let { token ->
      builder.setStyle(
        MediaNotificationCompat.MediaStyle()
          .setMediaSession(token)
          .setShowActionsInCompactView(0, 1),
      )
    }

    return builder.build()
  }

  companion object {
    const val ACTION_START = "expo.modules.t3androidauto.ACTION_START"
    const val ACTION_STOP = "expo.modules.t3androidauto.ACTION_STOP"
    const val ACTION_PRIMARY_TAP = "expo.modules.t3androidauto.ACTION_PRIMARY_TAP"
    const val ACTION_END_SESSION = "expo.modules.t3androidauto.ACTION_END_SESSION"
    const val EXTRA_INCLUDE_MICROPHONE = "includeMicrophone"

    const val CHANNEL_ID = "t3_hands_free_session"
    const val NOTIFICATION_ID = 47330
    private const val MEDIA_SESSION_TAG = "T3HandsFreeMediaSession"

    private val running = AtomicBoolean(false)

    fun isRunning(): Boolean = running.get()

    internal fun createMediaSessionCallback(
      dispatcher: (String, Map<String, Any?>) -> Unit = { command, payload ->
        HandsFreeCarBridge.dispatchCommand(command, payload)
      },
    ): MediaSessionCompat.Callback = object : MediaSessionCompat.Callback() {
      override fun onPlay() {
        dispatcher("primary_tap", mapOf("source" to "media_button"))
      }

      override fun onPause() {
        dispatcher("primary_tap", mapOf("source" to "media_button"))
      }

      override fun onStop() {
        dispatcher("cancel", mapOf("source" to "media_button"))
      }

      override fun onMediaButtonEvent(mediaButtonEvent: Intent): Boolean {
        val keyEvent = IntentCompat.getParcelableExtra(
          mediaButtonEvent,
          Intent.EXTRA_KEY_EVENT,
          KeyEvent::class.java,
        ) ?: return super.onMediaButtonEvent(mediaButtonEvent)

        return when (keyEvent.keyCode) {
          KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
          KeyEvent.KEYCODE_HEADSETHOOK,
          KeyEvent.KEYCODE_MEDIA_PLAY,
          KeyEvent.KEYCODE_MEDIA_PAUSE,
          -> {
            if (keyEvent.action == KeyEvent.ACTION_DOWN && keyEvent.repeatCount == 0) {
              dispatcher("primary_tap", mapOf("source" to "media_button"))
            }
            true
          }
          KeyEvent.KEYCODE_MEDIA_STOP -> {
            if (keyEvent.action == KeyEvent.ACTION_DOWN && keyEvent.repeatCount == 0) {
              dispatcher("cancel", mapOf("source" to "media_button"))
            }
            true
          }
          else -> super.onMediaButtonEvent(mediaButtonEvent)
        }
      }
    }

    internal fun resolveForegroundServiceType(
      sdkInt: Int,
      includeMicrophone: Boolean,
      hasRecordAudioPermission: Boolean,
    ): Int {
      if (sdkInt < Build.VERSION_CODES.Q) return 0
      val mediaPlayback = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
      return if (
        includeMicrophone &&
        hasRecordAudioPermission &&
        sdkInt >= Build.VERSION_CODES.R
      ) {
        mediaPlayback or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      } else {
        mediaPlayback
      }
    }

    fun start(context: Context, includeMicrophone: Boolean): Boolean {
      val intent = Intent(context, HandsFreeForegroundService::class.java).apply {
        action = ACTION_START
        putExtra(EXTRA_INCLUDE_MICROPHONE, includeMicrophone)
      }
      return try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
        true
      } catch (_: Exception) {
        try {
          context.startService(intent)
          true
        } catch (_: Exception) {
          false
        }
      }
    }

    fun stop(context: Context) {
      running.set(false)
      try {
        context.stopService(Intent(context, HandsFreeForegroundService::class.java))
      } catch (_: Exception) {
        // Ignore if service was not running.
      }
    }

    private fun ensureNotificationChannel(context: Context, channelName: String) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val manager = context.getSystemService(NotificationManager::class.java) ?: return
      if (manager.getNotificationChannel(CHANNEL_ID) != null) return
      val channel = NotificationChannel(
        CHANNEL_ID,
        channelName.ifBlank { "Hands-Free session" },
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        setShowBadge(false)
      }
      manager.createNotificationChannel(channel)
    }
  }
}
