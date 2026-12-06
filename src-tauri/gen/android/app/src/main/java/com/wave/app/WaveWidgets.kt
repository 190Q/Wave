package com.wave.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.os.Bundle
import android.util.Log
import android.widget.RemoteViews
import androidx.core.content.ContextCompat
import androidx.core.graphics.ColorUtils
import kotlin.math.roundToInt

class CircleWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) =
    WaveWidgets.refresh(context)

  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) =
    WaveWidgets.refresh(context)
}

class ArtworkWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) =
    WaveWidgets.refresh(context)

  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) =
    WaveWidgets.refresh(context)
}

class CompactWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) =
    WaveWidgets.refresh(context)

  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) =
    WaveWidgets.refresh(context)
}

internal object WaveWidgets {
  private data class Style(
    val provider: Class<out AppWidgetProvider>,
    val layout: Int,
    val circle: Boolean
  )

  private val styles = listOf(
    Style(CircleWidgetProvider::class.java, R.layout.widget_circle, true),
    Style(ArtworkWidgetProvider::class.java, R.layout.widget_artwork, false),
    Style(CompactWidgetProvider::class.java, R.layout.widget_compact, false)
  )
  private val backgrounds = HashMap<Boolean, Pair<String, Bitmap>>()
  private var artworkSource: Bitmap? = null
  private var widgetArtwork: Bitmap? = null
  private var lastUpdate: List<Any?>? = null

  fun refresh(context: Context) {
    try {
      val manager = AppWidgetManager.getInstance(context)
      if (styles.none { manager.getAppWidgetIds(ComponentName(context, it.provider)).isNotEmpty() }) return
      val song = MediaPlayback.currentSong ?: restoredSong(context)
      update(context, song, song?.let { MediaPlayback.artworkFor(it) }, false, force = true)
    } catch (error: Exception) {
      Log.w("Wave", "the playback widgets could not be refreshed", error)
    }
  }

  private fun restoredSong(context: Context): Song? {
    val track = NativePlayback.recentTrack(context) ?: return null
    val state = NativePlayback.snapshot(context)
    return Song().apply {
      title = track.optString("title")
      artist = track.optString("artist")
      artworkPath = track.optString("artwork")
      colour = track.optString("colour")
      durationMs = state.optLong("durationMs")
      positionMs = state.optLong("positionMs")
      playing = state.optBoolean("playing")
    }
  }

  fun update(context: Context, song: Song?, artwork: Bitmap?, foregroundOnly: Boolean, force: Boolean = false) {
    try {
      render(context, song, artwork, foregroundOnly, force)
    } catch (error: Exception) {
      Log.w("Wave", "the playback widgets could not be updated", error)
    }
  }

  private fun render(context: Context, song: Song?, artwork: Bitmap?, foregroundOnly: Boolean, force: Boolean) {
    val manager = AppWidgetManager.getInstance(context)
    val widgets = styles.map { style ->
      style to manager.getAppWidgetIds(ComponentName(context, style.provider))
    }.filter { it.second.isNotEmpty() }
    if (widgets.isEmpty()) return

    val controls = song != null && !foregroundOnly && NativePlayback.backgroundEnabled(context) &&
      context.getSharedPreferences("wave-media", Context.MODE_PRIVATE).getBoolean("controls-enabled", true)
    val key = listOf(
      song?.title, song?.artist, song?.artworkPath, song?.colour, song?.playing,
      song?.durationMs, song?.positionMs?.div(10_000), controls
    )
    if (!force && key == lastUpdate) return

    val accent = accent(song?.colour)
    for ((style, ids) in widgets) {
      val views = RemoteViews(context.packageName, style.layout)
      val cover = if (style.circle || artwork == null) {
        background(style.circle, song, artwork, accent)
      } else {
        widgetArtwork(artwork)
      }
      views.setImageViewBitmap(R.id.widget_background, cover)
      views.setTextViewText(R.id.widget_title, song?.title?.takeIf { it.isNotBlank() }
        ?: context.getString(R.string.widget_empty_title))
      views.setTextViewText(R.id.widget_artist, song?.artist?.takeIf { it.isNotBlank() }
        ?: context.getString(if (song == null) R.string.widget_empty_artist else R.string.widget_unknown_artist))
      views.setProgressBar(R.id.widget_progress, 1000, widgetProgress(song?.positionMs ?: 0, song?.durationMs ?: 0), false)

      val open = open(context)
      views.setOnClickPendingIntent(R.id.widget_root, open)
      for ((id, action) in listOf(
        R.id.widget_previous to "previous",
        R.id.widget_rewind to "rewind",
        R.id.widget_play to "toggle",
        R.id.widget_forward to "forward",
        R.id.widget_next to "next"
      )) {
        val button = if (action == "toggle" && song?.playing == true) "pause" else action
        views.setInt(id, "setBackgroundResource", 0)
        views.setViewPadding(id, 0, 0, 0, 0)
        views.setImageViewBitmap(id, button(context, button, accent, style))
        views.setContentDescription(id, context.getString(when {
          !controls -> R.string.widget_open
          action == "previous" -> R.string.widget_previous
          action == "rewind" -> R.string.widget_rewind
          action == "forward" -> R.string.widget_forward
          action == "next" -> R.string.widget_next
          song?.playing == true -> R.string.widget_pause
          else -> R.string.widget_play
        }))
        views.setOnClickPendingIntent(id, if (controls) control(context, action) else open)
      }
      for (id in ids) {
        try {
          manager.updateAppWidget(id, views)
        } catch (error: RuntimeException) {
          Log.w("Wave", "the playback widget could not be updated", error)
        }
      }
    }
    lastUpdate = key
  }

