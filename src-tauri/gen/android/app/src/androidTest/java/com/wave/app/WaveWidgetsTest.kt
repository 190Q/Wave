package com.wave.app

import android.Manifest
import android.app.ActivityManager
import android.appwidget.AppWidgetHost
import android.appwidget.AppWidgetHostView
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.drawable.BitmapDrawable
import android.os.Build
import android.view.View
import android.widget.ImageView
import android.widget.TextView
import androidx.core.content.FileProvider
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WaveWidgetsTest {
  @Test
  fun widgetsShowPlaybackAndControlContentProviderTracks() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    assumeTrue(context.packageName.endsWith(".resumptiontest"))
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val manager = AppWidgetManager.getInstance(context)
    val host = AppWidgetHost(context, 190123)
    val ids = mutableListOf<Int>()
    val views = mutableListOf<AppWidgetHostView>()
    val connected = CountDownLatch(1)
    val state = AtomicReference(JSONObject())
    val snapshots = AtomicInteger()
    var client: NativePlaybackClient? = null
    val first = File(context.cacheDir, "widget-first.wav")
    val second = File(context.cacheDir, "widget-second.wav")
    val artwork = File(context.cacheDir, "widget-artwork.png")
    writeAudio(first)
    writeAudio(second)
    Bitmap.createBitmap(256, 256, Bitmap.Config.ARGB_8888).apply {
      eraseColor(Color.rgb(70, 100, 150))
      Canvas(this).drawCircle(128f, 128f, 80f, Paint().apply { color = Color.rgb(210, 140, 120) })
      artwork.outputStream().use { compress(Bitmap.CompressFormat.PNG, 100, it) }
      recycle()
    }

    try {
      instrumentation.uiAutomation.adoptShellPermissionIdentity(Manifest.permission.BIND_APPWIDGET)
      instrumentation.runOnMainSync {
        host.startListening()
        for (provider in listOf(CircleWidgetProvider::class.java, ArtworkWidgetProvider::class.java, CompactWidgetProvider::class.java)) {
          val component = ComponentName(context, provider)
          val info = manager.installedProviders.first { it.provider == component }
          if (provider == CompactWidgetProvider::class.java && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            assertEquals(2, info.targetCellWidth)
            assertEquals(1, info.targetCellHeight)
          }
          val id = host.allocateAppWidgetId()
          ids.add(id)
          assertTrue(manager.bindAppWidgetIdIfAllowed(id, component))
          views.add(host.createView(context, id, info))
        }
        instrumentation.uiAutomation.dropShellPermissionIdentity()
        client = NativePlaybackClient(context)
        client!!.connect {
          val message = JSONObject(it)
          state.set(message)
          if (message.optString("type") == "snapshot") {
            snapshots.incrementAndGet()
            connected.countDown()
          }
        }
      }
      assertTrue(connected.await(10, TimeUnit.SECONDS))
      val firstUri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", first).toString()
      val secondUri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", second).toString()
      instrumentation.runOnMainSync {
        client!!.setVisible(true)
        client!!.send(JSONObject().put("type", "background").put("enabled", true))
        client!!.send(JSONObject().put("type", "controls").put("enabled", true))
        client!!.send(JSONObject().put("type", "queue")
          .put("tracks", JSONArray()
            .put(JSONObject().put("id", "first").put("path", firstUri)
              .put("title", "First song").put("artist", "Wave").put("durationMs", 30_000))
            .put(JSONObject().put("id", "second").put("path", secondUri)
              .put("title", "Second song").put("artist", "Wave").put("durationMs", 30_000)
              .put("artwork", artwork.absolutePath).put("colour", "#447799")))
          .put("playback", JSONObject().put("order", JSONArray().put("first").put("second")).put("cursor", 0)))
        client!!.send(JSONObject().put("type", "load").put("path", firstUri).put("positionMs", 1_000))
      }
      assertTrue(waitFor { state.get().optBoolean("live") && state.get().optString("currentId") == "first" })
      assertTrue(waitFor {
        var ready = false
        instrumentation.runOnMainSync {
          ready = views.all { it.findViewById<TextView>(R.id.widget_title)?.text == "First song" }
        }
        ready
      })
      instrumentation.runOnMainSync {
        for (view in views) {
          assertEquals("Wave", view.findViewById<TextView>(R.id.widget_artist).text)
          assertEquals("Play", view.findViewById<ImageView>(R.id.widget_play).contentDescription)
          assertEquals("Rewind 10 seconds", view.findViewById<ImageView>(R.id.widget_rewind).contentDescription)
          assertEquals("Forward 10 seconds", view.findViewById<ImageView>(R.id.widget_forward).contentDescription)
        }
      }
      for (view in views) {
        instrumentation.runOnMainSync {
          assertTrue(view.findViewById<ImageView>(R.id.widget_forward).performClick())
        }
        assertTrue(waitFor { state.get().optLong("positionMs") == 11_000L })
        instrumentation.runOnMainSync {
          assertTrue(view.findViewById<ImageView>(R.id.widget_rewind).performClick())
        }
        assertTrue(waitFor { state.get().optLong("positionMs") == 1_000L })
      }
      instrumentation.runOnMainSync {
        assertTrue(views[0].findViewById<ImageView>(R.id.widget_play).performClick())
      }
      assertTrue(waitFor { state.get().optBoolean("playing") })
      assertTrue(waitFor {
        var ready = false
        instrumentation.runOnMainSync {
          ready = views.all { it.findViewById<ImageView>(R.id.widget_play)?.contentDescription == "Pause" }
        }
        ready
      })
      instrumentation.runOnMainSync {
        assertTrue(views[2].findViewById<ImageView>(R.id.widget_play).performClick())
      }
      assertTrue(waitFor { !state.get().optBoolean("playing") })
      instrumentation.runOnMainSync {
        assertTrue(views[1].findViewById<ImageView>(R.id.widget_next).performClick())
      }
      assertTrue(waitFor { state.get().optString("currentId") == "second" })
      assertTrue(waitFor {
        var ready = false
        instrumentation.runOnMainSync {
          ready = views.all { it.findViewById<TextView>(R.id.widget_title)?.text == "Second song" }
        }
        ready
      })
      instrumentation.runOnMainSync {
        for ((index, view) in views.withIndex()) {
          val density = context.resources.displayMetrics.density
          val width = ((if (index == 0) 220 else if (index == 2) 160 else 320) * density).toInt()
          val height = ((if (index == 0) 220 else if (index == 2) 70 else 150) * density).toInt()
          view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
          view.layout(0, 0, width, height)
          for ((id, buttonWidth, buttonHeight) in listOf(
            Triple(R.id.widget_previous, if (index == 0) 32 else if (index == 2) 24 else 36, if (index == 0) 48 else if (index == 2) 32 else 36),
            Triple(R.id.widget_rewind, if (index == 0) 32 else if (index == 2) 24 else 36, if (index == 0) 48 else if (index == 2) 32 else 36),
            Triple(R.id.widget_play, if (index == 0) 48 else if (index == 2) 32 else 68, if (index == 2) 32 else 48),
            Triple(R.id.widget_forward, if (index == 0) 32 else if (index == 2) 24 else 36, if (index == 0) 48 else if (index == 2) 32 else 36),
            Triple(R.id.widget_next, if (index == 0) 32 else if (index == 2) 24 else 36, if (index == 0) 48 else if (index == 2) 32 else 36)
          )) {
            val button = view.findViewById<ImageView>(id)
            val bitmap = (button.drawable as BitmapDrawable).bitmap
            assertEquals(buttonWidth.toFloat(), bitmap.width / density, 1f)
            assertEquals(buttonHeight.toFloat(), bitmap.height / density, 1f)
            assertEquals(ImageView.ScaleType.CENTER_INSIDE, button.scaleType)
            val matrix = FloatArray(9)
            button.imageMatrix.getValues(matrix)
            assertEquals(matrix[Matrix.MSCALE_X], matrix[Matrix.MSCALE_Y], 0.001f)
            assertTrue(matrix[Matrix.MSCALE_X] <= 1.001f)
            if (index == 0 || id == R.id.widget_play) {
              assertTrue(Color.alpha(bitmap.getPixel(bitmap.width / 2, bitmap.height - (4 * density).toInt())) > 0)
            }
          }
          val background = view.findViewById<ImageView>(R.id.widget_background)
          assertTrue(background.drawable != null)
          if (index != 0) {
            assertEquals(ImageView.ScaleType.CENTER_CROP, background.scaleType)
            assertTrue(background.clipToOutline)
            val cover = (background.drawable as BitmapDrawable).bitmap
            assertEquals(256, cover.width)
            assertEquals(256, cover.height)
            val matrix = FloatArray(9)
            background.imageMatrix.getValues(matrix)
            assertEquals(matrix[Matrix.MSCALE_X], matrix[Matrix.MSCALE_Y], 0.001f)
            for ((widthDp, heightDp) in listOf(140 to 140, 360 to 90)) {
              val resizedWidth = (widthDp * density).toInt()
              val resizedHeight = (heightDp * density).toInt()
              view.measure(View.MeasureSpec.makeMeasureSpec(resizedWidth, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(resizedHeight, View.MeasureSpec.EXACTLY))
              view.layout(0, 0, resizedWidth, resizedHeight)
              background.imageMatrix.getValues(matrix)
              assertEquals(matrix[Matrix.MSCALE_X], matrix[Matrix.MSCALE_Y], 0.001f)
            }
            view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
              View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            view.layout(0, 0, width, height)
          }
          if (index == 0 || index == 2) {
            if (index == 2) {
              view.measure(View.MeasureSpec.makeMeasureSpec((130 * density).toInt(), View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec((60 * density).toInt(), View.MeasureSpec.EXACTLY))
              view.layout(0, 0, (130 * density).toInt(), (60 * density).toInt())
            }
            val buttons = listOf(R.id.widget_previous, R.id.widget_rewind, R.id.widget_play,
              R.id.widget_forward, R.id.widget_next).map { view.findViewById<ImageView>(it) }
            assertTrue(buttons.all { it.width > 0 && it.height > 0 })
            assertTrue(buttons.zipWithNext().all { (left, right) -> left.right <= right.left })
          }
          if (index == 1) {
            val previous = view.findViewById<ImageView>(R.id.widget_previous)
            val rewind = view.findViewById<ImageView>(R.id.widget_rewind)
            val progress = view.findViewById<View>(R.id.widget_progress)
            val forward = view.findViewById<ImageView>(R.id.widget_forward)
            val next = view.findViewById<ImageView>(R.id.widget_next)
            assertTrue(previous.right <= rewind.left && rewind.right <= progress.left)
            assertTrue(progress.width > 0 && progress.right <= forward.left && forward.right <= next.left)
          }
          if (index == 2) {
            val play = view.findViewById<ImageView>(R.id.widget_play)
            val matrix = FloatArray(9)
            play.imageMatrix.getValues(matrix)
            val compactWidth = play.drawable.intrinsicWidth * matrix[Matrix.MSCALE_X]
            view.measure(View.MeasureSpec.makeMeasureSpec((360 * density).toInt(), View.MeasureSpec.EXACTLY),
              View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
            view.layout(0, 0, (360 * density).toInt(), height)
            play.imageMatrix.getValues(matrix)
            val expandedWidth = play.drawable.intrinsicWidth * matrix[Matrix.MSCALE_X]
            assertEquals(matrix[Matrix.MSCALE_X], matrix[Matrix.MSCALE_Y], 0.001f)
            assertTrue(expandedWidth <= 32 * density + 1f)
            assertTrue(compactWidth > 0 && expandedWidth >= compactWidth)
          }
        }
        assertTrue(views[2].findViewById<ImageView>(R.id.widget_previous).performClick())
      }
      assertTrue(waitFor { state.get().optString("currentId") == "first" && state.get().optBoolean("playing") })
      instrumentation.runOnMainSync {
        assertTrue(views[0].findViewById<ImageView>(R.id.widget_play).performClick())
      }
      assertTrue(waitFor { !state.get().optBoolean("playing") })
      Thread.sleep(1_000)
      val process = (context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager)
        .runningAppProcesses.first { it.processName == "${context.packageName}:playback" }
      val previousSnapshots = snapshots.get()
      android.os.Process.killProcess(process.pid)
      assertTrue(waitFor { snapshots.get() > previousSnapshots })
      assertEquals("first", state.get().optString("currentId"))
      instrumentation.runOnMainSync {
        for ((index, provider) in listOf(
          CircleWidgetProvider::class.java, ArtworkWidgetProvider::class.java, CompactWidgetProvider::class.java
        ).withIndex()) {
          context.sendBroadcast(Intent(context, provider).setAction(AppWidgetManager.ACTION_APPWIDGET_UPDATE)
            .putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, intArrayOf(ids[index])))
        }
      }
      assertTrue(waitFor {
        var restored = false
        instrumentation.runOnMainSync {
          restored = views.all {
            it.findViewById<TextView>(R.id.widget_title)?.text == "First song" &&
              it.findViewById<ImageView>(R.id.widget_play)?.contentDescription == "Play"
          }
        }
        restored
      })
      instrumentation.runOnMainSync {
        assertTrue(views[1].findViewById<ImageView>(R.id.widget_play).performClick())
      }
      assertTrue(waitFor { state.get().optBoolean("playing") && state.get().optBoolean("live") })
      instrumentation.runOnMainSync {
        client!!.send(JSONObject().put("type", "controls").put("enabled", false))
      }
      assertTrue(waitFor {
        var disabled = false
        instrumentation.runOnMainSync {
          disabled = views.all { view ->
            listOf(R.id.widget_previous, R.id.widget_rewind, R.id.widget_play, R.id.widget_forward, R.id.widget_next)
              .all { view.findViewById<ImageView>(it)?.contentDescription == "Open Wave" }
          }
        }
        disabled
      })
    } finally {
      instrumentation.runOnMainSync {
        client?.let {
          it.send(JSONObject().put("type", "clear"))
          it.close()
        }
        ids.forEach { host.deleteAppWidgetId(it) }
        host.stopListening()
      }
      instrumentation.uiAutomation.dropShellPermissionIdentity()
      first.delete()
      second.delete()
      artwork.delete()
    }
  }

  private fun waitFor(condition: () -> Boolean): Boolean {
    repeat(150) {
      if (condition()) return true
      Thread.sleep(100)
    }
    return false
  }

  private fun writeAudio(file: File) {
    val samples = 240_000
    file.writeBytes(ByteBuffer.allocate(44 + samples).order(ByteOrder.LITTLE_ENDIAN).apply {
      put("RIFF".toByteArray())
      putInt(36 + samples)
      put("WAVEfmt ".toByteArray())
      putInt(16)
      putShort(1)
      putShort(1)
      putInt(8_000)
      putInt(8_000)
      putShort(1)
      putShort(8)
      put("data".toByteArray())
      putInt(samples)
      repeat(samples) { put(128.toByte()) }
    }.array())
  }
}
