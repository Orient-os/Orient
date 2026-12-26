package com.orient.companion

import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.io.ByteArrayOutputStream
import org.json.JSONObject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal class PersonalError(val status: Int, val reason: String = "") : Exception()
internal data class PersonalFile(val id: String, val revision: Long, val title: String, val text: String = "")
internal data class FileMatch(
    val id: String, val title: String, val revision: Long, val line: Int,
    val excerpt: String, val offset: Int, val clipped: Boolean
)
internal data class DayEntry(val text: String, val done: Boolean)
internal data class DayList(val id: String, val revision: Long, val entries: List<DayEntry>)
internal data class PersonalDay(val items: List<DayList>, val truncated: Boolean)
internal data class ChatEntry(val id: String, val updated: String, val count: Int)

// Credentials belong only to this object. There is no persistent cookie jar.
internal class PersonalClient(port: Int = 8080) {
    init { require(port in 1..65535) }
    private val origin = "http://127.0.0.1:$port"
    private val chat = "/api/v1/user/chat"
    private var cookie = ""
    private var csrf = ""
    private var tag = ""
    private var proof = ""
    val connected: Boolean get() = tag.isNotBlank() && cookie.isNotBlank() && csrf.isNotBlank()

    fun clear() { cookie = ""; csrf = ""; tag = ""; proof = "" }

