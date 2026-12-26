package com.orient.companion

import androidx.compose.foundation.Image
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.LocalDate
import kotlinx.coroutines.launch
import kotlinx.coroutines.CancellationException

private val kinds = listOf("محادثة", "رتّب يومي", "لخّص نصًا", "اكتب رسالة", "اسأل ملفاتي")
private data class AssistantRow(
    val question: String, val response: String, val plan: Boolean = false,
    val matches: List<FileMatch>? = null
)
private val tabs = listOf("المساعد","مساحتي","اليوم","السجل","حسابي")
private val states = mapOf(
    "awaiting_approval" to "بانتظار قرار المالك",
    "approved_waiting_resume" to "تمت الموافقة، بانتظار الاستئناف",
    "recovery_blocked" to "تعذّر الاستئناف. اطلب من المالك مراجعة المهمة.",
    "approval_rejected" to "الموافقة مرفوضة",
    "approval_expired" to "انتهت صلاحية الموافقة",
    "cancellation_requested" to "طُلب الإلغاء",
    "completed" to "اكتملت","cancelled" to "أُلغيت","failed" to "لم تكتمل",
    "paused" to "متوقفة","pending" to "معلّقة","running" to "قيد التنفيذ",
    "created" to "أُنشئت","queued" to "في الانتظار"
)
private fun errorText(e:Exception) = when((e as? PersonalError)?.status) {
    400 -> "راجع اسم المستخدم والنص. كلمة المرور الجديدة تحتاج إلى ١٥ حرفًا على الأقل."
    401 -> "بيانات الدخول غير صحيحة أو الجلسة انتهت."
    403 -> "تعذّر التحقق من الجلسة. أعد الاتصال بالمحرك."
    404 -> "تأكد من تفعيل المساعد على المحرك أو حدّث ملفاتك."
    409 -> when(e.reason) {
        "WORKSPACE_CHANGED" -> "تغيّر الملف على جهاز آخر. احفظ نسخة منفصلة."
        "SOURCE_CHANGED" -> "تغيّر المصدر. ابحث من جديد لعرض النسخة الحالية."
        "DAY_FULL" -> "يمكنك حفظ ٢٥٠ بندًا في اليوم الواحد."
        "WORKSPACE_FULL" -> "امتلأت المساحة. حرّر مساحة ثم حاول مجددًا."
        else -> "الاسم مستخدم أو تغيّرت حالة الطلب. حدّث البيانات."
    }
    429 -> "طلبات كثيرة. انتظر قليلًا ثم حدّث البيانات."
    else -> "تعذّر تأكيد الطلب. تحقق من اتصال المحرك وراجع السجل أو الملفات قبل إعادة المحاولة."
}

@Composable private fun Mark() {
    Row(horizontalArrangement=Arrangement.spacedBy(3.dp),verticalAlignment=Alignment.CenterVertically){
        for (column in 0..2) {
            Column(verticalArrangement=Arrangement.spacedBy(3.dp)) {
                for (row in 0..2) {
                    Surface(shape=RoundedCornerShape(3.dp),modifier=Modifier.size(9.dp),color=when {
                        column==1 && row==1 -> Color.Transparent
                        column==0 && row==0 -> Color(0xFFA3E635)
                        else -> MaterialTheme.colorScheme.onSurface
                    }) {}
                }
            }
        }
    }
}

