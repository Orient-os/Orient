package com.orient.companion

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PersonalClientTest {
    @Test fun interruptedWriteIsNotSentAgain() = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1",0),0)
        val writes = java.util.concurrent.atomic.AtomicInteger()
        val sessions = java.util.concurrent.atomic.AtomicInteger()
        server.createContext("/") { x ->
            x.requestBody.use { it.readBytes() }
            var status=200
            val json=when(x.requestURI.path){
                "/api/auth/login" -> {
                    x.responseHeaders.add("Set-Cookie","orient_user_session="+"s".repeat(43)+"; HttpOnly")
                    JSONObject().put("role","user")
                }
                "/api/v1/user/chat/session" -> {
                    if(sessions.incrementAndGet()==1) status=401
                    JSONObject().put("apiVersion",1).put("sessionTag","1".repeat(64)).put("csrfToken","c".repeat(43))
                }
                "/api/v1/user/chat/initialize" -> JSONObject().put("apiVersion",1).put("initTag","2".repeat(64))
                else -> { writes.incrementAndGet();x.close();return@createContext }
            }
            val bytes=json.toString().toByteArray()
            x.sendResponseHeaders(status,bytes.size.toLong())
            x.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val client=PersonalClient(server.address.port)
            client.signIn("Sample","test-only secret phrase",false)
            assertTrue(runCatching {client.save(null,"file","notes")}.isFailure)
            assertEquals(1,writes.get())
        } finally {server.stop(0)}
    }

    @Test fun personalSessionAndWorkspace() = runBlocking {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val calls = mutableListOf<String>()
        val cookie = "orient_user_session=" + "a".repeat(43)
        val tag = "1".repeat(64)
        val csrf = "b".repeat(43)
        val proof = "2".repeat(64)
        val file = """{"id":"f","title":"Notes","input":"My note","revision":1}"""
        server.createContext("/") { x ->
            val route = x.requestURI.path
            calls.add(route)
            val headers = x.requestHeaders
            val input = x.requestBody.bufferedReader().readText()
            val body = if (input.isEmpty()) JSONObject() else JSONObject(input)
            var status = 200
            val result = when (route) {
                "/api/auth/login" -> {
                    x.responseHeaders.add("Set-Cookie", "$cookie; Path=/; HttpOnly")
                    """{"role":"user"}"""
                }
                "/api/v1/user/chat/session" -> if (headers.getFirst("Cookie") == cookie)
                    """{"apiVersion":1,"sessionTag":"$tag","csrfToken":"$csrf","answerReady":false}""" else {status=401; """{"code":"USER_AUTH_REQUIRED"}"""}
                "/api/v1/user/chat/initialize" -> if (headers.getFirst("X-Orient-CSRF")==csrf)
                    """{"apiVersion":1,"initTag":"$proof"}""" else "{}"
                "/api/v1/user/chat/personal" -> {
                    if (headers.getFirst("X-Orient-User-Chat-Session") != tag ||
                        headers.getFirst("X-Orient-User-Chat-Init") != proof ||
                        headers.getFirst("Cookie") != cookie || body.has("userId") ||
                        headers.getFirst("Origin") != "http://127.0.0.1:${server.address.port}") {
                        status = 403
                        "{}"
                    } else when (body.getString("kind")) {
                        "ask" -> """{"apiVersion":1,"code":"WORKSPACE_MATCHES","hits":[{"id":"f","title":"موعد","revision":4,"line":2,"offset":0,"clipped":false,"excerpt":"الثلاثاء"}]}"""
                        "day" -> """{"apiVersion":1,"code":"PERSONAL_DAY","truncated":false,"items":[{"id":"f","revision":4,"entries":[{"text":"صيانة","done":false}]}]}"""
                        "save-day" -> if(body.getString("date")=="2026-12-26" && body.getString("input")=="☐ صيانة")
                            """{"apiVersion":1,"code":"DAY_SAVED","duplicate":false}""" else "{}"
                        "check" -> if(body.getString("revision")=="4" && body.getString("index")=="0" && body.getString("checked")=="1")
                            """{"apiVersion":1,"code":"DAY_CHECKED","revision":5}""" else "{}"
                        "files" -> """{"apiVersion":1,"items":[$file]}"""
                        "save" -> if(body.optString("revision")=="1"){
                            status=409
                            """{"code":"WORKSPACE_CHANGED"}"""
                        } else """{"apiVersion":1,"item":$file}"""
                        "plan" -> """{"apiVersion":1,"text":"☐ Notes"}"""
                        else -> {status=401; "{}"}
                    }
                }
                else -> {status=400; "{}"}
            }
            val bytes = result.toByteArray()
            x.sendResponseHeaders(status, bytes.size.toLong())
            x.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val api = PersonalClient(server.address.port)
            api.signIn("Sample", "local fixture password", false)
            assertTrue(api.connected)
            assertEquals("☐ Notes", api.prepare("plan","Notes"))
            val saved = api.save(null, "Notes", "My note")
            assertEquals("My note", saved.text)
            assertEquals("f", api.files().single().id)
            val hit = api.ask("ما الموعد؟").single()
            assertEquals("الثلاثاء",hit.excerpt)
            assertEquals(2,hit.line)
            assertEquals(4L,hit.revision)
            assertFalse(api.saveDay("☐ صيانة","2026-12-26"))
            val list = api.day("2026-12-26").items.single()
            assertFalse(list.entries.first().done)
            assertEquals(5L,api.checkItem(list,0,true))
            assertEquals(409,(runCatching { api.save(saved, "Notes", "new") }.exceptionOrNull() as PersonalError).status)
            assertEquals(401,(runCatching { api.read("f") }.exceptionOrNull() as PersonalError).status)
            assertFalse(api.connected)
            assertFalse(calls.any { it.contains("/owner") })
            assertEquals(1,calls.count { it.endsWith("/initialize") })
        } finally { server.stop(0) }
    }
}
