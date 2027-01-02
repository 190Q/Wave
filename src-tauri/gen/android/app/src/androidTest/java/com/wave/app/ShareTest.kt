package com.wave.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.net.Uri
import android.os.ParcelFileDescriptor
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class ShareTest {
  @Test
  fun opusAudioIsRenderedWithTheSelectedCut() {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val directory = File(context.cacheDir, "wave-shares/cut-test").apply { mkdirs() }
    val source = File(directory, "source.ogg")
    val original = File(directory, "original.wav")
    val edited = File(directory, "edited.wav")
    try {
      instrumentation.context.assets.open("import-opus.ogg").use { input ->
        source.outputStream().use { output -> input.copyTo(output) }
      }
      val cut = ShareAudioCut().apply { startMs = 20; endMs = 60 }
      renderSharedAudio(context, source.path, original, emptyList())
      renderSharedAudio(context, source.path, edited, listOf(cut))
      val originalBytes = original.readBytes()
      val editedBytes = edited.readBytes()
      val header = ByteBuffer.wrap(originalBytes).order(ByteOrder.LITTLE_ENDIAN)
      val channels = header.getShort(22).toInt()
      val rate = header.getInt(24)
      val bytesPerFrame = header.getShort(32).toInt()
      assertTrue(channels > 0 && rate > 0)
      val start = 44 + rate * 20 / 1000 * bytesPerFrame
      val end = 44 + rate * 60 / 1000 * bytesPerFrame
      assertEquals(originalBytes.size - (end - start), editedBytes.size)
      assertTrue(originalBytes.copyOfRange(44, start).contentEquals(editedBytes.copyOfRange(44, start)))
      assertTrue(originalBytes.copyOfRange(end, originalBytes.size).contentEquals(editedBytes.copyOfRange(start, editedBytes.size)))
    } finally {
      source.delete()
      original.delete()
      edited.delete()
      directory.delete()
    }
  }

  @Test
  fun textUsesAnAndroidSendIntent() {
    val intent = shareTextIntent("Playlist\n1 song\n\n1. Artist - Song")
    assertEquals(Intent.ACTION_SEND, intent.action)
    assertEquals("text/plain", intent.type)
    assertEquals("Playlist\n1 song\n\n1. Artist - Song", intent.getStringExtra(Intent.EXTRA_TEXT))
  }

  @Test
  fun swellFilesUseTheCorrectTypeAndReadPermission() {
    val uri = Uri.parse("content://com.wave.app.fileprovider/test/swell.png")
    val image = shareFileIntent(uri, "png")
    assertEquals(Intent.ACTION_SEND, image.action)
    assertEquals("image/png", image.type)
    assertEquals(uri, image.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
    assertTrue(image.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)

    val analytics = shareFileIntent(uri, "db")
    assertEquals("application/octet-stream", analytics.type)
    assertEquals(uri, analytics.clipData?.getItemAt(0)?.uri)
    assertTrue(analytics.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)

    val audio = shareFileIntent(uri, "m4a")
    assertEquals("audio/mp4", audio.type)
    assertEquals(uri, audio.clipData?.getItemAt(0)?.uri)
    assertTrue(audio.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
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

  @Test
  fun copiedImageCanBePastedByAnotherApp() {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val context = instrumentation.targetContext
    val directory = File(context.cacheDir, "wave-clipboard/test").apply { mkdirs() }
    val file = File(directory, "Swell.png")
    val received = CountDownLatch(1)
    var result: String? = null
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        result = intent.getStringExtra("result")
        received.countDown()
      }
    }
    ContextCompat.registerReceiver(context, receiver, IntentFilter(ClipboardPasteActivity.CLIPBOARD_RESULT), ContextCompat.RECEIVER_EXPORTED)
    try {
      val image = Bitmap.createBitmap(2, 3, Bitmap.Config.ARGB_8888)
      file.outputStream().use { image.compress(Bitmap.CompressFormat.PNG, 100, it) }
      image.recycle()
      assertNotEquals(context.applicationInfo.uid, instrumentation.context.applicationInfo.uid)
      val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
      instrumentation.runOnMainSync { copyImageToClipboard(context, uri) }
      val testPackage = instrumentation.context.packageName
      val output = instrumentation.uiAutomation.executeShellCommand(
        "am start -W -n $testPackage/com.wave.app.ClipboardPasteActivity --es target ${context.packageName}"
      )
      val launch = ParcelFileDescriptor.AutoCloseInputStream(output).bufferedReader().use { it.readText() }
      assertTrue("The paste app did not respond: $launch", received.await(15, TimeUnit.SECONDS))
      assertEquals("image/png:2x3", result)
    } finally {
      context.unregisterReceiver(receiver)
      file.delete()
      directory.delete()
    }
  }
}
