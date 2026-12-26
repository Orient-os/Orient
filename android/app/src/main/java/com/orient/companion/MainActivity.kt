package com.orient.companion

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

private val Obsidian = Color(0xFF050508)
private val ObsidianPanel = Color(0xFF111116)
private val OtpGold = Color(0xFFFFC764)
private val OtpGoldSoft = Color(0xFFFFE6AD)
private val OtpViolet = Color(0xFF6F6BFF)
private val OtpInk = Color(0xFFF4F1EA)
private val OtpMuted = Color(0xFFA7ABB8)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            var owner by remember { mutableStateOf(false) }
            if (owner) {
                androidx.activity.compose.BackHandler { owner = false }
                OrientCompanionApp()
            } else {
                PersonalAssistant(openOwner = { owner = true })
            }
        }
    }
}

@Composable
private fun VerificationBrandFrame(title: String, subtitle: String) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(
                brush = Brush.verticalGradient(listOf(Color(0xFF281F11), Color(0xFF0F0D0A))),
                shape = RoundedCornerShape(14.dp)
            )
            .border(1.5.dp, Color(0xFFFFCD6E), RoundedCornerShape(14.dp))
            .padding(vertical = 16.dp, horizontal = 18.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Text(
            text = title,
            color = Color(0xFFFFF8EC),
            fontSize = 24.sp,
            fontWeight = FontWeight.Black,
            letterSpacing = 1.5.sp,
            textAlign = TextAlign.Center
        )
        Spacer(Modifier.height(4.dp))
        Text(
            text = subtitle,
            color = Color(0xFFFFD98F),
            fontSize = 14.sp,
            fontWeight = FontWeight.Bold,
            textAlign = TextAlign.Center
        )
    }
}

@Composable
private fun VerificationMotif() {
    val tilts = listOf(-12f, 10f, -9f, 12f)
    val shifts = listOf(4.dp, (-6).dp, 8.dp, (-4).dp)
    Row(
        modifier = Modifier.widthIn(max = 240.dp).fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        // Decorative tiles are intentionally blank: this screen does not request an OTP.
        tilts.forEachIndexed { index, tilt ->
            Box(
                modifier = Modifier
                    .weight(1f)
                    .aspectRatio(1f)
                    .offset(y = shifts[index])
                    .graphicsLayer { rotationZ = tilt }
                    .background(Color(0xFF0B0B13), RoundedCornerShape(14.dp))
                    .border(1.5.dp, OtpViolet, RoundedCornerShape(14.dp))
            ) {}
        }
    }
}

@Composable
private fun CompanionPanel(content: @Composable ColumnScope.() -> Unit) {
    Card(
        colors = CardDefaults.cardColors(containerColor = ObsidianPanel),
        border = BorderStroke(1.dp, OtpGold.copy(alpha = 0.15f)),
        shape = RoundedCornerShape(22.dp),
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            content = content
        )
    }
}