@Composable
internal fun PersonalAssistant(openOwner:()->Unit) {
    var night by remember { mutableStateOf(false) }
    val dark = isSystemInDarkTheme() != night
    val colors = if(dark) darkColorScheme(primary=Color.White,onPrimary=Color.Black,surface=Color(0xFF1B1B1D),background=Color(0xFF1B1B1D))
        else lightColorScheme(primary=Color(0xFF18191B),onPrimary=Color.White,surface=Color.White,background=Color.White)
    val api = remember { PersonalClient() }
    val scope = rememberCoroutineScope()
    var account by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var register by remember { mutableStateOf(false) }
    var accepted by remember { mutableStateOf(false) }
    var policy by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    var tab by remember { mutableIntStateOf(0) }
    var mode by remember { mutableIntStateOf(0) }
    var draft by remember { mutableStateOf("") }
    var current by remember { mutableStateOf<String?>(null) }
    var rows by remember { mutableStateOf(emptyList<AssistantRow>()) }
    var day by remember { mutableStateOf(PersonalDay(emptyList(),false)) }
    var date by remember { mutableStateOf("") }
    var sourceLine by remember { mutableStateOf<FileMatch?>(null) }
    var history by remember { mutableStateOf(listOf<ChatEntry>()) }
    var tasks by remember { mutableStateOf(listOf<Pair<String,String>>()) }
    var files by remember { mutableStateOf(listOf<PersonalFile>()) }
    var editing by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf<PersonalFile?>(null) }
    var title by remember { mutableStateOf("") }
    var content by remember { mutableStateOf("") }
    var deleting by remember { mutableStateOf(false) }
    val scroll = rememberScrollState()
    suspend fun refreshDay() {
        val today=LocalDate.now().toString()
        day=api.day(today)
        date=today
    }
    fun clearForm() { sourceLine=null;title="";content="";editing=false;selected=null;deleting=false }
    fun clear() {
        clearForm();day=PersonalDay(emptyList(),false);date="";account="";password="";name="";tab=0;mode=0;current=null
        files=emptyList();tasks=emptyList();history=emptyList();rows=emptyList();draft=""
        accepted=false;register=false
    }
    fun run(action:suspend ()->Unit) {
        if(busy)return
        busy=true;message=""
        scope.launch {
            try { action() }
            catch(e:CancellationException){throw e}
            catch(e:Exception){if(!api.connected)clear();message=errorText(e)}
            finally{busy=false}
        }
    }
    fun go(destination:Int) {
        run {
            when(destination){
                1 -> files=api.files()
                2 -> {
                    refreshDay()
                    tasks=emptyList()
                    try { tasks=api.tasks() }
                    catch(e:PersonalError) {
                        if (e.status!=429) throw e
                        message="حدّث حالة مهام المحرك بعد قليل."
                    }
                }
                3 -> history=api.history()
            }
            clearForm();tab=destination;scroll.scrollTo(0)
        }
    }
    fun updateItem(list:DayList,index:Int,done:Boolean) {
        run {
            if(date!=LocalDate.now().toString()){
                refreshDay()
                message="بدأ يوم جديد. قوائم الأيام السابقة موجودة في مساحتك."
                return@run
            }
            try {
                val revision=api.checkItem(list,index,done)
                val entries=list.entries.mapIndexed { i, entry -> if(index==i) entry.copy(done=done) else entry }
                day=day.copy(items=day.items.map { if(it.id==list.id) list.copy(entries=entries,revision=revision) else it })
            } catch(e:PersonalError) {
                if(e.status!=409 && e.status!=404)throw e
                refreshDay()
                message="تغيّرت القائمة على جهاز آخر. عرضنا النسخة الحالية دون استبدالها."
            }
        }
    }
    fun editor(item: PersonalFile?, value:String="", label:String="", source:FileMatch?=null) {
        sourceLine=source
        selected=item;title=item?.title?:label;content=item?.text?:value
        editing=true;tab=1;scope.launch { scroll.scrollTo(0) }
    }
    fun save(copy:Boolean) {
        run {
            val saved=api.save(if(copy)null else selected,title,content)
            files=listOf(saved)+files.filterNot { it.id==saved.id }
            clearForm();message="حُفظ الملف في مساحة عملك."
        }
    }
    DisposableEffect(api) { onDispose { api.clear() } }
    CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Rtl) {
        MaterialTheme(colorScheme=colors) {
            Surface(modifier=Modifier.fillMaxSize()) {
                Column(Modifier.safeDrawingPadding().imePadding().padding(horizontal=16.dp),
                    horizontalAlignment=Alignment.CenterHorizontally) {
                    Row(Modifier.widthIn(max=830.dp).fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,
                        verticalAlignment=Alignment.CenterVertically){
                        Text("ORIENT",fontWeight=FontWeight.Bold,letterSpacing=1.6.sp,fontSize=19.sp)
                        TextButton(onClick={night=!night}) {Text(if(dark)"فاتح" else "داكن")}
                    }
                    if(busy)LinearProgressIndicator(Modifier.fillMaxWidth())
                    if(message.isNotEmpty())Text(message,modifier=Modifier.padding(vertical=6.dp))
                    Column(Modifier.weight(1f).widthIn(max=680.dp).fillMaxWidth().verticalScroll(scroll).padding(vertical=18.dp),
                        horizontalAlignment=Alignment.CenterHorizontally,verticalArrangement=Arrangement.spacedBy(13.dp)){
                        if(account.isEmpty()){
                            Spacer(Modifier.height(25.dp));Mark()
                            Text(if(register)"أنشئ حسابك" else "أهلًا بعودتك",fontSize=30.sp,fontWeight=FontWeight.SemiBold)
                            Text("مساعدك ومساحة عملك على محرك أورينت.",textAlign=TextAlign.Center)
                            OutlinedTextField(name,{if(it.length<=32)name=it},Modifier.fillMaxWidth(),enabled=!busy,
                                singleLine=true,label={Text("اسم المستخدم")},shape=RoundedCornerShape(16.dp))
                            OutlinedTextField(password,{if(it.length<=1024)password=it},Modifier.fillMaxWidth(),enabled=!busy,
                                label={Text("كلمة المرور")},singleLine=true,shape=RoundedCornerShape(16.dp),
                                visualTransformation=PasswordVisualTransformation(),
                                keyboardOptions=KeyboardOptions(keyboardType=KeyboardType.Password))
                            if(register){
                                Text("اسم من ٣ إلى ٣٢ حرفًا إنجليزيًا أو رقمًا. استخدم كلمة مرور غير شائعة من ١٥ حرفًا على الأقل.",fontSize=14.sp)
                                Row(verticalAlignment=Alignment.CenterVertically){
                                    Checkbox(accepted,{accepted=it});Text("قرأت شروط الاستخدام والخصوصية")
                                }
                            }
                            Button(modifier=Modifier.fillMaxWidth().heightIn(min=49.dp),
                                enabled=!busy&&name.isNotBlank()&&password.isNotEmpty()&&(!register||accepted),
                                onClick={run {api.signIn(name,password,register);account=name.trim();password="";scroll.scrollTo(0)}}){
                                Text(if(register)"إنشاء حساب" else "تسجيل الدخول")
                            }
                            TextButton(enabled=!busy,onClick={register=!register;accepted=false;password="";message=""}){
                                Text(if(register)"لديك حساب؟ سجّل الدخول" else "أنشئ حسابًا")
                            }
                            TextButton(onClick={policy=true}){Text("شروط الاستخدام والخصوصية")}
                            Text("نسخة اختبار تتطلب محرك Linux موثوقًا متصلًا محليًا عبر 127.0.0.1:8080. لا تدخل بياناتك قبل التوصيل.",fontSize=14.sp)
                            OutlinedButton(enabled=!busy,onClick={clear();openOwner()}){Text("دخول المالك المنفصل")}
                        }else when(tab) {
                            0 -> {
                                if(rows.isEmpty()){
                                    Spacer(Modifier.height(22.dp));Mark()
                                    Text("بماذا نبدأ اليوم؟",fontSize=28.sp,fontWeight=FontWeight.SemiBold)
                                }else{
                                    TextButton(enabled=!busy,onClick={rows=emptyList();current=null;draft="";mode=0}){Text("محادثة جديدة")}
                                    for(row in rows.takeLast(20)){
                                        val question=row.question
                                        val response=row.response
                                        Surface(Modifier.align(Alignment.End),shape=RoundedCornerShape(20.dp),color=colors.surfaceVariant){
                                            Text(question,Modifier.padding(13.dp))
                                        }
                                        Text(response,Modifier.fillMaxWidth(),lineHeight=26.sp)
                                        if(row.matches!=null){
                                            for(hit in row.matches){
                                                OutlinedCard(
                                                    modifier=Modifier.fillMaxWidth(),enabled=!busy,
                                                    onClick={run {editor(api.source(hit),source=hit)}}
                                                ) {
                                                    Column(Modifier.fillMaxWidth().padding(16.dp),verticalArrangement=Arrangement.spacedBy(8.dp)){
                                                        Text(hit.title+" · السطر "+hit.line, fontWeight=FontWeight.SemiBold)
                                                        Text(hit.excerpt,lineHeight=24.sp)
                                                        Text("فتح المصدر",color=MaterialTheme.colorScheme.primary,fontSize=14.sp)
                                                    }
                                                }
                                            }
                                        } else {
                                            if(row.plan) Button(enabled=!busy,onClick={run {
                                                if(response.length>8000||response.lines().size>250) {
                                                    message="قسّم القائمة إلى ٢٥٠ بندًا و٨٠٠٠ حرف على الأكثر."
                                                    return@run
                                                }
                                                val exists=api.saveDay(response, LocalDate.now().toString())
                                                message=if(exists)"القائمة موجودة في اليوم بالفعل." else "حُفظت القائمة في اليوم وملفاتك."
                                            }}) {Text("أضف إلى اليوم")}
                                            TextButton(enabled=!busy&&response.length<=8000,onClick={editor(null,response,"مسودة")}){Text("حفظ في مساحة عملي")}
                                        }
                                    }
                                }
                                Column(Modifier.fillMaxWidth()) {
                                    FilterChip(selected=mode==4,onClick={mode=4},label={Text(kinds[4])},
                                        modifier=Modifier.fillMaxWidth(),enabled=!busy)
                                    for(pair in listOf(0 to 1,2 to 3)){
                                        Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.spacedBy(8.dp)){
                                            for(k in listOf(pair.first,pair.second)){
                                                FilterChip(selected=mode==k,onClick={mode=k},label={Text(kinds[k])},modifier=Modifier.weight(1f),enabled=!busy)
                                            }
                                        }
                                    }
                                }
                                OutlinedTextField(draft,{if(it.length<=4000)draft=it},Modifier.fillMaxWidth(),enabled=!busy,
                                    placeholder={Text(when(mode){
                                        1 -> "افصل المهام بفاصلة"
                                        4 -> "مثلًا، متى موعد الصيانة؟"
                                        else -> "اكتب ما تريد إنجازه…"
                                    })},
                                    minLines=2,maxLines=6,shape=RoundedCornerShape(24.dp))
                                if (mode==4 && draft.length>300) Text("اختصر السؤال إلى ٣٠٠ حرف.",color=colors.error)
                                Button(enabled=!busy&&draft.isNotBlank()&&(mode!=4||draft.length<=300),onClick={run {
                                    val input=draft.trim()
                                    val reply=when(mode){
                                        0 -> {
                                            val turn=api.submit(current,input)
                                            current=turn.first
                                            AssistantRow(input,turn.second)
                                        }
                                        4 -> {
                                            val hits=api.ask(input)
                                            AssistantRow(input, if(hits.isEmpty()) "لم أجد سطرًا يجمع كلمات السؤال. جرّب كلمات أقل." else "من ملفاتك المحفوظة", matches=hits)
                                        }
                                        else -> AssistantRow(input,api.prepare(listOf("","plan","summary","letter")[mode],input),plan=mode==1)
                                    }
                                    rows=(rows+reply).takeLast(50);draft=""
                                    withFrameNanos { };scroll.scrollTo(scroll.maxValue)
                                }}){Text(when(mode){0->"إرسال";4->"البحث في ملفاتي";else->"تجهيز المسودة"})}
                                Text(when(mode){
                                    0 -> "تُحفظ المحادثة في المحرك. النموذج العام غير جاهز."
                                    4 -> "يعرض البحث مقتطفات من ملفات حسابك فقط. لا يُحفظ السؤال في السجل."
                                    else -> "الأداة تنسّق النص فقط. الحفظ اختياري."
                                },fontSize=14.sp)
                            }
                            1 -> {
                                Text("مساحة عملي",fontSize=26.sp,fontWeight=FontWeight.Bold)
                                if(editing){
                                    OutlinedTextField(title,{if(it.length<=90)title=it},Modifier.fillMaxWidth(),singleLine=true,enabled=!busy,label={Text("اسم الملف")})
                                    sourceLine?.let {
                                        Text("السطر "+it.line+" · "+it.excerpt, Modifier.fillMaxWidth(),fontWeight=FontWeight.Medium)
                                    }
                                    OutlinedTextField(content,{if(it.length<=8000){content=it;sourceLine=null}},Modifier.fillMaxWidth(),enabled=!busy,minLines=6,maxLines=14,label={Text("المحتوى")})
                                    Button(enabled=!busy&&title.isNotBlank()&&content.isNotBlank(),onClick={save(false)}){Text("حفظ")}
                                    if(selected!=null){
                                        TextButton(enabled=!busy&&title.isNotBlank()&&content.isNotBlank(),onClick={save(true)}){Text("حفظ نسخة مستقلة")}
                                        TextButton(enabled=!busy,onClick={deleting=true}){Text("حذف الملف")}
                                    }
                                    OutlinedButton(enabled=!busy&&content.length<=4000&&content.isNotBlank(),
                                        onClick={draft=content;mode=2;clearForm();tab=0}){Text("استخدام النص مع المساعد")}
                                    TextButton(enabled=!busy,onClick={clearForm()}){Text("إغلاق دون حفظ")}
                                }else{
                                    Row(horizontalArrangement=Arrangement.spacedBy(12.dp)){
                                        Button(enabled=!busy,onClick={editor(null)}){Text("ملف جديد")}
                                        OutlinedButton(enabled=!busy,onClick={go(1)}){Text("تحديث")}
                                    }
                                    if(files.isEmpty())Text("مساحتك جاهزة لأول ملف.")
                                    else TextButton(enabled=!busy,onClick={tab=0;mode=4;scope.launch{scroll.scrollTo(scroll.maxValue)}}){Text("اسأل ملفاتي")}
                                    for(f in files){
                                        TextButton(enabled=!busy,modifier=Modifier.fillMaxWidth(),onClick={run {editor(api.read(f.id))}}){Text(f.title)}
                                        HorizontalDivider()
                                    }
                                }
                            }
                            2 -> {
                                val entries=day.items.flatMap { it.entries }
                                val count=entries.count { it.done }
                                Text("اليوم",fontSize=26.sp,fontWeight=FontWeight.Bold)
                                Text("تُحفظ القوائم في ملفاتك بتاريخ الجهاز. اختر تحديث لعرض التغييرات.")
                                if(entries.isNotEmpty()){
                                    Text("أنجزت "+count+" من "+entries.size+"  ·  "+date)
                                    LinearProgressIndicator(progress={count.toFloat()/entries.size},modifier=Modifier.fillMaxWidth())
                                }
                                for(list in day.items){
                                    list.entries.forEachIndexed { index, entry ->
                                        Row(Modifier.fillMaxWidth(), verticalAlignment=Alignment.CenterVertically) {
                                            Checkbox(entry.done,onCheckedChange={done->updateItem(list,index,done)},enabled=!busy)
                                            Text(entry.text,Modifier.weight(1f))
                                        }
                                    }
                                }
                                if(day.truncated)Text("افتح بقية القوائم من مساحة عملك.")
                                OutlinedButton(enabled=!busy,onClick={tab=0;mode=1;scope.launch{scroll.scrollTo(scroll.maxValue)}}){Text("تجهيز قائمة")}
                                HorizontalDivider()
                                Text("مهام المحرك",fontSize=23.sp)
                                Text("آخر ١٠٠ مهمة · للقراءة فقط")
                                OutlinedButton(enabled=!busy,onClick={go(2)}){Text("تحديث")}
                                if(tasks.isEmpty())Text("لا توجد مهام لعرضها.")
                                for((id,status) in tasks){
                                    Text(states[status]?:"الحالة غير متاحة",fontWeight=FontWeight.SemiBold)
                                    Text(id,fontSize=13.sp);HorizontalDivider()
                                }
                            }
                            3 -> {
                                Text("سجل المحادثات",fontSize=26.sp)
                                Text("حتى ٥٠ محادثة من المحرك")
                                if(history.isEmpty())Text("لا توجد محادثات محفوظة.")
                                for(entry in history){
                                    TextButton(enabled=!busy,onClick={run {
                                        rows=api.open(entry.id).map { AssistantRow(it.first,it.second) };current=entry.id;mode=0;tab=0;draft=""
                                    }}){Text("${entry.updated.take(10)} · ${entry.count} رسائل")}
                                }
                            }
                            else -> {
                                Text(account,fontSize=26.sp)
                                Text("حساب مستخدم شخصي · المحرك المحلي")
                                TextButton(onClick={policy=true}){Text("شروط الاستخدام والخصوصية")}
                                OutlinedButton(enabled=!busy,onClick={run {try {api.signOut()} finally {clear()}}}){Text("تسجيل الخروج")}
                            }
                        }
                    }
                    if(account.isNotEmpty()){
                        Row(Modifier.widthIn(max=680.dp).fillMaxWidth()){
                            tabs.forEachIndexed { i,label ->
                                TextButton(modifier=Modifier.weight(1f),contentPadding=PaddingValues(0.dp),
                                    enabled=!busy&&!editing,onClick={go(i)}){Text(label,fontSize=14.sp,
                                    fontWeight=if(i==tab)FontWeight.Bold else FontWeight.Normal,
                                    color=if(i==tab)colors.onSurface else colors.onSurfaceVariant)}
                            }
                        }
                    }
                }
                if(policy)AlertDialog(onDismissRequest={policy=false},title={Text("شروط النسخة التجريبية")},text={
                    Text("استخدم جهازًا موثوقًا وملفات تملك حق استخدامها. لا تتجاوز صلاحيات الحساب. المحرك يحتفظ بالحساب والمحادثات والملفات المحفوظة. تسجيل الخروج لا يحذفها. مساحة العمل غير مشفّرة على مستوى التطبيق. راجع المسودات قبل استخدامها. التطبيق لا يرسلها إلى طرف آخر تلقائيًا.")
                },confirmButton={TextButton(onClick={policy=false}){Text("إغلاق")}})
                if(deleting)AlertDialog(onDismissRequest={deleting=false},title={Text("حذف الملف من حسابك؟")},text={Text(title)},
                    confirmButton={TextButton(onClick={deleting=false;selected?.let { file->run {api.remove(file);clearForm();files=api.files()} }}){Text("حذف")}},
                    dismissButton={TextButton(onClick={deleting=false}){Text("إلغاء")}})
            }
        }
    }
}
