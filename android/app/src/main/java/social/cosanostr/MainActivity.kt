package social.cosanostr

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.util.ArrayDeque

class MainActivity : AppCompatActivity() {

    private data class Nip55IntentRequest(
        val reqId: String,
        val methodType: String,
        val payload: String,
        val extraParam: String,
        val currentUser: String,
        val packageName: String
    )

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private var pendingDeepLink: String? = null
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingPermissionRequest: PermissionRequest? = null
    private var pendingSaveBytes: ByteArray? = null
    private val nip55Queue = ArrayDeque<Nip55IntentRequest>()
    private var activeNip55ReqId: String? = null

    private val nip55Launcher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val reqId = activeNip55ReqId
        activeNip55ReqId = null
        if (reqId != null) {
            val payload = JSONObject()
            if (result.resultCode == RESULT_OK && result.data != null) {
                val data = result.data!!
                payload.put("ok", true)
                data.getStringExtra("result")?.let { payload.put("result", it) }
                data.getStringExtra("event")?.let { payload.put("event", it) }
                data.getStringExtra("signature")?.let { payload.put("signature", it) }
                data.getStringExtra("package")?.let { payload.put("package", it) }
                data.getStringExtra("id")?.let { payload.put("id", it) }
            } else {
                payload.put("ok", false)
                payload.put("error", "External signer request was cancelled or denied")
            }
            dispatchNip55Result(reqId, payload)
        }
        pumpNextNip55Intent()
    }

    private val saveDocumentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val bytes = pendingSaveBytes
        pendingSaveBytes = null
        val uri = if (result.resultCode == RESULT_OK) result.data?.data else null
        if (uri != null && bytes != null) {
            runCatching {
                contentResolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                    out.flush()
                }
            }
        }
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        filePathCallback?.onReceiveValue(uris)
        filePathCallback = null
    }

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        pendingPermissionRequest?.let { req ->
            if (grants[Manifest.permission.CAMERA] == true) {
                req.grant(req.resources)
            } else {
                req.deny()
            }
            pendingPermissionRequest = null
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain("appassets.androidplatform.net")
            .addPathHandler("/", SpaAssetsPathHandler())
            .build()

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#07090D"))
        }
        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#07090D"))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }
        rootContainer.addView(webView)
        setContentView(rootContainer)

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(rootContainer)
        applySystemBarsTheme(true)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
        }

        webView.addJavascriptInterface(KeystoreVaultBridge(this, webView), "CosanostrAndroid")

        webView.webChromeClient = object : WebChromeClient() {
            override fun getDefaultVideoPoster(): android.graphics.Bitmap {
                return android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888).apply {
                    eraseColor(Color.BLACK)
                }
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val wantsCamera = request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                if (wantsCamera && ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.CAMERA
                    ) != PackageManager.PERMISSION_GRANTED
                ) {
                    pendingPermissionRequest = request
                    permissionLauncher.launch(arrayOf(Manifest.permission.CAMERA))
                } else {
                    request.grant(request.resources)
                }
            }

            override fun onShowFileChooser(
                view: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                val intent = runCatching { params?.createIntent() }.getOrNull()
                    ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                return runCatching {
                    fileChooserLauncher.launch(intent)
                    true
                }.getOrElse {
                    filePathCallback?.onReceiveValue(null)
                    filePathCallback = null
                    false
                }
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                return assetLoader.shouldInterceptRequest(request.url)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == "appassets.androidplatform.net") {
                    return false
                }
                val scheme = url.scheme?.lowercase() ?: return false
                if (scheme in setOf("http", "https", "nostr", "nostrconnect", "nostrsigner", "lightning", "mailto")) {
                    runCatching {
                        startActivity(Intent(Intent.ACTION_VIEW, url))
                    }
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                pendingDeepLink?.let { link ->
                    dispatchDeepLinkToWeb(link)
                    pendingDeepLink = null
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){ return window.__cosanostrHandleBack ? window.__cosanostrHandleBack() : false; })()"
                ) { res ->
                    if (res == "true") return@evaluateJavascript
                    if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                    }
                }
            }
        })

        requestNotificationPermissionIfNeeded()

        pendingDeepLink = extractIdentifierFromIntent(intent)
        val startUrl = "https://appassets.androidplatform.net/index.html" +
            (pendingDeepLink?.let { "?id=${Uri.encode(it)}" } ?: "")
        webView.loadUrl(startUrl)
    }

    fun launchSaveDocumentPicker(filename: String, mimeType: String, content: String): Boolean {
        return runCatching {
            pendingSaveBytes = content.toByteArray(Charsets.UTF_8)
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = mimeType.substringBefore(';').ifBlank { "text/plain" }
                putExtra(Intent.EXTRA_TITLE, filename)
            }
            saveDocumentLauncher.launch(intent)
            true
        }.getOrElse {
            pendingSaveBytes = null
            false
        }
    }

    fun queryInstalledNip55Signers(): List<Pair<String, String>> {
        val out = linkedMapOf<String, String>()
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse("nostrsigner:"))
        val infos = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                packageManager.queryIntentActivities(
                    intent,
                    PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong())
                )
            } else {
                @Suppress("DEPRECATION")
                packageManager.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)
            }
        }.getOrElse { emptyList() }

        for (info in infos) {
            val pkg = info.activityInfo?.packageName ?: continue
            val label = runCatching { info.loadLabel(packageManager).toString() }.getOrElse { pkg }
            out[pkg] = label.ifBlank { pkg }
        }

        // Direct fallback check for Amber
        val amberPkg = "com.greenart7c3.nostrsigner"
        if (!out.containsKey(amberPkg)) {
            val installed = runCatching {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    packageManager.getPackageInfo(amberPkg, PackageManager.PackageInfoFlags.of(0))
                } else {
                    @Suppress("DEPRECATION")
                    packageManager.getPackageInfo(amberPkg, 0)
                }
            }.getOrNull()
            if (installed != null) {
                out[amberPkg] = "Amber"
            }
        }
        return out.entries.map { it.key to it.value }
    }

    fun enqueueNip55Intent(
        reqId: String,
        methodType: String,
        payload: String,
        extraParam: String,
        currentUser: String,
        packageName: String
    ) {
        synchronized(nip55Queue) {
            nip55Queue.addLast(
                Nip55IntentRequest(reqId, methodType, payload, extraParam, currentUser, packageName)
            )
            if (activeNip55ReqId == null) {
                pumpNextNip55Intent()
            }
        }
    }

    private fun pumpNextNip55Intent() {
        val next = synchronized(nip55Queue) {
            if (activeNip55ReqId != null || nip55Queue.isEmpty()) null
            else {
                val item = nip55Queue.removeFirst()
                activeNip55ReqId = item.reqId
                item
            }
        } ?: return

        val uri = if (next.methodType == "get_public_key") {
            Uri.parse("nostrsigner:")
        } else {
            Uri.parse("nostrsigner:" + Uri.encode(next.payload))
        }

        val intent = Intent(Intent.ACTION_VIEW, uri).apply {
            if (next.packageName.isNotBlank()) {
                setPackage(next.packageName)
            }
            putExtra("type", next.methodType)
            if (next.methodType == "get_public_key") {
                val permissions = JSONArray().apply {
                    put(JSONObject().put("type", "get_public_key"))
                    put(JSONObject().put("type", "sign_event").put("kind", 0))
                    put(JSONObject().put("type", "sign_event").put("kind", 1))
                    put(JSONObject().put("type", "sign_event").put("kind", 3))
                    put(JSONObject().put("type", "sign_event").put("kind", 4))
                    put(JSONObject().put("type", "sign_event").put("kind", 6))
                    put(JSONObject().put("type", "sign_event").put("kind", 7))
                    put(JSONObject().put("type", "sign_event").put("kind", 13))
                    put(JSONObject().put("type", "sign_event").put("kind", 1059))
                    put(JSONObject().put("type", "sign_event").put("kind", 9734))
                    put(JSONObject().put("type", "sign_event").put("kind", 10002))
                    put(JSONObject().put("type", "sign_event").put("kind", 10003))
                    put(JSONObject().put("type", "sign_event").put("kind", 22242))
                    put(JSONObject().put("type", "nip04_encrypt"))
                    put(JSONObject().put("type", "nip04_decrypt"))
                    put(JSONObject().put("type", "nip44_encrypt"))
                    put(JSONObject().put("type", "nip44_decrypt"))
                }.toString()
                putExtra("permissions", permissions)
            } else {
                if (next.currentUser.isNotBlank()) {
                    putExtra("current_user", next.currentUser)
                }
                if (next.extraParam.isNotBlank()) {
                    putExtra("pubKey", next.extraParam)
                }
            }
        }

        runCatching {
            nip55Launcher.launch(intent)
        }.onFailure { err ->
            synchronized(nip55Queue) {
                activeNip55ReqId = null
            }
            val errObj = JSONObject().apply {
                put("ok", false)
                put("error", err.message ?: "No compatible Android NIP-55 signer app (e.g. Amber) found")
            }
            dispatchNip55Result(next.reqId, errObj)
            pumpNextNip55Intent()
        }
    }

    fun dispatchNip55Result(reqId: String, json: JSONObject) {
        val js = "window.__cosanostrNip55Callback && window.__cosanostrNip55Callback(" +
            JSONObject.quote(reqId) + "," + JSONObject.quote(json.toString()) + ");"
        runOnUiThread {
            if (::webView.isInitialized) {
                webView.evaluateJavascript(js, null)
            }
        }
    }

    fun applySystemBarsTheme(isDark: Boolean) {
        val barColor = if (isDark) Color.parseColor("#07090D") else Color.parseColor("#FFFFFF")
        if (::rootContainer.isInitialized) {
            rootContainer.setBackgroundColor(barColor)
        }
        if (::webView.isInitialized) {
            webView.setBackgroundColor(barColor)
        }
        @Suppress("DEPRECATION")
        window.statusBarColor = barColor
        @Suppress("DEPRECATION")
        window.navigationBarColor = barColor
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(
                    this,
                    Manifest.permission.POST_NOTIFICATIONS
                ) != PackageManager.PERMISSION_GRANTED
            ) {
                permissionLauncher.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        extractIdentifierFromIntent(intent)?.let { dispatchDeepLinkToWeb(it) }
    }

    private fun extractIdentifierFromIntent(intent: Intent?): String? {
        val data = intent?.data ?: return null
        return when (data.scheme?.lowercase()) {
            "nostr" -> data.schemeSpecificPart.trimStart('/')
            "cosanostr" -> (data.host ?: "") + data.path.orEmpty()
            "https", "http" -> data.host?.removeSuffix(".cosanostr") ?: data.path?.trimStart('/')
            else -> null
        }?.takeIf { it.isNotBlank() }
    }

    private fun dispatchDeepLinkToWeb(identifier: String) {
        val quoted = JSONObject.quote(identifier)
        webView.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('cosanostr-deeplink',{detail:{uri:$quoted}}));",
            null
        )
    }

    private inner class SpaAssetsPathHandler : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            val clean = path.trimStart('/').ifEmpty { "index.html" }
            val candidates = listOf("www/$clean", "www/index.html")
            for (assetPath in candidates) {
                val stream: InputStream = runCatching { assets.open(assetPath) }.getOrNull() ?: continue
                val mime = guessMimeType(assetPath)
                return WebResourceResponse(mime, "UTF-8", stream)
            }
            return null
        }

        private fun guessMimeType(filePath: String): String {
            return when {
                filePath.endsWith(".html", true) -> "text/html"
                filePath.endsWith(".js", true) || filePath.endsWith(".mjs", true) -> "application/javascript"
                filePath.endsWith(".css", true) -> "text/css"
                filePath.endsWith(".json", true) -> "application/json"
                filePath.endsWith(".svg", true) -> "image/svg+xml"
                filePath.endsWith(".png", true) -> "image/png"
                filePath.endsWith(".jpg", true) || filePath.endsWith(".jpeg", true) -> "image/jpeg"
                filePath.endsWith(".webp", true) -> "image/webp"
                filePath.endsWith(".woff2", true) -> "font/woff2"
                else -> "application/octet-stream"
            }
        }
    }
}