@Composable
private fun OrientCompanionApp() {
    val scope = rememberCoroutineScope()

    var portText by remember { mutableStateOf("8080") }
    var ownerEmail by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmNewPassword by remember { mutableStateOf("") }
    var taskInput by remember { mutableStateOf("") }
    var resultText by remember { mutableStateOf("") }
    var statusText by remember { mutableStateOf("أدخل كلمة مرور المالك للاتصال بخدمة ORIENT المحلية.") }
    var isBusy by remember { mutableStateOf(false) }
    var isAuthenticated by remember { mutableStateOf(false) }
    var passwordChangeRequired by remember { mutableStateOf(false) }
    var client by remember { mutableStateOf<OwnerSessionClient?>(null) }

    fun handleFailure(error: Exception) {
        statusText = error.message ?: "تعذر الاتصال بخدمة ORIENT."
        if (error is OwnerApiException && error.statusCode == 401) {
            client?.clearSession()
            client = null
            isAuthenticated = false
        }
    }

    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = OtpGold,
            onPrimary = Color(0xFF1D1406),
            secondary = OtpGoldSoft,
            background = Obsidian,
            surface = ObsidianPanel,
            onBackground = OtpInk,
            onSurface = OtpInk,
            onSurfaceVariant = OtpMuted,
            outline = Color(0xFF4A402C),
            error = Color(0xFFFF9B9B)
        )
    ) {
        Surface(modifier = Modifier.fillMaxSize(), color = Obsidian) {
            LazyColumn(
                modifier = Modifier.fillMaxSize().padding(horizontal = 18.dp, vertical = 22.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                item {
                    Text("ORIENT", color = OtpGold, fontSize = 13.sp, fontWeight = FontWeight.Bold, letterSpacing = 2.sp)
                    Spacer(Modifier.height(6.dp))
                    Text("المرافق التنفيذي", color = OtpInk, fontSize = 28.sp, fontWeight = FontWeight.Bold)
                    Spacer(Modifier.height(6.dp))
                    Text("اتصال محلي مصادق عليه · Android", color = OtpMuted, fontSize = 13.sp)
                }

                item {
                    CompanionPanel {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text("حالة Runtime", color = OtpInk, fontWeight = FontWeight.SemiBold)
                            Text(
                                if (isAuthenticated) "متصل ومصادق عليه" else "غير متصل",
                                color = if (isAuthenticated) OtpGoldSoft else Color(0xFFFFC857),
                                fontWeight = FontWeight.Bold
                            )
                        }
                        Text(statusText, color = OtpMuted, fontSize = 13.sp)
                    }
                }

                if (!isAuthenticated) {
                    item {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(14.dp)
                        ) {
                            VerificationBrandFrame("OWNER VERIFICATION", "ORIENT · تحقق المالك")
                            VerificationMotif()
                            CompanionPanel {
                                Text("تسجيل دخول المالك", color = OtpInk, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                                Text(
                                    "يجب تشغيل ORIENT على هذا الهاتف عبر Termux. لا يُرسل التطبيق كلمة المرور إلا إلى 127.0.0.1، ولا يحفظها أو يحفظ الجلسة على القرص.",
                                    color = OtpMuted,
                                    fontSize = 13.sp
                                )
                                OutlinedTextField(
                                    value = portText,
                                    onValueChange = { value -> if (value.length <= 5 && value.all(Char::isDigit)) portText = value },
                                    modifier = Modifier.fillMaxWidth(),
                                    label = { Text("منفذ الخدمة المحلية") },
                                    singleLine = true,
                                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                                    enabled = !isBusy
                                )
                                OutlinedTextField(
                                    value = ownerEmail,
                                    onValueChange = { ownerEmail = it },
                                    modifier = Modifier.fillMaxWidth(),
                                    label = { Text("البريد الإلكتروني للمالك") },
                                    singleLine = true,
                                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
                                    enabled = !isBusy
                                )
                                OutlinedTextField(
                                    value = password,
                                    onValueChange = { password = it },
                                    modifier = Modifier.fillMaxWidth(),
                                    label = { Text("كلمة مرور المالك") },
                                    singleLine = true,
                                    visualTransformation = PasswordVisualTransformation(),
                                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                                    enabled = !isBusy
                                )
                                Button(
                                    onClick = {
                                        val port = portText.toIntOrNull()
                                        if (port == null || port !in 1..65535) {
                                            statusText = "أدخل منفذًا صحيحًا من 1 إلى 65535."
                                        } else {
                                            val candidate = try {
                                                OwnerSessionClient(port)
                                            } catch (error: Exception) {
                                                handleFailure(error)
                                                null
                                            }
                                            if (candidate != null) {
                                                isBusy = true
                                                scope.launch {
                                                    try {
                                                        statusText = candidate.login(ownerEmail, password)
                                                        client = candidate
                                                        isAuthenticated = true
                                                        passwordChangeRequired = candidate.mustChangePassword
                                                        password = ""
                                                        if (passwordChangeRequired) {
                                                            resultText = ""
                                                        } else {
                                                            resultText = candidate.fetchTasks()
                                                        }
                                                    } catch (error: Exception) {
                                                        candidate.clearSession()
                                                        handleFailure(error)
                                                    } finally {
                                                        isBusy = false
                                                    }
                                                }
                                            }
                                        }
                                    },
                                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                                    enabled = !isBusy
                                ) {
                                    if (isBusy) CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.height(18.dp))
                                    else Text("اتصال آمن", fontWeight = FontWeight.ExtraBold)
                                }
                            }
                        }
                    }
                } else if (passwordChangeRequired) {
                    item {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(14.dp)
                        ) {
                            VerificationBrandFrame("OWNER VERIFICATION", "ORIENT · تحقق المالك")
                            VerificationMotif()
                            CompanionPanel {
                                Text("تغيير كلمة المرور مطلوب", color = OtpInk, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                                Text(
                                    "تم التحقق من حساب المالك. لأمان الحساب، غيّر كلمة المرور الأولية الآن قبل استخدام مهام Runtime أو أدوات الجهاز.",
                                    color = OtpMuted,
                                    fontSize = 13.sp
                                )
                                OutlinedTextField(
                                    value = newPassword,
                                    onValueChange = { newPassword = it },
                                    modifier = Modifier.fillMaxWidth(),
                                    label = { Text("كلمة المرور الجديدة (15 حرفًا على الأقل)") },
                                    singleLine = true,
                                    visualTransformation = PasswordVisualTransformation(),
                                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                                    enabled = !isBusy
                                )
                                OutlinedTextField(
                                    value = confirmNewPassword,
                                    onValueChange = { confirmNewPassword = it },
                                    modifier = Modifier.fillMaxWidth(),
                                    label = { Text("تأكيد كلمة المرور الجديدة") },
                                    singleLine = true,
                                    visualTransformation = PasswordVisualTransformation(),
                                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                                    enabled = !isBusy
                                )
                                Button(
                                    onClick = {
                                        val activeClient = client ?: return@Button
                                        if (newPassword != confirmNewPassword) {
                                            statusText = "كلمتا المرور غير متطابقتين."
                                        } else {
                                            isBusy = true
                                            scope.launch {
                                                try {
                                                    statusText = activeClient.changePassword(newPassword, confirmNewPassword)
                                                    passwordChangeRequired = activeClient.mustChangePassword
                                                    newPassword = ""
                                                    confirmNewPassword = ""
                                                    resultText = activeClient.fetchTasks()
                                                    statusText = "تم تغيير كلمة المرور. اتصال Runtime جاهز."
                                                } catch (error: Exception) {
                                                    handleFailure(error)
                                                } finally {
                                                    isBusy = false
                                                }
                                            }
                                        }
                                    },
                                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                                    enabled = !isBusy && newPassword.isNotBlank() && confirmNewPassword.isNotBlank()
                                ) {
                                    if (isBusy) CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.height(18.dp))
                                    else Text("حفظ كلمة المرور والمتابعة", fontWeight = FontWeight.ExtraBold)
                                }
                                TextButton(
                                    onClick = {
                                        val activeClient = client
                                        isBusy = true
                                        scope.launch {
                                            try { activeClient?.logout() } catch (_: Exception) { }
                                            finally {
                                                activeClient?.clearSession()
                                                client = null
                                                isAuthenticated = false
                                                passwordChangeRequired = false
                                                newPassword = ""
                                                confirmNewPassword = ""
                                                statusText = "تم تسجيل الخروج."
                                                isBusy = false
                                            }
                                        }
                                    },
                                    modifier = Modifier.align(Alignment.End),
                                    enabled = !isBusy
                                ) { Text("تسجيل الخروج") }
                            }
                        }
                    }
                } else {
                    item { PhoneToolsCard() }
                    item {
                        CompanionPanel {
                            Text("تنفيذ مهمة", color = OtpInk, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                            Text(
                                "يُرسل الطلب إلى Runtime الحالي، الذي يطبّق سياساته وصلاحيات الأدوات. هذا لا يفعّل تلقائيًا قدرات غير مسجلة في الخادم.",
                                color = OtpMuted,
                                fontSize = 13.sp
                            )
                            OutlinedTextField(
                                value = taskInput,
                                onValueChange = { taskInput = it },
                                modifier = Modifier.fillMaxWidth(),
                                label = { Text("اكتب المهمة") },
                                minLines = 3,
                                maxLines = 6,
                                enabled = !isBusy
                            )
                            Button(
                                onClick = {
                                    val activeClient = client ?: return@Button
                                    isBusy = true
                                    scope.launch {
                                        try {
                                            statusText = "تم إرسال المهمة؛ بانتظار نتيجة Runtime…"
                                            resultText = activeClient.executeTask(taskInput)
                                            statusText = "وصلت استجابة من Runtime."
                                        } catch (error: Exception) {
                                            handleFailure(error)
                                        } finally {
                                            isBusy = false
                                        }
                                    }
                                },
                                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                                enabled = !isBusy && taskInput.isNotBlank()
                            ) { Text("تنفيذ المهمة", fontWeight = FontWeight.ExtraBold) }

                            OutlinedButton(
                                onClick = {
                                    val activeClient = client ?: return@OutlinedButton
                                    isBusy = true
                                    scope.launch {
                                        try {
                                            resultText = activeClient.fetchTasks()
                                            statusText = "تم تحديث قائمة المهام من واجهة API الموحدة."
                                        } catch (error: Exception) {
                                            handleFailure(error)
                                        } finally {
                                            isBusy = false
                                        }
                                    }
                                },
                                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                                enabled = !isBusy
                            ) { Text("تحديث قائمة المهام") }

                            TextButton(
                                onClick = {
                                    val activeClient = client
                                    isBusy = true
                                    scope.launch {
                                        try {
                                            activeClient?.logout()
                                            statusText = "تم تسجيل الخروج."
                                        } catch (error: Exception) {
                                            statusText = error.message ?: "تعذر إنهاء الجلسة عن بُعد."
                                        } finally {
                                            activeClient?.clearSession()
                                            client = null
                                            isAuthenticated = false
                                            passwordChangeRequired = false
                                            resultText = ""
                                            taskInput = ""
                                            isBusy = false
                                        }
                                    }
                                },
                                modifier = Modifier.align(Alignment.End),
                                enabled = !isBusy
                            ) { Text("تسجيل الخروج") }
                        }
                    }

                    if (resultText.isNotBlank()) {
                        item {
                            CompanionPanel {
                                Text("استجابة الخادم", color = OtpInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                                Text(resultText, color = OtpMuted, fontSize = 12.sp)
                            }
                        }
                    }
                }

                item {
                    CompanionPanel {
                        Text("حدود القدرات الحالية", color = OtpInk, fontWeight = FontWeight.Bold)
                        Text("• تنفيذ المهام وسجل التنفيذات: عبر Runtime بعد المصادقة.", color = OtpMuted, fontSize = 13.sp)
                        Text("• البحث الخارجي وقراءة/كتابة الملفات: لا تُعرض كقدرات جاهزة ما لم تكن أدواتها مسجلة ومصرحًا بها في الخادم.", color = OtpMuted, fontSize = 13.sp)
                        Text("• جهات الاتصال: بحث محلي بإذن واضح، وفتح شاشة الاتصال للتأكيد اليدوي. التعرف التلقائي على المكالمات الواردة وتسجيل المكالمات غير مفعّلين.", color = OtpMuted, fontSize = 13.sp)
                    }
                }
            }
        }
    }
}