  private fun open(context: Context): PendingIntent =
    PendingIntent.getActivity(
      context, 0,
      Intent(context, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

  private fun control(context: Context, action: String): PendingIntent {
    val offset = when (action) {
      "rewind" -> -MediaSeek.STEP_MS
      "forward" -> MediaSeek.STEP_MS
      else -> null
    }
    val intent = Intent(context, MediaActionReceiver::class.java)
      .setAction("${MediaPlayback.ACTION_CONTROL}.WIDGET")
      .putExtra(MediaPlayback.EXTRA_PRESS, if (offset == null) action else "seekBy")
    if (offset != null) intent.putExtra(MediaPlayback.EXTRA_VALUE, offset)
    return PendingIntent.getBroadcast(
      context, when (action) { "previous" -> 1; "next" -> 2; "rewind" -> 4; "forward" -> 5; else -> 3 },
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun accent(value: String?): Int {
    val colour = try {
      val text = value?.trim().orEmpty()
      if (text.isEmpty()) Color.rgb(135, 117, 184) else Color.parseColor(text)
    } catch (_: IllegalArgumentException) {
      Color.rgb(135, 117, 184)
    }
    return ColorUtils.blendARGB(colour, Color.WHITE, 0.58f)
  }

  private fun widgetArtwork(source: Bitmap): Bitmap {
    if (source === artworkSource) return widgetArtwork!!
    val longest = maxOf(source.width, source.height)
    val result = if (longest <= 384) source else {
      val scale = 384f / longest
      Bitmap.createScaledBitmap(source, (source.width * scale).toInt().coerceAtLeast(1),
        (source.height * scale).toInt().coerceAtLeast(1), true)
    }
    artworkSource = source
    widgetArtwork = result
    return result
  }

  private fun background(circle: Boolean, song: Song?, artwork: Bitmap?, accent: Int): Bitmap {
    val key = "${song?.artworkPath}|$accent|${artwork != null}"
    backgrounds[circle]?.let { if (it.first == key) return it.second }
    val width = if (circle) 400 else 600
    val height = if (circle) 400 else 280
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    val bounds = RectF(0f, 0f, width.toFloat(), height.toFloat())
    val clip = Path().apply {
      if (circle) addOval(bounds, Path.Direction.CW)
      else addRoundRect(bounds, 52f, 52f, Path.Direction.CW)
    }
    canvas.clipPath(clip)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    canvas.drawColor(Color.rgb(24, 22, 31))
    if (artwork != null) {
      val scale = maxOf(width.toFloat() / artwork.width, height.toFloat() / artwork.height)
      val drawnWidth = artwork.width * scale
      val drawnHeight = artwork.height * scale
      val target = RectF(
        (width - drawnWidth) / 2, (height - drawnHeight) / 2,
        (width + drawnWidth) / 2, (height + drawnHeight) / 2
      )
      canvas.drawBitmap(artwork, null as Rect?, target, paint)
    } else {
      paint.shader = LinearGradient(0f, 0f, width.toFloat(), height.toFloat(),
        ColorUtils.blendARGB(accent, Color.BLACK, 0.65f), Color.rgb(19, 21, 31), Shader.TileMode.CLAMP)
      canvas.drawRect(bounds, paint)
      paint.shader = null
    }
    paint.shader = LinearGradient(0f, 0f, 0f, height.toFloat(),
      intArrayOf(0x99000000.toInt(), 0x66000000, 0xcc000000.toInt()), null, Shader.TileMode.CLAMP)
    canvas.drawRect(bounds, paint)
    paint.shader = null
    backgrounds[circle] = key to bitmap
    return bitmap
  }

  private fun button(context: Context, action: String, accent: Int, style: Style): Bitmap {
    val play = action == "toggle" || action == "pause"
    val compact = style.layout == R.layout.widget_compact
    val filled = style.circle || play
    val width = when {
      style.circle && !play -> 32
      style.circle -> 48
      play && !compact -> 68
      compact && play -> 32
      compact -> 24
      else -> 36
    }
    val height = when {
      style.circle || (play && !compact) -> 48
      compact -> 32
      else -> 36
    }
    val density = context.resources.displayMetrics.density
    val bitmap = Bitmap.createBitmap(
      (width * density).roundToInt(), (height * density).roundToInt(), Bitmap.Config.ARGB_8888
    )
    bitmap.density = context.resources.displayMetrics.densityDpi
    val canvas = Canvas(bitmap)
    canvas.scale(density, density)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    if (filled) {
      paint.color = accent
      val radius = if (style.circle && !play) width / 2f else 16f
      canvas.drawRoundRect(1f, 1f, width - 1f, height - 1f, radius, radius, paint)
    }
    val icon = ContextCompat.getDrawable(context, when (action) {
      "previous" -> R.drawable.ic_wave_previous
      "rewind" -> R.drawable.ic_wave_rewind
      "forward" -> R.drawable.ic_wave_forward
      "next" -> R.drawable.ic_wave_next
      "pause" -> R.drawable.ic_wave_pause
      else -> R.drawable.ic_wave_play
    })?.mutate() ?: return bitmap
    icon.setTint(if (filled) Color.rgb(29, 29, 35) else Color.WHITE)
    val left = (width - 24) / 2
    val top = (height - 24) / 2
    icon.setBounds(left, top, left + 24, top + 24)
    icon.draw(canvas)
    return bitmap
  }
}

internal fun widgetProgress(positionMs: Long, durationMs: Long): Int {
  if (durationMs <= 0) return 0
  return (positionMs.coerceIn(0, durationMs).toDouble() / durationMs * 1000).toInt()
}