    private fun request(path: String, data: JSONObject? = null, binding: String? = null): JSONObject {
        val http = URL(origin + path).openConnection(Proxy.NO_PROXY) as HttpURLConnection
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 3500
            http.readTimeout = 12000
            http.useCaches = false
            http.setRequestProperty("Accept","application/json")
            http.setRequestProperty("Cache-Control","no-store")
            http.setRequestProperty("Origin", origin)
            if (cookie.isNotEmpty()) http.setRequestProperty("Cookie",cookie)
            if (binding != null) http.setRequestProperty("X-Orient-User-Chat-Session", binding)
            if (data != null) {
                http.requestMethod = "POST"
                if (path.startsWith(chat)) {
                    check(connected)
                    http.setRequestProperty("X-Orient-User-Chat-Session",tag)
                    http.setRequestProperty("X-Orient-CSRF",csrf)
                    if (proof.isNotEmpty()) http.setRequestProperty("X-Orient-User-Chat-Init",proof)
                }
                http.doOutput = true
                http.setRequestProperty("Content-Type","application/json; charset=utf-8")
                val bytes = data.toString().toByteArray(Charsets.UTF_8)
                http.setFixedLengthStreamingMode(bytes.size)
                http.outputStream.use { it.write(bytes) }
            }
            val status = http.responseCode
            if (status == 401) clear()
            val stream = if (status in 200..299) http.inputStream else http.errorStream
            val text = stream?.use {
                val out = ByteArrayOutputStream()
                val buffer = ByteArray(4096)
                while (true) {
                    val n = it.read(buffer)
                    if (n < 0) break
                    if (out.size() + n > 5 * 1024 * 1024) throw PersonalError(413)
                    out.write(buffer,0,n)
                }
                out.toString("UTF-8")
            } ?: ""
            if (status !in 200..299) throw PersonalError(status, runCatching { JSONObject(text).optString("code") }.getOrDefault(""))
            val json = JSONObject(text)
            if (path == "/api/auth/login" || path == "/api/auth/register") {
                val issued = http.getHeaderField("Set-Cookie")?.substringBefore(';') ?: ""
                if (json.optString("role") != "user" ||
                    !issued.matches(Regex("orient_user_session=[A-Za-z0-9_-]{43}"))) throw PersonalError(401)
                cookie = issued
            }
            if (path.startsWith(chat) && json.optInt("apiVersion") != 1) throw PersonalError(503)
            return json
        } finally { http.disconnect() }
    }

    suspend fun signIn(name: String, password: String, register: Boolean) = withContext(Dispatchers.IO) {
        clear()
        val username = name.trim()
        if (!username.matches(Regex("[A-Za-z0-9_ -]{3,32}")) || username.equals("admin",true) ||
            password.isEmpty() || password.length > 1024 || (register && password.length < 15)) throw PersonalError(400)
        // Probe the opt-in entry point without sending account data. Only a
        // reachable user-session endpoint may proceed to sign-in.
        try { request("$chat/session"); throw PersonalError(403) }
        catch(e: PersonalError) { if(e.status != 401) throw e }
        try {
            request(if (register) "/api/auth/register" else "/api/auth/login",
                JSONObject().put("username", username).put("password", password))
            val session = request("$chat/session")
            val sessionTag = session.getString("sessionTag")
            val token = session.getString("csrfToken")
            if(!sessionTag.matches(Regex("[a-f0-9]{64}")) || !token.matches(Regex("[A-Za-z0-9_-]{43}"))) throw PersonalError(401)
            csrf = token
            tag = sessionTag
        } catch(e: Exception) { clear(); throw e }
    }

    suspend fun signOut() = withContext(Dispatchers.IO) {
        try { if (connected) request("/api/auth/logout", JSONObject()) } finally { clear() }
        Unit
    }

    private fun initialize() {
        if(!connected) throw PersonalError(401)
        if(proof.isEmpty()){
            val token = request("$chat/initialize",JSONObject()).getString("initTag")
            if(!token.matches(Regex("[a-f0-9]{64}"))) throw PersonalError(403)
            proof = token
        }
    }

    private suspend fun personal(params: JSONObject) = withContext(Dispatchers.IO) {
        initialize()
        request("$chat/personal", params)
    }

    private fun command(kind:String) = JSONObject().put("kind",kind)
    private fun file(o:JSONObject) = PersonalFile(o.getString("id"),o.getLong("revision"),o.getString("title"),o.optString("input"))
    suspend fun files():List<PersonalFile> {
        val items=personal(command("files")).getJSONArray("items")
        return List(items.length()){ file(items.getJSONObject(it)) }
    }
    suspend fun read(id:String) = file(personal(command("file").put("id",id)).getJSONObject("item"))
    suspend fun save(original:PersonalFile?,title:String,text:String):PersonalFile {
        val body=command("save").put("title",title.trim()).put("input",text)
        if(original!=null)body.put("id",original.id).put("revision",original.revision.toString())
        return file(personal(body).getJSONObject("item"))
    }
    suspend fun remove(item:PersonalFile) {
        personal(command("remove").put("id",item.id).put("revision",item.revision.toString()))
    }
    suspend fun prepare(kind:String,text:String):String {
        require(kind in listOf("plan","summary","letter"))
        return personal(command(kind).put("lang","ar").put("input",text)).getString("text")
    }
    suspend fun ask(input:String):List<FileMatch> {
        require(input.isNotBlank() && input.length <= 300)
        val data = personal(command("ask").put("input", input))
        check(data.getString("code") == "WORKSPACE_MATCHES")
        val hits = data.getJSONArray("hits")
        check(hits.length() <= 3)
        return List(hits.length()) { i ->
            val hit = hits.getJSONObject(i)
            FileMatch(hit.getString("id"), hit.getString("title"), hit.getLong("revision"),
                hit.getInt("line"), hit.getString("excerpt"), hit.getInt("offset"), hit.getBoolean("clipped"))
        }
    }
    suspend fun source(hit: FileMatch): PersonalFile {
        val item = read(hit.id)
        val line = item.text.lines().getOrNull(hit.line - 1)
        if (item.id != hit.id || item.revision != hit.revision || line == null ||
            !line.startsWith(hit.excerpt, hit.offset)) throw PersonalError(409, "SOURCE_CHANGED")
        return item
    }
    suspend fun day(date:String):PersonalDay {
        val data = personal(command("day").put("date",date))
        check(data.getString("code") == "PERSONAL_DAY")
        val items = data.getJSONArray("items")
        return PersonalDay(List(items.length()) { i ->
            val row = items.getJSONObject(i)
            val entries = row.getJSONArray("entries")
            DayList(row.getString("id"), row.getLong("revision"), List(entries.length()) { j ->
                val entry = entries.getJSONObject(j)
                DayEntry(entry.getString("text"),entry.getBoolean("done"))
            })
        }, data.getBoolean("truncated"))
    }
    suspend fun saveDay(input: String, date: String): Boolean {
        val data = personal(command("save-day").put("date",date).put("input",input))
        check(data.getString("code") == "DAY_SAVED")
        return data.getBoolean("duplicate")
    }
    suspend fun checkItem(list:DayList, index:Int, done:Boolean):Long {
        require(index in list.entries.indices)
        val data = personal(command("check").put("id",list.id)
            .put("revision",list.revision.toString()).put("index",index.toString())
            .put("checked",if(done)"1" else "0"))
        check(data.getString("code") == "DAY_CHECKED")
        return data.getLong("revision")
    }
    suspend fun history():List<ChatEntry> {
        val items=personal(command("history")).getJSONArray("items")
        return List(items.length()){ i ->
            val o=items.getJSONObject(i)
            ChatEntry(o.getString("id"),o.getString("updatedAt"),o.getInt("turnCount"))
        }.sortedByDescending { it.updated }
    }
    private fun answer(turn:JSONObject):String = when {
        turn.optString("state")=="COMPLETED" -> turn.getString("answer")
        turn.optString("failureCode")=="LOCAL_MODEL_NOT_READY" -> "النموذج المحلي غير جاهز. اختر إحدى أدوات المساعد."
        else -> "لا توجد إجابة مكتملة."
    }
    suspend fun open(id:String):List<Pair<String,String>> {
        val turns=personal(command("open").put("conversationId",id)).getJSONArray("turns")
        return List(turns.length()){ i ->
            val turn=turns.getJSONObject(i)
            turn.getString("input") to answer(turn)
        }
    }
    suspend fun submit(id:String?,text:String) = withContext(Dispatchers.IO) {
        initialize()
        val kind=if(id==null)"create" else "append"
        val commandBody=command(kind)
        if(id!=null)commandBody.put("conversationId",id)
        val ticket=request("$chat/tickets",commandBody)
        val turn=request("$chat/turns",command(kind).put("ticket",ticket.getString("ticket")).put("input",text))
        if(turn.getString("requestId")!=ticket.getString("requestId") ||
            turn.getString("conversationId")!=ticket.getString("conversationId"))throw PersonalError(503)
        turn.getString("conversationId") to answer(turn)
    }
    suspend fun tasks() = withContext(Dispatchers.IO) {
        if (!connected) throw PersonalError(401)
        val key=request("/user/chat/session").getString("sessionTag")
        val items=request("/user/chat/tasks?limit=100",binding=key).getJSONArray("items")
        List(items.length()){i->val t=items.getJSONObject(i);t.getString("id") to t.getString("status")}
    }
}
