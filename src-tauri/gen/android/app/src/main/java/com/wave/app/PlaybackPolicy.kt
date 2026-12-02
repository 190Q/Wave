package com.wave.app

internal fun notificationPermissionNeeded(
  supported: Boolean,
  granted: Boolean,
  requested: Boolean,
  deniedBefore: Boolean
): Boolean = supported && !granted && !requested && !deniedBefore

internal fun playbackWakeLockNeeded(foreground: Boolean, playing: Boolean): Boolean =
  foreground && playing

internal fun playbackServiceCanStop(uiConnected: Boolean, playing: Boolean, pending: Boolean): Boolean =
  !uiConnected && !playing && !pending

internal fun audiobookRewindPosition(
  playing: Boolean, mediaType: String?, enabled: Boolean, seconds: Int,
  longOnly: Boolean, minMinutes: Int, durationMs: Long, positionMs: Long
): Long? {
  if (!playing || mediaType != "audiobook" || !enabled ||
    (longOnly && durationMs <= minMinutes.coerceIn(1, 1440) * 60_000L)) return null
  return (positionMs - seconds.coerceIn(1, 300) * 1000L).coerceAtLeast(0)
}

internal const val PLAYBACK_IDLE_TIMEOUT_MS = 10 * 60_000L

internal class PlaybackIdleTimeout(private val delayMs: Long = PLAYBACK_IDLE_TIMEOUT_MS) {
  private var pausedAt: Long? = null

  fun remaining(eligible: Boolean, now: Long): Long? {
    if (!eligible) {
      pausedAt = null
      return null
    }
    val started = pausedAt ?: now.also { pausedAt = it }
    return (delayMs - (now - started).coerceAtLeast(0)).coerceAtLeast(0)
  }
}

internal fun artworkSampleSize(width: Int, height: Int, maxEdge: Int): Int {
  if (width <= 0 || height <= 0 || maxEdge <= 0) return 1
  val longest = maxOf(width, height).toLong()
  var sample = 1
  while ((longest + sample - 1) / sample > maxEdge) {
    if (sample > Int.MAX_VALUE / 2) return sample
    sample *= 2
  }
  return sample
}

internal fun artworkSideInset(width: Int, height: Int, pixels: IntArray): Int {
  val inset = (width - height) / 2
  if (inset < maxOf(2, width / 20)) return 0
  val colour = pixels[0]
  val borderPixels = (width - height) * height
  val allowedDifferences = borderPixels / 50
  var differences = 0
  for (y in 0 until height) {
    for (x in 0 until width) {
      if (x in inset until inset + height) continue
      if (artworkColoursDiffer(pixels[y * width + x], colour) && ++differences > allowedDifferences) {
        return 0
      }
    }
  }
  val minimumContent = height * height / 50
  differences = 0
  for (y in 0 until height) {
    for (x in inset until inset + height) {
      if (artworkColoursDiffer(pixels[y * width + x], colour) && ++differences > minimumContent) {
        return inset
      }
    }
  }
  return 0
}

private fun artworkColoursDiffer(first: Int, second: Int): Boolean {
  for (shift in 0..24 step 8) {
    if (kotlin.math.abs((first ushr shift and 0xff) - (second ushr shift and 0xff)) > 10) return true
  }
  return false
}

internal class PlaybackWakeLock(
  private val acquire: () -> Unit,
  private val release: () -> Unit
) {
  private var held = false

  @Synchronized
  fun sync(foreground: Boolean, playing: Boolean) {
    val wanted = playbackWakeLockNeeded(foreground, playing)
    if (wanted == held) return
    if (wanted) acquire() else release()
    held = wanted
  }
}

internal class ArtworkCache<T>(private val decode: (String) -> T?) {
  private var path: String? = null
  private var value: T? = null

  fun get(next: String): T? {
    if (path != next) {
      path = next
      value = if (next.isEmpty()) null else decode(next)
    }
    return value
  }
}
