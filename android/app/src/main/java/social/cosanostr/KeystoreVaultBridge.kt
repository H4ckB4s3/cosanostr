package social.cosanostr

import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.MediaStore
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.net.InetAddress
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class KeystoreVaultBridge(
    private val activity: MainActivity,
    private val webView: WebView
) {
    private val appContext: Context = activity.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newCachedThreadPool()
    private val wsMap = ConcurrentHashMap<String, WebSocket>()

    private val masterKey = MasterKey.Builder(appContext)
        .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
        .build()

    private val prefs = EncryptedSharedPreferences.create(
        appContext,
        "cosanostr_hardware_vault",
        masterKey,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
    )

    private val baseWsClient = OkHttpClient.Builder()
        .pingInterval(25, TimeUnit.SECONDS)
        .connectTimeout(7, TimeUnit.SECONDS)
        .build()

    @JavascriptInterface
    fun saveVaultJson(vaultJson: String): Boolean {
        prefs.edit().putString("vault_json", vaultJson).apply()
        return true
    }

    @JavascriptInterface
    fun loadVaultJson(): String {
        return prefs.getString("vault_json", "") ?: ""
    }

    @JavascriptInterface
    fun clearVault(): Boolean {
        prefs.edit().remove("vault_json").apply()
        return true
    }

    @JavascriptInterface
    fun callApiAsync(reqId: String, method: String, path: String, bodyJson: String) {
        ioExecutor.execute {
            val (status, respBody) = NativeDnsEngine.handleApiRequest(method, path, bodyJson)
            val js = "window.__cosanostrNativeCallback && window.__cosanostrNativeCallback(" +
                JSONObject.quote(reqId) + "," + status + "," + JSONObject.quote(respBody) + ");"
            mainHandler.post {
                webView.evaluateJavascript(js, null)
            }
        }
    }

    @JavascriptInterface
    fun openNativeWebSocket(wsId: String, url: String, resolvedIp: String, hostHeader: String) {
        val targetHost = runCatching { URI(url).host }.getOrNull().orEmpty()
        val client = if (resolvedIp.isNotBlank() && targetHost.isNotBlank()) {
            baseWsClient.newBuilder()
                .dns(object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> {
                        return if (hostname.equals(targetHost, ignoreCase = true)) {
                            listOf(InetAddress.getByName(resolvedIp))
                        } else {
                            Dns.SYSTEM.lookup(hostname)
                        }
                    }
                })
                .build()
        } else {
            baseWsClient
        }

        val reqBuilder = Request.Builder().url(url)
        if (hostHeader.isNotBlank()) {
            reqBuilder.header("Host", hostHeader)
        }
        val socket = client.newWebSocket(reqBuilder.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                emitWsEvent(wsId, "open", "")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                emitWsEvent(wsId, "message", text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, reason)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                wsMap.remove(wsId)
                emitWsEvent(wsId, "close", reason)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                wsMap.remove(wsId)
                emitWsEvent(wsId, "error", t.message ?: "Connection failed")
                emitWsEvent(wsId, "close", t.message ?: "Connection failed")
            }
        })
        wsMap[wsId] = socket
    }

    @JavascriptInterface
    fun sendNativeWebSocket(wsId: String, data: String) {
        wsMap[wsId]?.send(data)
    }

    @JavascriptInterface
    fun closeNativeWebSocket(wsId: String, code: Int, reason: String) {
        wsMap.remove(wsId)?.close(code.coerceIn(1000, 4999), reason)
    }

    private fun emitWsEvent(wsId: String, eventType: String, payload: String) {
        val js = "window.__cosanostrNativeWsEvent && window.__cosanostrNativeWsEvent(" +
            JSONObject.quote(wsId) + "," +
            JSONObject.quote(eventType) + "," +
            JSONObject.quote(payload) + ");"
        mainHandler.post {
            webView.evaluateJavascript(js, null)
        }
    }

    @JavascriptInterface
    fun startRelayService(pubHex: String): Boolean {
        return runCatching {
            val intent = Intent(appContext, NostrRelayService::class.java).apply {
                putExtra(NostrRelayService.EXTRA_PUB_HEX, pubHex)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                appContext.startForegroundService(intent)
            } else {
                appContext.startService(intent)
            }
            true
        }.getOrElse { false }
    }

    @JavascriptInterface
    fun stopRelayService(): Boolean {
        return runCatching {
            appContext.stopService(Intent(appContext, NostrRelayService::class.java))
            true
        }.getOrElse { false }
    }

    @JavascriptInterface
    fun saveTextFile(filename: String, mimeType: String, content: String): Boolean {
        val safeName = filename
            .replace(Regex("[^a-zA-Z0-9._-]"), "_")
            .ifBlank { "cosanostr-backup.txt" }
        val cleanMime = mimeType.substringBefore(';').ifBlank { "text/plain" }
        val bytes = content.toByteArray(Charsets.UTF_8)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val savedViaMediaStore = runCatching {
                val resolver = appContext.contentResolver
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                    put(MediaStore.MediaColumns.MIME_TYPE, cleanMime)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: return@runCatching false
                try {
                    resolver.openOutputStream(uri)?.use { out ->
                        out.write(bytes)
                        out.flush()
                    } ?: return@runCatching false
                    values.clear()
                    values.put(MediaStore.MediaColumns.IS_PENDING, 0)
                    resolver.update(uri, values, null, null)
                    true
                } catch (e: Exception) {
                    resolver.delete(uri, null, null)
                    false
                }
            }.getOrElse { false }

            if (savedViaMediaStore) {
                return true
            }
        }

        mainHandler.post {
            activity.launchSaveDocumentPicker(safeName, cleanMime, content)
        }
        return true
    }

    @JavascriptInterface
    fun shareText(title: String, text: String): Boolean {
        return runCatching {
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_SUBJECT, title)
                putExtra(Intent.EXTRA_TEXT, text)
            }
            val chooser = Intent.createChooser(send, title).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(chooser)
            true
        }.getOrElse { false }
    }

    @JavascriptInterface
    fun vibrateLight() {
        runCatching {
            val vib = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vm = appContext.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
                vm?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                appContext.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                vib?.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_CLICK))
            } else {
                @Suppress("DEPRECATION")
                vib?.vibrate(14L)
            }
        }
    }

    @JavascriptInterface
    fun setThemeBar(isDark: Boolean) {
        mainHandler.post {
            activity.applySystemBarsTheme(isDark)
        }
    }

    @JavascriptInterface
    fun openExternalUrl(url: String): Boolean {
        return runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
            true
        }.getOrElse { false }
    }

    @JavascriptInterface
    fun copyText(text: String): Boolean {
        return runCatching {
            val cm = appContext.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                ?: return false
            cm.setPrimaryClip(ClipData.newPlainText("Cosa Nostr", text))
            true
        }.getOrElse { false }
    }

    @JavascriptInterface
    fun getNip55SignersJson(): String {
        val arr = JSONArray()
        for ((pkg, label) in activity.queryInstalledNip55Signers()) {
            arr.put(JSONObject().apply {
                put("packageName", pkg)
                put("label", label)
            })
        }
        return arr.toString()
    }

    @JavascriptInterface
    fun callNip55Async(
        reqId: String,
        methodType: String,
        payload: String,
        extraParam: String,
        currentUser: String,
        packageName: String
    ) {
        ioExecutor.execute {
            if (methodType != "get_public_key" && packageName.isNotBlank()) {
                val authoritySuffix = when (methodType) {
                    "sign_event" -> "SIGN_EVENT"
                    "nip04_encrypt" -> "NIP04_ENCRYPT"
                    "nip04_decrypt" -> "NIP04_DECRYPT"
                    "nip44_encrypt" -> "NIP44_ENCRYPT"
                    "nip44_decrypt" -> "NIP44_DECRYPT"
                    else -> ""
                }
                if (authoritySuffix.isNotEmpty()) {
                    val bgResult = runCatching {
                        val contentUri = Uri.parse("content://$packageName.$authoritySuffix")
                        val projection = when (methodType) {
                            "sign_event" -> arrayOf(payload, "", currentUser)
                            else -> arrayOf(payload, extraParam, currentUser)
                        }
                        appContext.contentResolver.query(contentUri, projection, null, null, null)?.use { cursor ->
                            if (cursor.getColumnIndex("rejected") >= 0) {
                                return@runCatching JSONObject().apply {
                                    put("ok", false)
                                    put("error", "Rejected by external signer")
                                }
                            }
                            if (cursor.moveToFirst()) {
                                val resIdx = cursor.getColumnIndex("result")
                                val evIdx = cursor.getColumnIndex("event")
                                val sigIdx = cursor.getColumnIndex("signature")
                                val resVal = if (resIdx >= 0) cursor.getString(resIdx) else null
                                val evVal = if (evIdx >= 0) cursor.getString(evIdx) else null
                                val sigVal = if (sigIdx >= 0) cursor.getString(sigIdx) else null
                                if (!resVal.isNullOrBlank() || !evVal.isNullOrBlank() || !sigVal.isNullOrBlank()) {
                                    return@runCatching JSONObject().apply {
                                        put("ok", true)
                                        if (!resVal.isNullOrBlank()) put("result", resVal)
                                        if (!evVal.isNullOrBlank()) put("event", evVal)
                                        if (!sigVal.isNullOrBlank()) put("signature", sigVal)
                                        put("package", packageName)
                                    }
                                }
                            }
                            null
                        }
                    }.getOrNull()

                    if (bgResult != null) {
                        activity.dispatchNip55Result(reqId, bgResult)
                        return@execute
                    }
                }
            }

            mainHandler.post {
                activity.enqueueNip55Intent(
                    reqId,
                    methodType,
                    payload,
                    extraParam,
                    currentUser,
                    packageName
                )
            }
        }
    }

    @JavascriptInterface
    fun getDeviceInfoJson(): String {
        val isTablet = activity.resources.configuration.smallestScreenWidthDp >= 600
        return JSONObject().apply {
            put("isTablet", isTablet)
            put("versionName", "1.0.0")
            put("versionCode", 1)
            put("sdkInt", Build.VERSION.SDK_INT)
        }.toString()
    }
}
