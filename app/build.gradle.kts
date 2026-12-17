plugins {
    id("com.android.application")
}

android {
    namespace = "com.cmg.erie"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.cmg.erie"
        minSdk = 26
        targetSdk = 34
        versionCode = 46
        versionName = "0.3.25"
    }

    // Release signing comes only from the environment (CI secrets), never from
    // the repo. Without CMG_KEYSTORE_FILE a release build is left unsigned.
    val releaseKeystore: String? = System.getenv("CMG_KEYSTORE_FILE")?.takeIf { it.isNotBlank() }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storeType = "pkcs12"
                storePassword = System.getenv("CMG_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("CMG_KEY_ALIAS")
                keyPassword = System.getenv("CMG_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        debug { isMinifyEnabled = false }
        release {
            // R8 stays off: the WebView loads plain JS and talks to Java through
            // the @JavascriptInterface bridge, and the APK is only ~2 MB.
            isMinifyEnabled = false
            if (releaseKeystore != null) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.core:core:1.13.1")
}
