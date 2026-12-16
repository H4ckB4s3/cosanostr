package social.cosanostr

import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

object NativeDnsEngine {

    private const val TYPE_A = 1
    private const val TYPE_TXT = 16
    private const val TYPE_AAAA = 28
    private const val TYPE_OPT = 41
    private const val TYPE_DS = 43
    private const val TYPE_RRSIG = 46
    private const val TYPE_DNSKEY = 48
    private const val TYPE_TLSA = 52

    private val defaultDnsServers = listOf(
        "82.68.70.162",
        "82.68.70.163",
        "51.24.7.1",
        "127.0.0.1:5350",
        "127.0.0.1",
        "9.9.9.9",
        "1.1.1.1"
    )

    private val ensRpcs = listOf(
        "https://eth.llamarpc.com",
        "https://ethereum-rpc.publicnode.com",
        "https://rpc.ankr.com/eth"
    )

    private const val ENS_REGISTRY = "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e"

    private val rng = SecureRandom()

    private val baseHttpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .writeTimeout(6, TimeUnit.SECONDS)
        .build()

    fun handleApiRequest(method: String, pathAndQuery: String, bodyJson: String): Pair<Int, String> {
        val qIdx = pathAndQuery.indexOf('?')
        val path = if (qIdx >= 0) pathAndQuery.substring(0, qIdx) else pathAndQuery
        val query = if (qIdx >= 0) parseQueryParams(pathAndQuery.substring(qIdx + 1)) else emptyMap()

        return try {
            when {
                path == "/api/dns/txt" && method.equals("POST", ignoreCase = true) -> {
                    val body = runCatching { JSONObject(bodyJson) }.getOrElse { JSONObject() }
                    val domain = body.optString("domain", "")
                    val dnsList = jsonArrayToList(body.optJSONArray("dnsServers"))
                        .ifEmpty { defaultDnsServers }
                    val doh = body.optString("doh", "")
                    val fallbackDoh = body.optBoolean("fallbackDoh", false)
                    val dnssec = body.optBoolean("dnssec", false)
                    val result = resolveDnsTxt(domain, dnsList, doh, fallbackDoh, dnssec)
                    200 to result.toString()
                }
                path == "/api/dns/txt" -> {
                    val domain = query["domain"].orEmpty()
                    val dnsParam = query["dns"].orEmpty()
                    val dnsList = dnsParam.split(",").map { it.trim() }.filter { it.isNotEmpty() }
                        .ifEmpty { defaultDnsServers }
                    val fallbackDoh = query["fallbackDoh"] == "1"
                    val dnssec = query["dnssec"] == "1"
                    val result = resolveDnsTxt(domain, dnsList, "", fallbackDoh, dnssec)
                    200 to result.toString()
                }
                path == "/api/nip05/resolve" -> {
                    val body = runCatching { JSONObject(bodyJson) }.getOrElse { JSONObject() }
                    val result = resolveNip05(body)
                    200 to result.toString()
                }
                path == "/api/relay/resolve" -> {
                    val body = runCatching { JSONObject(bodyJson) }.getOrElse { JSONObject() }
                    val result = resolveRelay(body)
                    val status = if (result.optBoolean("valid", false)) 200 else 400
                    status to result.toString()
                }
                path == "/api/ens/resolve" -> {
                    val name = query["name"].orEmpty()
                    val dnsParam = query["dns"].orEmpty()
                    val dnsList = dnsParam.split(",").map { it.trim() }.filter { it.isNotEmpty() }
                        .ifEmpty { defaultDnsServers }
                    val result = resolveEns(name, dnsList)
                    200 to result.toString()
                }
                path == "/api/apps/catalog" -> {
                    val url = query["url"].orEmpty().ifBlank { "https://hns.onl/nostr.json" }
                    val dnsParam = query["dns"].orEmpty()
                    val dnsList = dnsParam.split(",").map { it.trim() }.filter { it.isNotEmpty() }
                        .ifEmpty { defaultDnsServers }
                    val allowLocal = query["allowLocal"] == "1"
                    val raw = fetchExternalJson(url, dnsList, allowLocal, tryHttpFallback = true)
                    200 to raw
                }
                path == "/api/lnurl/check" -> {
                    val body = runCatching { JSONObject(bodyJson) }.getOrElse { JSONObject() }
                    val result = checkLnurlPay(body)
                    200 to result.toString()
                }
                path == "/api/lnurl/invoice" -> {
                    val body = runCatching { JSONObject(bodyJson) }.getOrElse { JSONObject() }
                    val result = fetchLnurlInvoice(body)
                    200 to result.toString()
                }
                path == "/api/health" -> {
                    200 to JSONObject(mapOf("ok" to true, "runtime" to "android-native")).toString()
                }
                else -> 404 to JSONObject(mapOf("error" to "Unknown native route: $path")).toString()
            }
        } catch (t: Throwable) {
            400 to JSONObject(mapOf("valid" to false, "error" to (t.message ?: "Native API error"))).toString()
        }
    }

    private fun jsonArrayToList(arr: JSONArray?): List<String> {
        if (arr == null) return emptyList()
        val out = ArrayList<String>(arr.length())
        for (i in 0 until arr.length()) {
            val s = arr.optString(i, "").trim()
            if (s.isNotEmpty()) out.add(s)
        }
        return out
    }

