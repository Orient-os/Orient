package com.orientone.companion

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets

internal class OwnerApiException(
    val statusCode: Int,
    val errorCode: String,
    override val message: String
) : Exception(message)

/**
 * Same-device client for the loopback-only ORIENT service.
 * Credentials and session material are intentionally held in memory only.
 */
internal class OwnerSessionClient(
    port: Int,
    private val now: () -> Long = System::currentTimeMillis
) {
    private val origin: String
    private val baseUrl: String
    private var sessionCookie: String? = null
    private var csrfToken: String? = null
    private var sessionExpiresAt: Long? = null
    var mustChangePassword: Boolean = false
        private set

    init {
        require(port in 1..65535) { "Port must be between 1 and 65535" }
        origin = "http://127.0.0.1:$port"
        baseUrl = origin
    }

    val isAuthenticated: Boolean
        get() {
            val expiry = sessionExpiresAt
            if (expiry != null && now() >= expiry) {
                clearSession()
                return false
            }
            return !sessionCookie.isNullOrBlank() &&
                !csrfToken.isNullOrBlank() &&
                expiry != null
        }

    suspend fun login(email: String, password: String): String = withContext(Dispatchers.IO) {
        val normalizedEmail = email.trim().lowercase()
        require(normalizedEmail.length in 3..254 && normalizedEmail.contains('@')) { "أدخل البريد الإلكتروني المعتمد." }
        require(password.isNotEmpty() && password.length <= 1024) { "أدخل كلمة مرور صالحة." }
        val response = request(
            method = "POST",
            path = "/owner/login",
            body = JSONObject().put("email", normalizedEmail).put("password", password).toString(),
            requiresSession = false
        )
        val json = JSONObject(response.body)
        val cookie = response.setCookie
            ?.substringBefore(';')
            ?.takeIf { it.startsWith("orient_owner_session=") && it.length > "orient_owner_session=".length }
            ?: throw IllegalStateException("الخادم لم يُصدر جلسة مالك صالحة.")
        val token = json.optString("csrfToken").takeIf { it.isNotBlank() }
            ?: throw IllegalStateException("الخادم لم يُصدر رمز حماية الجلسة.")
        val expiresAt = json.optLong("expiresAt", -1L)
        if (expiresAt <= now()) {
            throw IllegalStateException("انتهت صلاحية الجلسة أو لم يحدد الخادم وقت انتهائها.")
        }
        sessionCookie = cookie
        csrfToken = token
        sessionExpiresAt = expiresAt
        mustChangePassword = json.optBoolean("passwordChangeRequired", false)
        if (mustChangePassword) "تم التحقق من الهوية. يجب تغيير كلمة المرور قبل استخدام Runtime."
        else "تم تسجيل الدخول إلى ORIENT بنجاح."
    }

    suspend fun changePassword(password: String, confirmPassword: String): String = withContext(Dispatchers.IO) {
        require(password.length in 14..1024) { "كلمة المرور الجديدة يجب ألا تقل عن 14 حرفًا." }
        require(password == confirmPassword) { "كلمتا المرور غير متطابقتين." }
        val response = request(
            method = "POST",
            path = "/owner/password",
            body = JSONObject().put("password", password).put("confirmPassword", confirmPassword).toString(),
            includeCsrf = true
        )
        val json = JSONObject(response.body)
        val cookie = response.setCookie
            ?.substringBefore(';')
            ?.takeIf { it.startsWith("orient_owner_session=") && it.length > "orient_owner_session=".length }
            ?: throw IllegalStateException("الخادم لم يُحدّث جلسة المالك بعد تغيير كلمة المرور.")
        val token = json.optString("csrfToken").takeIf { it.isNotBlank() }
            ?: throw IllegalStateException("الخادم لم يُصدر رمز حماية جديدًا.")
        val expiresAt = json.optLong("expiresAt", -1L)
        if (expiresAt <= now()) throw IllegalStateException("الجلسة الجديدة غير صالحة أو منتهية.")
        sessionCookie = cookie
        csrfToken = token
        sessionExpiresAt = expiresAt
        mustChangePassword = json.optBoolean("passwordChangeRequired", false)
        if (mustChangePassword) throw IllegalStateException("الخادم لم يؤكد إتمام تغيير كلمة المرور.")
        "تم تغيير كلمة المرور بنجاح."
    }

    suspend fun fetchTasks(): String = withContext(Dispatchers.IO) {
        val response = request("GET", "/api/v1/tasks?limit=20")
        prettyJson(response.body)
    }

    suspend fun fetchTaskEvents(
        taskId: String,
        afterCursor: String? = null,
        limit: Int = 50
    ): String = withContext(Dispatchers.IO) {
        require(taskId.matches(Regex("[A-Za-z0-9_-]{1,200}"))) {
            "معرّف المهمة غير صالح."
        }
        require(limit in 1..100) { "حجم صفحة الأحداث يجب أن يكون من 1 إلى 100." }
        if (afterCursor != null) {
            require(afterCursor.matches(Regex("[A-Za-z0-9_-]{1,200}"))) {
                "مؤشر الأحداث غير صالح."
            }
        }
        val query = buildString {
            append("limit=")
            append(limit)
            if (afterCursor != null) {
                append("&after=")
                append(afterCursor)
            }
        }
        val response = request("GET", "/api/v1/tasks/$taskId/events?$query")
        prettyJson(response.body)
    }

    suspend fun fetchTask(taskId: String): String = withContext(Dispatchers.IO) {
        require(taskId.matches(Regex("[A-Za-z0-9_-]{1,200}"))) {
            "معرّف المهمة غير صالح."
        }
        val response = request("GET", "/api/v1/tasks/$taskId")
        prettyJson(response.body)
    }

    suspend fun fetchExecutions(): String = withContext(Dispatchers.IO) {
        val response = request("GET", "/executions?limit=20")
        prettyJson(response.body)
    }

    suspend fun executeTask(input: String): String = withContext(Dispatchers.IO) {
        val clean = input.trim()
        require(clean.isNotEmpty()) { "اكتب المهمة أولًا." }
        require(clean.length <= 5000) { "المهمة أطول من الحد المسموح." }
        val response = request(
            method = "POST",
            path = "/agent",
            body = JSONObject().put("input", clean).toString(),
            includeCsrf = true
        )
        prettyJson(response.body)
    }

    suspend fun logout() = withContext(Dispatchers.IO) {
        try {
            if (isAuthenticated) {
                request(
                    method = "POST",
                    path = "/owner/logout",
                    body = "{}",
                    includeCsrf = true
                )
            }
        } finally {
            clearSession()
        }
    }

    fun clearSession() {
        sessionCookie = null
        csrfToken = null
        sessionExpiresAt = null
        mustChangePassword = false
    }

    private fun request(
        method: String,
        path: String,
        body: String? = null,
        requiresSession: Boolean = true,
        includeCsrf: Boolean = false
    ): ApiResponse {
        if (requiresSession && !isAuthenticated) {
            throw OwnerApiException(401, "OWNER_AUTH_REQUIRED", "سجّل الدخول أولًا.")
        }

        val connection = (URL(baseUrl + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 3000
            readTimeout = 120000
            useCaches = false
            doInput = true
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Origin", origin)
            setRequestProperty("Cache-Control", "no-store")
            if (requiresSession) {
                sessionCookie?.let { setRequestProperty("Cookie", it) }
            }
            if (includeCsrf) {
                csrfToken?.let { setRequestProperty("X-ORIENT-CSRF", it) }
            }
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }

        try {
            if (body != null) {
                connection.outputStream.use { output ->
                    output.write(body.toByteArray(StandardCharsets.UTF_8))
                }
            }

            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val responseBody = stream?.use { readBounded(it) } ?: ""
            val response = ApiResponse(
                statusCode = status,
                body = responseBody,
                setCookie = connection.getHeaderField("Set-Cookie")
            )

            if (status == 401) clearSession()
            if (status !in 200..299) {
                val error = try {
                    JSONObject(responseBody)
                } catch (_: JSONException) {
                    JSONObject()
                }
                throw OwnerApiException(
                    statusCode = status,
                    errorCode = error.optString("code", "HTTP_$status"),
                    message = error.optString("message").ifBlank { "تعذر الاتصال بخدمة ORIENT (HTTP $status)." }
                )
            }
            return response
        } finally {
            connection.disconnect()
        }
    }

    private fun readBounded(input: java.io.InputStream): String {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        var total = 0
        while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            total += count
            if (total > MAX_RESPONSE_BYTES) {
                throw IllegalStateException("استجابة الخادم تجاوزت الحد الآمن.")
            }
            output.write(buffer, 0, count)
        }
        return output.toString(StandardCharsets.UTF_8.name())
    }

    private fun prettyJson(raw: String): String = try {
        when (raw.trimStart().firstOrNull()) {
            '[' -> JSONArray(raw).toString(2)
            '{' -> JSONObject(raw).toString(2)
            else -> raw
        }
    } catch (_: JSONException) {
        raw
    }

    private data class ApiResponse(
        val statusCode: Int,
        val body: String,
        val setCookie: String?
    )

    private companion object {
        const val MAX_RESPONSE_BYTES = 1024 * 1024
    }
}
