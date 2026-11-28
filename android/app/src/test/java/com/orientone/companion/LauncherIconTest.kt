package com.orientone.companion

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.AdaptiveIconDrawable
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.VectorDrawable
import org.robolectric.RuntimeEnvironment
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import java.io.File
import java.io.FileOutputStream
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class LauncherIconTest {
    @Test
    fun launcherUsesAdaptiveVectorLayersAndAndroid13Monochrome() {
        val context = RuntimeEnvironment.getApplication()
        val icon = context.resources.getDrawable(R.mipmap.ic_launcher, context.theme)
        assertTrue("launcher icon must be adaptive", icon is AdaptiveIconDrawable)

        val adaptive = icon as AdaptiveIconDrawable
        assertTrue("foreground must be a vector drawable", adaptive.foreground is VectorDrawable)
        assertTrue("background must be a color drawable", adaptive.background is ColorDrawable)
        assertEquals(
            "launcher background must match the brand color",
            Color.rgb(24, 24, 27),
            (adaptive.background as ColorDrawable).color
        )
        assertNotNull("Android 13+ monochrome layer must be present", adaptive.monochrome)

        val preview = File(System.getProperty("user.dir"), "build/reports/launcher-icon/launcher-icon.png")
        preview.parentFile?.mkdirs()
        val bitmap = Bitmap.createBitmap(432, 432, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        canvas.drawColor((adaptive.background as ColorDrawable).color)
        val foreground = adaptive.foreground.mutate()
        foreground.setBounds(0, 0, bitmap.width, bitmap.height)
        foreground.draw(canvas)
        FileOutputStream(preview).use { output ->
            assertTrue("launcher preview must be written", bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
        }
    }
}
