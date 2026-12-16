package social.cosanostr

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

class NostrRelayService : Service() {

    private val client = OkHttpClient.Builder()
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    private val sockets = mutableListOf<WebSocket>()
    private val seenEventIds = HashSet<String>()
    private var watchPubHex: String? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val nextPub = intent?.getStringExtra(EXTRA_PUB_HEX)?.trim()?.lowercase()
        val openAppIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val notification: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Cosa Nostr")
            .setContentText("Listening to Nostr relays")
            .setSmallIcon(R.drawable.ic_notification)
            .setContentIntent(openAppIntent)
            .setOngoing(true)
            .setSilent(true)
            .build()
        startForeground(FOREGROUND_ID, notification)

        if (!nextPub.isNullOrEmpty() && nextPub != watchPubHex) {
            watchPubHex = nextPub
            reconnectBackgroundRelays()
        } else if (sockets.isEmpty() && !watchPubHex.isNullOrEmpty()) {
            reconnectBackgroundRelays()
        }
        return START_STICKY
    }

    private fun reconnectBackgroundRelays() {
        val pubHex = watchPubHex ?: return
        sockets.forEach { it.close(1000, "Reconnect") }
        sockets.clear()

        for (relayUrl in listOf("wss://relay.primal.net", "wss://nos.lol")) {
            val request = Request.Builder().url(relayUrl).build()
            val ws = client.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    val since = (System.currentTimeMillis() / 1000L) - 30L
                    val filter = """{"kinds":[1,7,9735,1059],"#p":["$pubHex"],"since":$since}"""
                    webSocket.send("""["REQ","cn-android-bg",$filter]""")
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val arr = runCatching { JSONArray(text) }.getOrNull() ?: return
                    if (arr.optString(0) == "EVENT" && arr.length() >= 3) {
                        val evObj = arr.optJSONObject(2) ?: return
                        if (!verifyCanonicalNip01Event(evObj)) return
                        val id = evObj.optString("id", "")
                        if (id.isNotEmpty() && synchronized(seenEventIds) { seenEventIds.add(id) }) {
                            postMentionAlert(evObj.optInt("kind", 1))
                        }
                    }
                }
            })
            sockets.add(ws)
        }
    }

    private fun verifyCanonicalNip01Event(ev: JSONObject): Boolean {
        val id = ev.optString("id", "").lowercase()
        val pubkey = ev.optString("pubkey", "").lowercase()
        val sig = ev.optString("sig", "").lowercase()
        if (!id.matches(Regex("^[0-9a-f]{64}$")) ||
            !pubkey.matches(Regex("^[0-9a-f]{64}$")) ||
            !sig.matches(Regex("^[0-9a-f]{128}$"))
        ) {
            return false
        }
        val createdAt = ev.optLong("created_at", -1L)
        val kind = ev.optInt("kind", -1)
        val tags = ev.optJSONArray("tags") ?: return false
        val content = ev.optString("content", "")
        if (createdAt < 0L || kind < 0) return false

        // Canonical NIP-01 commitment serialization without escaping '/'
        val sb = StringBuilder(256)
        sb.append("[0,")
        appendJsonString(sb, pubkey)
        sb.append(',').append(createdAt)
        sb.append(',').append(kind)
        sb.append(',')
        appendJsonArray(sb, tags)
        sb.append(',')
        appendJsonString(sb, content)
        sb.append(']')

        val digest = MessageDigest.getInstance("SHA-256")
            .digest(sb.toString().toByteArray(Charsets.UTF_8))
        val computedId = digest.joinToString("") { "%02x".format(it) }
        return computedId == id
    }

    private fun appendJsonArray(sb: StringBuilder, arr: JSONArray) {
        sb.append('[')
        for (i in 0 until arr.length()) {
            if (i > 0) sb.append(',')
            when (val v = arr.get(i)) {
                is JSONArray -> appendJsonArray(sb, v)
                is String -> appendJsonString(sb, v)
                is Number, is Boolean -> sb.append(v.toString())
                else -> appendJsonString(sb, v?.toString().orEmpty())
            }
        }
        sb.append(']')
    }

    private fun appendJsonString(sb: StringBuilder, s: String) {
        sb.append('"')
        for (ch in s) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u%04x".format(ch.code))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }

    private fun postMentionAlert(kind: Int) {
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        val label = when (kind) {
            1059 -> "New encrypted DM received"
            9735 -> "New Lightning Zap received"
            7 -> "Someone reacted to your note"
            else -> "New mention or reply on Nostr"
        }
        val openIntent = PendingIntent.getActivity(
            this,
            kind,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val alert = NotificationCompat.Builder(this, ALERT_CHANNEL_ID)
            .setContentTitle("Cosa Nostr")
            .setContentText(label)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentIntent(openIntent)
            .setAutoCancel(true)
            .build()
        nm.notify((System.currentTimeMillis() % 100000).toInt(), alert)
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Relay Connection",
                    NotificationManager.IMPORTANCE_LOW
                )
            )
            nm.createNotificationChannel(
                NotificationChannel(
                    ALERT_CHANNEL_ID,
                    "Mentions & Encrypted DMs",
                    NotificationManager.IMPORTANCE_DEFAULT
                )
            )
        }
    }

    override fun onDestroy() {
        sockets.forEach { it.close(1000, "Service stopped") }
        sockets.clear()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val EXTRA_PUB_HEX = "pub_hex"
        private const val CHANNEL_ID = "cosanostr_relays"
        private const val ALERT_CHANNEL_ID = "cosanostr_alerts"
        private const val FOREGROUND_ID = 7001
    }
}
