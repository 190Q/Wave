package com.wave.app

import android.content.Intent
import android.net.Uri
import android.os.ParcelFileDescriptor
import androidx.core.content.FileProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class ShareTest {
  @Test
  fun textUsesAnAndroidSendIntent() {
    val intent = shareTextIntent("Playlist\n1 song\n\n1. Artist - Song")
    assertEquals(Intent.ACTION_SEND, intent.action)
    assertEquals("text/plain", intent.type)
    assertEquals("Playlist\n1 song\n\n1. Artist - Song", intent.getStringExtra(Intent.EXTRA_TEXT))
  }

  @Test
  fun playlistUsesAReadableCacheUri() {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val directory = File(context.cacheDir, "wave-shares/test").apply { mkdirs() }
    val file = File(directory, "Playlist.wavelist")
    try {
      file.writeText("test playlist")
      val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
      val intent = shareFileIntent(uri)
      assertEquals(Intent.ACTION_SEND, intent.action)
      assertEquals("application/octet-stream", intent.type)
      assertEquals("content", uri.scheme)
      assertEquals(uri, intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
      assertEquals(uri, intent.clipData?.getItemAt(0)?.uri)
      assertTrue(intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
      assertEquals("test playlist", context.contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() })
      context.grantUriPermission("com.android.shell", uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
      try {
        val output = instrumentation.uiAutomation.executeShellCommand("content read --uri $uri")
        assertEquals("test playlist", ParcelFileDescriptor.AutoCloseInputStream(output).bufferedReader().use { it.readText() })
      } finally {
        context.revokeUriPermission("com.android.shell", uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
    } finally {
      file.delete()
      directory.delete()
    }
  }
}
