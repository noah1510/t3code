const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withDangerousMod } = require("expo/config-plugins");

const AUTOMOTIVE_APP_DESC = `<?xml version="1.0" encoding="utf-8"?>
<automotiveApp>
  <uses name="media" />
  <uses name="template" />
</automotiveApp>
`;

const REQUIRED_PERMISSIONS = [
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_MICROPHONE",
  "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
  "android.permission.BLUETOOTH_CONNECT",
  "android.permission.MODIFY_AUDIO_SETTINGS",
];

const CAR_APP_SERVICE_NAME = "expo.modules.t3androidauto.HandsFreeCarAppService";
const MEDIA_BROWSER_SERVICE_NAME = "expo.modules.t3androidauto.HandsFreeMediaBrowserService";
const FOREGROUND_SERVICE_NAME = "expo.modules.t3androidauto.HandsFreeForegroundService";

function ensurePermission(manifest, permissionName) {
  manifest["uses-permission"] ??= [];
  const exists = manifest["uses-permission"].some(
    (entry) => entry?.$?.["android:name"] === permissionName,
  );
  if (!exists) {
    manifest["uses-permission"].push({
      $: { "android:name": permissionName },
    });
  }
}

function upsertMetaData(application, name, attrs) {
  application["meta-data"] ??= [];
  const existing = application["meta-data"].find((entry) => entry?.$?.["android:name"] === name);
  if (existing) {
    existing.$ = { "android:name": name, ...attrs };
  } else {
    application["meta-data"].push({
      $: { "android:name": name, ...attrs },
    });
  }
}

function upsertService(application, serviceName, definition) {
  application.service ??= [];
  const index = application.service.findIndex(
    (entry) => entry?.$?.["android:name"] === serviceName,
  );
  if (index >= 0) {
    application.service[index] = definition;
  } else {
    application.service.push(definition);
  }
}

function withAndroidAutoManifest(config) {
  return withAndroidManifest(config, (nextConfig) => {
    const manifest = nextConfig.modResults.manifest;
    const application = manifest.application?.[0];

    if (application == null) {
      throw new Error(
        "AndroidManifest.xml is missing the application element required for Android Auto.",
      );
    }

    for (const permission of REQUIRED_PERMISSIONS) {
      ensurePermission(manifest, permission);
    }

    upsertMetaData(application, "com.google.android.gms.car.application", {
      "android:resource": "@xml/automotive_app_desc",
    });
    upsertMetaData(application, "androidx.car.app.minCarApiLevel", {
      "android:value": "1",
    });

    upsertService(application, CAR_APP_SERVICE_NAME, {
      $: {
        "android:name": CAR_APP_SERVICE_NAME,
        "android:exported": "true",
        "android:label": "@string/app_name",
      },
      "intent-filter": [
        {
          action: [{ $: { "android:name": "androidx.car.app.CarAppService" } }],
          category: [{ $: { "android:name": "androidx.car.app.category.IOT" } }],
        },
      ],
    });

    upsertService(application, MEDIA_BROWSER_SERVICE_NAME, {
      $: {
        "android:name": MEDIA_BROWSER_SERVICE_NAME,
        "android:exported": "true",
        "android:label": "@string/app_name",
      },
      "intent-filter": [
        {
          action: [{ $: { "android:name": "android.media.browse.MediaBrowserService" } }],
        },
      ],
    });

    upsertService(application, FOREGROUND_SERVICE_NAME, {
      $: {
        "android:name": FOREGROUND_SERVICE_NAME,
        "android:exported": "false",
        "android:stopWithTask": "false",
        "android:foregroundServiceType": "microphone|mediaPlayback",
      },
    });

    return nextConfig;
  });
}

function withAndroidAutoDescriptorResource(config) {
  return withDangerousMod(config, [
    "android",
    async (nextConfig) => {
      const xmlDir = path.join(
        nextConfig.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "xml",
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "automotive_app_desc.xml"), AUTOMOTIVE_APP_DESC);
      return nextConfig;
    },
  ]);
}

module.exports = function withAndroidAuto(config) {
  return withAndroidAutoDescriptorResource(withAndroidAutoManifest(config));
};
