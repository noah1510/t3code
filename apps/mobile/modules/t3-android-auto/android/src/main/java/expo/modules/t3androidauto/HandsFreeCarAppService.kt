package expo.modules.t3androidauto

import android.content.Intent
import android.content.pm.ApplicationInfo
import androidx.car.app.CarAppService
import androidx.car.app.Screen
import androidx.car.app.Session
import androidx.car.app.validation.HostValidator
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner

class HandsFreeCarAppService : CarAppService() {
  override fun createHostValidator(): HostValidator {
    return if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
      HostValidator.ALLOW_ALL_HOSTS_VALIDATOR
    } else {
      HostValidator.Builder(applicationContext)
        .addAllowedHosts(androidx.car.app.R.array.hosts_allowlist_sample)
        .build()
    }
  }

  override fun onCreateSession(): Session = HandsFreeCarSession()
}

class HandsFreeCarSession : Session() {
  private var notifiedStart = false

  private val sessionLifecycleObserver = object : DefaultLifecycleObserver {
    override fun onCreate(owner: LifecycleOwner) {
      if (!notifiedStart) {
        notifiedStart = true
        HandsFreeCarBridge.onCarSessionStarted(carContext.applicationContext)
      }
    }

    override fun onDestroy(owner: LifecycleOwner) {
      if (notifiedStart) {
        notifiedStart = false
        HandsFreeCarBridge.onCarSessionStopped(carContext.applicationContext)
      }
    }
  }

  init {
    lifecycle.addObserver(sessionLifecycleObserver)
  }

  override fun onCreateScreen(intent: Intent): Screen {
    if (!notifiedStart) {
      notifiedStart = true
      HandsFreeCarBridge.onCarSessionStarted(carContext.applicationContext)
    }
    return HandsFreeCarScreen(carContext)
  }
}