    private fun parseQueryParams(raw: String): Map<String, String> {
        val out = mutableMapOf<String, String>()
        for (pair in raw.split("&")) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val k = if (eq >= 0) java.net.URLDecoder.decode(pair.substring(0, eq), "UTF-8")
            else java.net.URLDecoder.decode(pair, "UTF-8")
            val v = if (eq >= 0) java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8") else ""
            out[k] = v
        }
        return out
    }

    private data class DnsServerAddr(val host: String, val port: Int)

    private fun parseDnsServer(raw: String): DnsServerAddr? {
        val s = raw.trim()
        if (s.isEmpty()) return null
        if (s.startsWith("[")) {
            val close = s.indexOf(']')
            if (close < 0) return null
            val host = s.substring(1, close)
            val rest = s.substring(close + 1)
            val port = if (rest.startsWith(":")) rest.substring(1).toIntOrNull() ?: 53 else 53
            return DnsServerAddr(host, port.coerceIn(1, 65535))
        }
        val colonCount = s.count { it == ':' }
        if (colonCount == 1) {
            val idx = s.indexOf(':')
            val host = s.substring(0, idx).trim()
            val port = s.substring(idx + 1).trim().toIntOrNull() ?: 53
            return DnsServerAddr(host, port.coerceIn(1, 65535))
        }
        return DnsServerAddr(s, 53)
    }

    private data class DnsPacket(
        val rcode: Int,
        val ad: Boolean,
        val truncated: Boolean,
        val txtRecords: List<String>,
        val addresses: List<String>,
        val tlsaRecords: List<JSONObject>,
        val hasRrsig: Boolean,
        val hasDnskeyOrDs: Boolean
    )

    private fun encodeDnsName(domain: String): ByteArray {
        val clean = domain.trim().trimEnd('.')
        val out = ByteArrayOutputStream()
        if (clean.isNotEmpty()) {
            for (label in clean.split(".")) {
                val bytes = label.toByteArray(Charsets.UTF_8)
                val len = bytes.size.coerceAtMost(63)
                out.write(len)
                out.write(bytes, 0, len)
            }
        }
        out.write(0)
        return out.toByteArray()
    }

    private fun buildDnsQueryPacket(domain: String, qtype: Int, dnssecOk: Boolean): ByteArray {
        val id = rng.nextInt(0x10000)
        val out = ByteArrayOutputStream()
        val dos = DataOutputStream(out)
        dos.writeShort(id)
        dos.writeShort(if (dnssecOk) 0x0120 else 0x0100) // RD=1 (+AD=1 when dnssecOk)
        dos.writeShort(1) // QDCOUNT
        dos.writeShort(0) // ANCOUNT
        dos.writeShort(0) // NSCOUNT
        dos.writeShort(1) // ARCOUNT (EDNS0 OPT)
        dos.write(encodeDnsName(domain))
        dos.writeShort(qtype)
        dos.writeShort(1) // IN
        // EDNS0 OPT RR
        dos.writeByte(0) // root
        dos.writeShort(TYPE_OPT)
        dos.writeShort(4096) // UDP payload
        dos.writeByte(0) // extended RCODE
        dos.writeByte(0) // EDNS version
        dos.writeShort(if (dnssecOk) 0x8000 else 0x0000) // DO bit
        dos.writeShort(0) // RDLEN
        dos.flush()
        return out.toByteArray()
    }

    private fun readDnsName(buf: ByteArray, startOffset: Int): Pair<String, Int> {
        var pos = startOffset
        var jumped = false
        var endPos = -1
        var guard = 0
        val labels = mutableListOf<String>()

        while (pos < buf.size && guard++ < 64) {
            val len = buf[pos].toInt() and 0xFF
            if (len == 0) {
                if (!jumped) endPos = pos + 1
                break
            }
            if ((len and 0xC0) == 0xC0) {
                if (pos + 1 >= buf.size) break
                if (!jumped) endPos = pos + 2
                val ptr = ((len and 0x3F) shl 8) or (buf[pos + 1].toInt() and 0xFF)
                pos = ptr
                jumped = true
                continue
            }
            pos += 1
            if (pos + len > buf.size) break
            labels.add(String(buf, pos, len, Charsets.UTF_8))
            pos += len
        }
        return labels.joinToString(".") to (if (endPos >= 0) endPos else pos + 1)
    }

    private fun parseDnsResponse(buf: ByteArray): DnsPacket? {
        if (buf.size < 12) return null
        val bb = ByteBuffer.wrap(buf)
        bb.short // tx id
        val flags = bb.short.toInt() and 0xFFFF
        val rcode = flags and 0x0F
        val ad = (flags and 0x0020) != 0
        val tc = (flags and 0x0200) != 0
        val qdCount = bb.short.toInt() and 0xFFFF
        val anCount = bb.short.toInt() and 0xFFFF
        val nsCount = bb.short.toInt() and 0xFFFF
        val arCount = bb.short.toInt() and 0xFFFF

        var offset = 12
        for (i in 0 until qdCount) {
            val (_, next) = readDnsName(buf, offset)
            offset = next + 4
            if (offset > buf.size) return null
        }

        val txts = mutableListOf<String>()
        val addrs = mutableListOf<String>()
        val tlsas = mutableListOf<JSONObject>()
        var hasRrsig = false
        var hasKeyOrDs = false

        val totalRr = anCount + nsCount + arCount
        for (i in 0 until totalRr) {
            if (offset >= buf.size) break
            val (_, afterName) = readDnsName(buf, offset)
            if (afterName + 10 > buf.size) break
            val type = ((buf[afterName].toInt() and 0xFF) shl 8) or (buf[afterName + 1].toInt() and 0xFF)
            val rdLength = ((buf[afterName + 8].toInt() and 0xFF) shl 8) or (buf[afterName + 9].toInt() and 0xFF)
            val rdataStart = afterName + 10
            val rdataEnd = (rdataStart + rdLength).coerceAtMost(buf.size)

            when (type) {
                TYPE_TXT -> {
                    var p = rdataStart
                    val sb = StringBuilder()
                    while (p < rdataEnd) {
                        val segLen = buf[p].toInt() and 0xFF
                        p += 1
                        val take = segLen.coerceAtMost(rdataEnd - p)
                        if (take > 0) {
                            sb.append(String(buf, p, take, Charsets.UTF_8))
                            p += take
                        } else {
                            break
                        }
                    }
                    val s = sb.toString().trim()
                    if (s.isNotEmpty()) txts.add(s)
                }
                TYPE_A -> {
                    if (rdataEnd - rdataStart == 4) {
                        val ipBytes = buf.copyOfRange(rdataStart, rdataEnd)
                        runCatching { InetAddress.getByAddress(ipBytes).hostAddress }
                            .getOrNull()?.let { addrs.add(it) }
                    }
                }
                TYPE_AAAA -> {
                    if (rdataEnd - rdataStart == 16) {
                        val ipBytes = buf.copyOfRange(rdataStart, rdataEnd)
                        runCatching { InetAddress.getByAddress(ipBytes).hostAddress }
                            .getOrNull()?.let { addrs.add(it) }
                    }
                }
                TYPE_TLSA -> {
                    if (rdataEnd - rdataStart >= 4) {
                        val usage = buf[rdataStart].toInt() and 0xFF
                        val selector = buf[rdataStart + 1].toInt() and 0xFF
                        val matchingType = buf[rdataStart + 2].toInt() and 0xFF
                        val certData = bytesToHex(buf, rdataStart + 3, rdataEnd)
                        tlsas.add(
                            JSONObject(
                                mapOf(
                                    "usage" to usage,
                                    "selector" to selector,
                                    "matchingType" to matchingType,
                                    "certificate" to certData
                                )
                            )
                        )
                    }
                }
                TYPE_RRSIG -> hasRrsig = true
                TYPE_DNSKEY, TYPE_DS -> hasKeyOrDs = true
            }
            offset = rdataEnd
        }

        return DnsPacket(
            rcode = rcode,
            ad = ad,
            truncated = tc,
            txtRecords = txts,
            addresses = addrs,
            tlsaRecords = tlsas,
            hasRrsig = hasRrsig,
            hasDnskeyOrDs = hasKeyOrDs
        )
    }

    private fun queryDnsUdpTcp(server: DnsServerAddr, domain: String, qtype: Int, dnssecOk: Boolean): DnsPacket? {
        val packetBytes = buildDnsQueryPacket(domain, qtype, dnssecOk)
        val addr = InetSocketAddress(InetAddress.getByName(server.host), server.port)

        // Try UDP first
        val udpRes = runCatching {
            DatagramSocket().use { sock ->
                sock.soTimeout = 2500
                sock.send(DatagramPacket(packetBytes, packetBytes.size, addr))
                val recvBuf = ByteArray(4096)
                val recvPkt = DatagramPacket(recvBuf, recvBuf.size)
                sock.receive(recvPkt)
                parseDnsResponse(recvBuf.copyOf(recvPkt.length))
            }
        }.getOrNull()

        if (udpRes != null && !udpRes.truncated) {
            return udpRes
        }

        // Fallback to TCP if truncated or UDP blocked
        return runCatching {
            Socket().use { tcp ->
                tcp.connect(addr, 2500)
                tcp.soTimeout = 3000
                val out = DataOutputStream(tcp.getOutputStream())
                out.writeShort(packetBytes.size)
                out.write(packetBytes)
                out.flush()
                val inp = DataInputStream(tcp.getInputStream())
                val len = inp.readUnsignedShort()
                val resp = ByteArray(len)
                inp.readFully(resp)
                parseDnsResponse(resp)
            }
        }.getOrNull()
    }

    private fun queryDohTxt(domain: String, template: String): List<String> {
        val cleanDomain = domain.trim().trimEnd('.')
        val cb = System.currentTimeMillis().toString()
        val raw = template.trim().ifBlank { "https://api.web3dns.net/?name=" }
        val encoded = URLEncoder.encode(cleanDomain, "UTF-8")
        val url = if (raw.contains("\${")) {
            raw
                .replace("\${encodeURIComponent(domain)}", encoded)
                .replace("\${domain}", encoded)
                .replace("\${cacheBuster}", cb)
        } else {
            val baseWithProto = if (raw.startsWith("http://", true) || raw.startsWith("https://", true)) {
                raw
            } else {
                "https://${raw.trimStart('/')}"
            }
            when {
                baseWithProto.endsWith("?name=") || baseWithProto.endsWith("&name=") ->
                    "${baseWithProto}${encoded}&type=TXT&_=$cb"
                baseWithProto.contains("?") ->
                    "${baseWithProto}&name=$encoded&type=TXT&_=$cb"
                else ->
                    "${baseWithProto}?name=$encoded&type=TXT&_=$cb"
            }
        }

        val req = Request.Builder()
            .url(url)
            .header("Accept", "application/dns-json, application/json")
            .build()

        return runCatching {
            baseHttpClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return@use emptyList<String>()
                val raw = resp.body?.string().orEmpty()
                val json = JSONObject(raw)
                val ans = json.optJSONArray("Answer") ?: return@use emptyList<String>()
                val out = mutableListOf<String>()
                for (i in 0 until ans.length()) {
                    val item = ans.optJSONObject(i) ?: continue
                    val data = item.optString("data", "").trim().removePrefix("\"").removeSuffix("\"")
                    if (data.isNotEmpty()) out.add(data)
                }
                out
            }
        }.getOrElse { emptyList() }
    }

    private fun resolveDnsTxt(
        domainInput: String,
        dnsServers: List<String>,
        dohTemplate: String,
        fallbackDoh: Boolean,
        dnssec: Boolean
    ): JSONObject {
        val domain = domainInput.trim().lowercase().trimEnd('.')
        require(domain.isNotEmpty() && !domain.contains("..") && !domain.contains(" ")) {
            "Invalid domain name"
        }

        val servers = dnsServers.mapNotNull { parseDnsServer(it) }
            .ifEmpty { defaultDnsServers.mapNotNull { parseDnsServer(it) } }

        var chosenServer = ""
        val records = mutableListOf<String>()
        var dnssecStatus = "unsigned"

        for (srv in servers) {
            val pkt = queryDnsUdpTcp(srv, domain, TYPE_TXT, dnssec)
            if (pkt != null) {
                chosenServer = "${srv.host}:${srv.port}"
                if (pkt.txtRecords.isNotEmpty()) {
                    records.addAll(pkt.txtRecords)
                    dnssecStatus = when {
                        !dnssec -> "unsigned"
                        pkt.ad || (pkt.hasRrsig && pkt.rcode == 0) -> "verified"
                        pkt.rcode == 2 -> "failed"
                        else -> "unsigned"
                    }
                    break
                }
            }
        }

        if (records.isEmpty() && fallbackDoh) {
            val dohRecords = queryDohTxt(domain, dohTemplate)
            if (dohRecords.isNotEmpty()) {
                records.addAll(dohRecords)
                chosenServer = "doh"
            }
        }

        return JSONObject().apply {
            put("domain", domain)
            put("records", JSONArray(records))
            put("dnsServer", chosenServer)
            put("dnssecStatus", dnssecStatus)
        }
    }

    private fun isPrivateOrLocalIp(ip: String): Boolean {
        val inet = runCatching { InetAddress.getByName(ip) }.getOrNull() ?: return true
        return inet.isAnyLocalAddress || inet.isLoopbackAddress ||
            inet.isLinkLocalAddress || inet.isSiteLocalAddress || inet.isMulticastAddress
    }

    private fun resolveAddressesAndTlsa(
        host: String,
        port: Int,
        dnsServers: List<String>,
        dnssec: Boolean,
        allowLocal: Boolean
    ): Pair<List<String>, Pair<String, List<JSONObject>>> {
        val servers = dnsServers.mapNotNull { parseDnsServer(it) }
            .ifEmpty { defaultDnsServers.mapNotNull { parseDnsServer(it) } }

        val addrs = mutableListOf<String>()
        var chosenServer = ""
        var dnssecStatus = "unsigned"
        var tlsas = emptyList<JSONObject>()

        val cleanIpLiteral = runCatching {
            val trimmed = host.trim().removePrefix("[").removeSuffix("]")
            val isIp = trimmed.matches(Regex("^(\\d{1,3}\\.){3}\\d{1,3}$")) || trimmed.contains(":")
            if (isIp) InetAddress.getByName(trimmed).hostAddress else null
        }.getOrNull()

        if (cleanIpLiteral != null) {
            if (!allowLocal && isPrivateOrLocalIp(cleanIpLiteral)) {
                return emptyList<String>() to ("local-blocked" to emptyList())
            }
            return listOf(cleanIpLiteral) to ("literal" to emptyList())
        }

        for (srv in servers) {
            val aPkt = queryDnsUdpTcp(srv, host, TYPE_A, dnssec)
            val aaaaPkt = queryDnsUdpTcp(srv, host, TYPE_AAAA, dnssec)
            val found = mutableListOf<String>()
            aPkt?.addresses?.let { found.addAll(it) }
            aaaaPkt?.addresses?.let { found.addAll(it) }
            if (found.isNotEmpty()) {
                chosenServer = "${srv.host}:${srv.port}"
                val filtered = if (allowLocal) found else found.filter { !isPrivateOrLocalIp(it) }
                addrs.addAll(filtered)
                dnssecStatus = when {
                    !dnssec -> "unsigned"
                    (aPkt?.ad == true || aPkt?.hasRrsig == true) -> "verified"
                    (aPkt?.rcode == 2) -> "failed"
                    else -> "unsigned"
                }
                val tlsaDomain = "_$port._tcp.$host"
                val tPkt = queryDnsUdpTcp(srv, tlsaDomain, TYPE_TLSA, dnssec)
                if (tPkt != null) tlsas = tPkt.tlsaRecords
                break
            }
        }

        if (addrs.isEmpty()) {
            val osAddrs = runCatching {
                InetAddress.getAllByName(host).mapNotNull { it.hostAddress }
            }.getOrElse { emptyList() }
            val filtered = if (allowLocal) osAddrs else osAddrs.filter { !isPrivateOrLocalIp(it) }
            if (filtered.isNotEmpty()) {
                addrs.addAll(filtered)
                chosenServer = "system"
            }
        }

        return addrs.distinct() to ("$chosenServer|$dnssecStatus" to tlsas)
    }

    private fun resolveRelay(body: JSONObject): JSONObject {
        val urlStr = body.optString("url", "").trim()
        val uri = runCatching { URI(urlStr) }.getOrNull()
        val host = uri?.host?.lowercase()?.trimEnd('.') ?: ""
        val scheme = uri?.scheme?.lowercase() ?: ""
        if (uri == null || host.isEmpty() || (scheme != "wss" && scheme != "ws")) {
            return JSONObject(mapOf("valid" to false, "error" to "Invalid relay WebSocket URL"))
        }
        val port = if (uri.port > 0) uri.port else if (scheme == "wss") 443 else 80
        val dnsList = jsonArrayToList(body.optJSONArray("dnsServers")).ifEmpty { defaultDnsServers }
        val dnssec = body.optBoolean("dnssec", false)
        val allowLocal = body.optBoolean("allowLocal", true)

        val (addrs, meta) = resolveAddressesAndTlsa(host, port, dnsList, dnssec, allowLocal)
        val (srvStatus, tlsas) = meta
        val parts = srvStatus.split("|", limit = 2)
        val dnsServer = parts.getOrElse(0) { "" }
        val dnssecStatus = parts.getOrElse(1) { "unsigned" }

        if (addrs.isEmpty()) {
            return JSONObject(
                mapOf(
                    "valid" to false,
                    "url" to urlStr,
                    "host" to host,
                    "port" to port,
                    "addresses" to JSONArray(),
                    "dnsServer" to dnsServer,
                    "dnssecStatus" to dnssecStatus,
                    "tlsaRecords" to JSONArray(tlsas),
                    "error" to "No reachable IP addresses resolved for $host"
                )
            )
        }

        return JSONObject().apply {
            put("valid", true)
            put("url", urlStr)
            put("host", host)
            put("port", port)
            put("addresses", JSONArray(addrs))
            put("dnsServer", dnsServer)
            put("dnssecStatus", dnssecStatus)
            put("tlsaRecords", JSONArray(tlsas))
        }
    }

    private fun buildHttpClientForHost(
        domain: String,
        dnsServers: List<String>,
        allowLocal: Boolean
    ): Pair<OkHttpClient, String> {
        val (addrs, meta) = resolveAddressesAndTlsa(domain, 443, dnsServers, false, allowLocal)
        val (srvStatus, _) = meta
        val dnsServer = srvStatus.split("|", limit = 2).getOrElse(0) { "" }
        val targetIp = addrs.firstOrNull()
        val client = if (targetIp != null) {
            baseHttpClient.newBuilder()
                .followRedirects(true)
                .dns(object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> {
                        return if (hostname.equals(domain, ignoreCase = true)) {
                            listOf(InetAddress.getByName(targetIp))
                        } else {
                            Dns.SYSTEM.lookup(hostname)
                        }
                    }
                })
                .build()
        } else {
            baseHttpClient.newBuilder().followRedirects(true).build()
        }
        return client to dnsServer
    }

    private fun fetchExternalJson(
        urlStr: String,
        dnsServers: List<String>,
        allowLocal: Boolean,
        tryHttpFallback: Boolean
    ): String {
        val uri = URI(urlStr.trim())
        val scheme = uri.scheme?.lowercase() ?: throw IllegalArgumentException("Invalid URL scheme")
        require(scheme == "http" || scheme == "https") { "Only http:// and https:// URLs are allowed" }
        val host = uri.host?.lowercase()?.trimEnd('.') ?: throw IllegalArgumentException("Missing URL host")
        val (client, _) = buildHttpClientForHost(host, dnsServers, allowLocal)

        val candidates = if (scheme == "https" && tryHttpFallback) {
            listOf(urlStr, "http://" + urlStr.substring(8))
        } else {
            listOf(urlStr)
        }
        var lastErr: Exception? = null
        for (candidate in candidates) {
            try {
                val req = Request.Builder()
                    .url(candidate)
                    .header("Accept", "application/json")
                    .build()
                client.newCall(req).execute().use { resp ->
                    if (resp.isSuccessful) {
                        return resp.body?.string().orEmpty()
                    }
                    lastErr = IllegalStateException("HTTP ${resp.code}")
                }
            } catch (e: Exception) {
                lastErr = e
            }
        }
        throw lastErr ?: IllegalStateException("Failed to fetch $urlStr")
    }

    private fun checkLnurlPay(body: JSONObject): JSONObject {
        val addr = body.optString("address", "").trim()
        val at = addr.lastIndexOf('@')
        require(at > 0) { "Invalid Lightning Address" }
        val user = addr.substring(0, at).trim()
        val domain = addr.substring(at + 1).trim().lowercase().trimEnd('.')
        require(user.isNotEmpty() && domain.isNotEmpty()) { "Invalid Lightning Address" }
        val dnsList = jsonArrayToList(body.optJSONArray("dnsServers")).ifEmpty { defaultDnsServers }
        val allowLocal = body.optBoolean("allowLocal", true)
        val url = "https://$domain/.well-known/lnurlp/${URLEncoder.encode(user, "UTF-8")}"
        val rawStr = fetchExternalJson(url, dnsList, allowLocal, tryHttpFallback = true)
        val json = JSONObject(rawStr)
        require(json.optString("tag") == "payRequest" && json.optString("callback").isNotBlank()) {
            "Endpoint did not return valid LNURL-pay metadata"
        }
        return JSONObject().apply {
            put("valid", true)
            put("address", "$user@$domain")
            put("callback", json.optString("callback"))
            put("minSendable", json.optLong("minSendable", 1000L))
            put("maxSendable", json.optLong("maxSendable", 100000000L))
            put("commentAllowed", json.optInt("commentAllowed", 0))
            put("allowsNostr", json.optBoolean("allowsNostr", false))
            if (json.has("nostrPubkey")) put("nostrPubkey", json.optString("nostrPubkey"))
            put("metadata", json.optString("metadata", ""))
        }
    }

    private fun fetchLnurlInvoice(body: JSONObject): JSONObject {
        val callback = body.optString("callback", "").trim()
        val amountMsats = body.optLong("amountMsats", 0L)
        val nostr = body.optString("nostr", "").trim()
        val comment = body.optString("comment", "").trim()
        require(callback.startsWith("https://", true) || callback.startsWith("http://", true)) {
            "Invalid LNURL callback"
        }
        require(amountMsats >= 1000L) { "Invalid zap amount" }
        val sep = if (callback.contains("?")) "&" else "?"
        val sb = StringBuilder(callback).append(sep).append("amount=").append(amountMsats)
        if (nostr.isNotEmpty()) sb.append("&nostr=").append(URLEncoder.encode(nostr, "UTF-8"))
        if (comment.isNotEmpty()) sb.append("&comment=").append(URLEncoder.encode(comment, "UTF-8"))
        val dnsList = jsonArrayToList(body.optJSONArray("dnsServers")).ifEmpty { defaultDnsServers }
        val allowLocal = body.optBoolean("allowLocal", true)
        val rawStr = fetchExternalJson(sb.toString(), dnsList, allowLocal, tryHttpFallback = false)
        val json = JSONObject(rawStr)
        val pr = json.optString("pr", "")
        require(pr.lowercase().startsWith("ln")) {
            json.optString("reason", "Failed to obtain BOLT11 invoice")
        }
        return JSONObject().apply {
            put("pr", pr)
            put("routes", json.optJSONArray("routes") ?: JSONArray())
            if (json.has("verify")) put("verify", json.optString("verify"))
        }
    }

    private fun resolveNip05(body: JSONObject): JSONObject {
        val nip05Raw = body.optString("nip05", "").trim()
        var name = body.optString("name", "").trim().lowercase()
        var domain = body.optString("domain", "").trim().lowercase().trimEnd('.')
        if ((name.isEmpty() || domain.isEmpty()) && nip05Raw.contains("@")) {
            val at = nip05Raw.lastIndexOf('@')
            name = nip05Raw.substring(0, at).trim().lowercase()
            domain = nip05Raw.substring(at + 1).trim().lowercase().trimEnd('.')
        }
        require(name.isNotEmpty() && domain.isNotEmpty()) { "Missing NIP-05 name or domain" }
        val fullNip05 = "$name@$domain"

        val dnsList = jsonArrayToList(body.optJSONArray("dnsServers")).ifEmpty { defaultDnsServers }
        val dnssec = body.optBoolean("dnssec", false)
        val allowLocal = body.optBoolean("allowLocal", true)

        val (addrs, meta) = resolveAddressesAndTlsa(domain, 443, dnsList, dnssec, allowLocal)
        val (srvStatus, tlsas) = meta
        val parts = srvStatus.split("|", limit = 2)
        val dnsServer = parts.getOrElse(0) { "" }
        val dnssecStatus = parts.getOrElse(1) { "unsigned" }

        if (dnssec && dnssecStatus == "failed") {
            return JSONObject(
                mapOf(
                    "valid" to false,
                    "dnsServer" to dnsServer,
                    "dnssecStatus" to "failed",
                    "error" to "DNSSEC validation failed for $domain"
                )
            )
        }

        val targetIp = addrs.firstOrNull()
        val client = if (targetIp != null) {
            baseHttpClient.newBuilder()
                .followRedirects(true)
                .dns(object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> {
                        return if (hostname.equals(domain, ignoreCase = true)) {
                            listOf(InetAddress.getByName(targetIp))
                        } else {
                            Dns.SYSTEM.lookup(hostname)
                        }
                    }
                })
                .build()
        } else {
            baseHttpClient.newBuilder().followRedirects(true).build()
        }

        val encodedName = URLEncoder.encode(name, "UTF-8")
        val candidateUrls = listOf(
            "https://$domain/.well-known/nostr.json?name=$encodedName",
            "http://$domain/.well-known/nostr.json?name=$encodedName"
        )

        var respJson: JSONObject? = null
        for (wellKnownUrl in candidateUrls) {
            val req = Request.Builder()
                .url(wellKnownUrl)
                .header("Accept", "application/json")
                .build()
            respJson = runCatching {
                client.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) null
                    else JSONObject(resp.body?.string().orEmpty())
                }
            }.getOrNull()
            if (respJson != null) break
        }

        if (respJson == null) {
            return JSONObject(
                mapOf(
                    "valid" to false,
                    "dnsServer" to dnsServer,
                    "dnssecStatus" to dnssecStatus,
                    "error" to "Failed to fetch nostr.json for $domain"
                )
            )
        }

        val namesObj = respJson.optJSONObject("names") ?: JSONObject()
        var pubkey = namesObj.optString(name, "").trim().lowercase()
        if (pubkey.isEmpty()) pubkey = namesObj.optString(fullNip05, "").trim().lowercase()
        if (pubkey.isEmpty()) {
            val keys = namesObj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                if (k.equals(name, ignoreCase = true) || k.equals(fullNip05, ignoreCase = true)) {
                    pubkey = namesObj.optString(k, "").trim().lowercase()
                    break
                }
            }
        }
        if (!pubkey.matches(Regex("^[0-9a-f]{64}$"))) {
            return JSONObject(
                mapOf(
                    "valid" to false,
                    "dnsServer" to dnsServer,
                    "dnssecStatus" to dnssecStatus,
                    "error" to "Name '$name' not found in nostr.json"
                )
            )
        }

        val relaysArr = respJson.optJSONObject("relays")?.optJSONArray(pubkey) ?: JSONArray()
        return JSONObject().apply {
            put("valid", true)
            put("nip05", fullNip05)
            put("hex", pubkey)
            put("pubkey", pubkey)
            put("relays", relaysArr)
            put("dnsServer", dnsServer)
            put("dnssecStatus", dnssecStatus)
            put("tlsaRecords", JSONArray(tlsas))
        }
    }

    private fun resolveEns(rawName: String, dnsServers: List<String>): JSONObject {
        val name = rawName.trim().lowercase().trimEnd('.')
        require(name.endsWith(".eth")) { "ENS lookup requires .eth name" }

        val node = ensNamehash(name)
        val nodeHex = bytesToHex(node, 0, node.size)

        // 1. Check ENS Registry.resolver(bytes32 node) -> selector 0x0178b8bf
        val resolverCall = "0x0178b8bf$nodeHex"
        val resolverResp = ethCall(ENS_REGISTRY, resolverCall)
        val resolverAddr = extractAbiAddress(resolverResp)

        var ethAddress: String? = null
        val txtRecords = mutableListOf<String>()

        if (resolverAddr != null) {
            // addr(bytes32 node) -> selector 0x3b3b57de
            val addrResp = ethCall(resolverAddr, "0x3b3b57de$nodeHex")
            ethAddress = extractAbiAddress(addrResp)

            // text(bytes32 node, string key) -> selector 0x59d1d43c
            for (key in listOf("nostr", "com.twitter", "com.github", "url", "avatar")) {
                val textCall = "0x59d1d43c" + encodeBytes32AndString(nodeHex, key)
                val valHex = ethCall(resolverAddr, textCall)
                val decoded = decodeAbiString(valHex)
                if (!decoded.isNullOrBlank()) {
                    txtRecords.add("$key=$decoded")
                }
            }
        }

        // Also query configured HNS/DNS/ENS IP bridge for TXT records if ENS RPC didn't have nostr
        val hasNostr = txtRecords.any { it.startsWith("nostr=", ignoreCase = true) }
        if (!hasNostr) {
            val dnsTxt = resolveDnsTxt(name, dnsServers, "", fallbackDoh = false, dnssec = false)
            val arr = dnsTxt.optJSONArray("records")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val rec = arr.optString(i, "").trim()
                    if (rec.isNotEmpty() && !txtRecords.contains(rec)) {
                        txtRecords.add(rec)
                    }
                }
            }
        }

        return JSONObject().apply {
            put("name", name)
            put("valid", ethAddress != null || txtRecords.isNotEmpty())
            if (ethAddress != null) put("ethAddress", ethAddress)
            put("records", JSONArray(txtRecords))
            put("source", if (resolverAddr != null) "ens-rpc" else "dns-bridge")
        }
    }

    private fun ethCall(to: String, dataHex: String): String? {
        val payload = JSONObject().apply {
            put("jsonrpc", "2.0")
            put("id", 1)
            put("method", "eth_call")
            put("params", JSONArray().apply {
                put(JSONObject().apply {
                    put("to", to)
                    put("data", dataHex)
                })
                put("latest")
            })
        }.toString()

        val mediaType = "application/json; charset=utf-8".toMediaType()
        for (rpc in ensRpcs) {
            val req = Request.Builder()
                .url(rpc)
                .post(payload.toRequestBody(mediaType))
                .build()
            val result = runCatching {
                baseHttpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        null
                    } else {
                        val json = JSONObject(resp.body?.string().orEmpty())
                        json.optString("result", "").takeIf { it.startsWith("0x") && it.length > 2 }
                    }
                }
            }.getOrNull()
            if (result != null) return result
        }
        return null
    }

    private fun extractAbiAddress(hex: String?): String? {
        if (hex == null || !hex.startsWith("0x")) return null
        val clean = hex.removePrefix("0x").lowercase()
        if (clean.length < 64) return null
        val addr = clean.substring(24, 64)
        if (addr == "0".repeat(40)) return null
        return "0x$addr"
    }

    private fun encodeBytes32AndString(bytes32Hex: String, s: String): String {
        val utf = s.toByteArray(Charsets.UTF_8)
        val offsetHex = "0000000000000000000000000000000000000000000000000000000000000040"
        val lenHex = utf.size.toString(16).padStart(64, '0')
        val dataHex = bytesToHex(utf, 0, utf.size)
        val padLen = ((utf.size + 31) / 32) * 64
        return bytes32Hex + offsetHex + lenHex + dataHex.padEnd(padLen, '0')
    }

    private fun decodeAbiString(hex: String?): String? {
        if (hex == null || !hex.startsWith("0x")) return null
        val clean = hex.removePrefix("0x")
        if (clean.length < 128) return null
        val strOffsetBytes = clean.substring(0, 64).toLongOrNull(16)?.toInt() ?: return null
        val lenCharPos = strOffsetBytes * 2
        if (lenCharPos + 64 > clean.length) return null
        val strLenBytes = clean.substring(lenCharPos, lenCharPos + 64).toLongOrNull(16)?.toInt() ?: return null
        val dataStart = lenCharPos + 64
        val dataEnd = dataStart + strLenBytes * 2
        if (strLenBytes <= 0 || dataEnd > clean.length) return null
        val bytes = ByteArray(strLenBytes)
        for (i in 0 until strLenBytes) {
            bytes[i] = clean.substring(dataStart + i * 2, dataStart + i * 2 + 2).toInt(16).toByte()
        }
        return String(bytes, Charsets.UTF_8)
    }

    private fun ensNamehash(name: String): ByteArray {
        var node = ByteArray(32)
        if (name.isBlank()) return node
        val labels = name.trim().lowercase().split(".")
        for (i in labels.indices.reversed()) {
            val labelHash = keccak256(labels[i].toByteArray(Charsets.UTF_8))
            val combined = ByteArray(64)
            System.arraycopy(node, 0, combined, 0, 32)
            System.arraycopy(labelHash, 0, combined, 32, 32)
            node = keccak256(combined)
        }
        return node
    }

    // Pure-Kotlin Keccak-256 (Ethereum / ENS standard padding 0x01)
    private val keccakRc = longArrayOf(
        0x0000000000000001L, 0x0000000000008082L, -0x7fffffffffff7f76L, -0x7fffffff7fff8000L,
        0x000000000000808bL, 0x0000000080000001L, -0x7fffffff7fff7f7fL, -0x7fffffffffff7ff7L,
        0x000000000000008aL, 0x0000000000000088L, 0x0000000080008009L, 0x000000008000000aL,
        0x000000008000808bL, -0x7fffffffffffff75L, -0x7fffffffffff7f77L, -0x7fffffffffff7ffdL,
        -0x7fffffffffff7ffeL, -0x7fffffffffffff80L, 0x000000000000800aL, -0x7fffffff7ffffff6L,
        -0x7fffffff7fff7f7fL, -0x7fffffffffff7f80L, 0x0000000080000001L, -0x7fffffff7fff7ff8L
    )

    private val keccakRot = intArrayOf(
        0, 1, 62, 28, 27,
        36, 44, 6, 55, 20,
        3, 10, 43, 25, 39,
        41, 45, 15, 21, 8,
        18, 2, 61, 56, 14
    )

    private fun keccak256(input: ByteArray): ByteArray {
        val rateBytes = 136 // (1600 - 512) / 8
        val state = LongArray(25)
        var offset = 0
        while (offset + rateBytes <= input.size) {
            absorbBlock(state, input, offset, rateBytes)
            keccakF1600(state)
            offset += rateBytes
        }
        val rem = input.size - offset
        val padded = ByteArray(rateBytes)
        System.arraycopy(input, offset, padded, 0, rem)
        padded[rem] = (padded[rem].toInt() or 0x01).toByte()
        padded[rateBytes - 1] = (padded[rateBytes - 1].toInt() or 0x80).toByte()
        absorbBlock(state, padded, 0, rateBytes)
        keccakF1600(state)

        val out = ByteArray(32)
        for (i in 0 until 4) {
            val w = state[i]
            for (b in 0 until 8) {
                out[i * 8 + b] = ((w ushr (b * 8)) and 0xFFL).toByte()
            }
        }
        return out
    }

    private fun absorbBlock(state: LongArray, data: ByteArray, offset: Int, len: Int) {
        val words = len / 8
        for (i in 0 until words) {
            var w = 0L
            for (b in 0 until 8) {
                w = w or ((data[offset + i * 8 + b].toLong() and 0xFFL) shl (b * 8))
            }
            state[i] = state[i] xor w
        }
    }

    private fun keccakF1600(a: LongArray) {
        val bc = LongArray(5)
        val t = LongArray(5)
        for (round in 0 until 24) {
            for (i in 0 until 5) {
                bc[i] = a[i] xor a[i + 5] xor a[i + 10] xor a[i + 15] xor a[i + 20]
            }
            for (i in 0 until 5) {
                t[i] = bc[(i + 4) % 5] xor java.lang.Long.rotateLeft(bc[(i + 1) % 5], 1)
                for (j in 0 until 25 step 5) {
                    a[j + i] = a[j + i] xor t[i]
                }
            }
            val b = LongArray(25)
            for (y in 0 until 5) {
                for (x in 0 until 5) {
                    val idx = y * 5 + x
                    val newX = y
                    val newY = (2 * x + 3 * y) % 5
                    b[newY * 5 + newX] = java.lang.Long.rotateLeft(a[idx], keccakRot[idx])
                }
            }
            for (y in 0 until 25 step 5) {
                for (x in 0 until 5) {
                    a[y + x] = b[y + x] xor ((b[y + (x + 1) % 5].inv()) and b[y + (x + 2) % 5])
                }
            }
            a[0] = a[0] xor keccakRc[round]
        }
    }

    private fun bytesToHex(bytes: ByteArray, start: Int, end: Int): String {
        val sb = StringBuilder((end - start) * 2)
        for (i in start until end) {
            val v = bytes[i].toInt() and 0xFF
            sb.append(Character.forDigit(v ushr 4, 16))
            sb.append(Character.forDigit(v and 0x0F, 16))
        }
        return sb.toString()
    }
}
