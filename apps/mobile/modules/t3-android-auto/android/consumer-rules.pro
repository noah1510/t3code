# Keep Android Auto Car App Library services, sessions, screens, and media session callbacks.
-keep class expo.modules.t3androidauto.HandsFreeCarAppService { *; }
-keep class expo.modules.t3androidauto.HandsFreeCarSession { *; }
-keep class expo.modules.t3androidauto.HandsFreeCarScreen { *; }
-keep class expo.modules.t3androidauto.HandsFreeThreadsScreen { *; }
-keep class expo.modules.t3androidauto.HandsFreeForegroundService { *; }
-keep class expo.modules.t3androidauto.T3AndroidAutoModule { *; }
-keep class androidx.car.app.** { *; }
-keep interface androidx.car.app.** { *; }
-keep class android.support.v4.media.** { *; }
