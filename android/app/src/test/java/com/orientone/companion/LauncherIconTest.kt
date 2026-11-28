package com.orientone.companion

import android.graphics.Color
import android.graphics.drawable.AdaptiveIconDrawable
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.VectorDrawable
import androidx.test.core.app.ApplicationProvider
import android.content.Context
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class LauncherIconTest {
    @Test
    fun launcherUsesAdaptiveVectorLayersAndAndroid13Monochrome() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val icon = context.packageManager.getApplicationIcon(context.packageName)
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
    }
}
