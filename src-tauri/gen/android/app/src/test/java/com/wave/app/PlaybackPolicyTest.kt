package com.wave.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackPolicyTest {
  @Test
  fun widgetProgressStaysWithinTheTrack() {
    assertEquals(0, widgetProgress(100, 0))
    assertEquals(0, widgetProgress(-1, 100))
    assertEquals(500, widgetProgress(50, 100))
    assertEquals(1000, widgetProgress(120, 100))
    assertEquals(1000, widgetProgress(Long.MAX_VALUE, Long.MAX_VALUE))
  }

  @Test
  fun audiobookPauseRewindHonoursTheStartOfTrack() {
    fun rewind(playing: Boolean = true, type: String = "audiobook", enabled: Boolean = true,
      position: Long = 45_000L): Long? =
      audiobookRewindPosition(playing, type, enabled, 30, position)
    assertNull(rewind(enabled = false))
    assertNull(rewind(playing = false))
    assertNull(rewind(type = "music"))
    assertEquals(15_000L, rewind())
    assertEquals(0L, rewind(position = 5_000L))
  }

  @Test
  fun artworkIsSampledToFitTheMediaSession() {
    assertEquals(1, artworkSampleSize(512, 256, 512))
    assertEquals(2, artworkSampleSize(513, 400, 512))
    assertEquals(8, artworkSampleSize(4000, 3000, 512))
    assertEquals(16, artworkSampleSize(8192, 1000, 512))
    assertEquals(1 shl 30, artworkSampleSize(Int.MAX_VALUE, 1, 1))
    assertEquals(1, artworkSampleSize(-1, 100, 512))
    assertEquals(1, artworkSampleSize(100, 100, 0))
  }

  @Test
  fun matchingSideBarsAreRemovedFromMediaArtwork() {
    val width = 320
    val height = 180
    val pixels = IntArray(width * height) { 0xff582512.toInt() }
    for (y in 0 until height) {
      for (x in 70 until 250) pixels[y * width + x] = 0xffc08060.toInt()
    }
    pixels[0] = 0xff592512.toInt()
    assertEquals(70, artworkSideInset(width, height, pixels))
  }

  @Test
  fun ordinaryOrSolidArtworkIsNotCropped() {
    val width = 320
    val height = 180
    val pixels = IntArray(width * height) { 0xff582512.toInt() }
    assertEquals(0, artworkSideInset(width, height, pixels))
    for (y in 0 until height) {
      for (x in 70 until width) pixels[y * width + x] = 0xffc08060.toInt()
    }
    assertEquals(0, artworkSideInset(width, height, pixels))
    assertEquals(0, artworkSideInset(180, 180, IntArray(180 * 180)))
  }

  @Test
  fun idlePlaybackStopsOnlyWithoutAnAppOrPlayback() {
    assertFalse(playbackServiceCanStop(true, false, false))
    assertFalse(playbackServiceCanStop(false, true, false))
    assertFalse(playbackServiceCanStop(false, false, true))
    assertTrue(playbackServiceCanStop(false, false, false))
  }

  @Test
  fun idleTimeoutKeepsItsDeadlineAndResetsWhenPlaybackResumes() {
    val timeout = PlaybackIdleTimeout(600_000)
    assertEquals(600_000L, timeout.remaining(true, 1_000))
    assertEquals(300_000L, timeout.remaining(true, 301_000))
    assertEquals(0L, timeout.remaining(true, 601_000))
    assertNull(timeout.remaining(false, 601_000))
    assertEquals(600_000L, timeout.remaining(true, 602_000))
  }

  @Test
  fun wakeLockIsHeldOnlyForForegroundPlayback() {
    assertTrue(playbackWakeLockNeeded(true, true))
    assertFalse(playbackWakeLockNeeded(true, false))
    assertFalse(playbackWakeLockNeeded(false, true))
    assertFalse(playbackWakeLockNeeded(false, false))
  }

  @Test
  fun pauseReleasesTheRunningServiceLockWithoutRestartingIt() {
    var acquisitions = 0
    var releases = 0
    val lock = PlaybackWakeLock({ acquisitions += 1 }, { releases += 1 })
    lock.sync(true, true)
    lock.sync(true, true)
    assertEquals(1, acquisitions)
    lock.sync(true, false)
    assertEquals(1, releases)
    lock.sync(true, false)
    assertEquals(1, releases)
    lock.sync(true, true)
    assertEquals(2, acquisitions)
    lock.sync(false, true)
    assertEquals(2, releases)
  }

  @Test
  fun permissionIsRequestedOnceAndNotAfterAnEarlierDenial() {
    assertTrue(notificationPermissionNeeded(true, false, false, false))
    assertFalse(notificationPermissionNeeded(true, false, true, false))
    assertFalse(notificationPermissionNeeded(true, false, false, true))
    assertFalse(notificationPermissionNeeded(true, true, false, false))
    assertFalse(notificationPermissionNeeded(false, false, false, false))
  }

  @Test
  fun artworkIsReloadedAfterAFilelessTrack() {
    var decodes = 0
    val cache = ArtworkCache { path ->
      decodes += 1
      "bitmap:$path"
    }
    assertEquals("bitmap:cover.jpg", cache.get("cover.jpg"))
    assertEquals("bitmap:cover.jpg", cache.get("cover.jpg"))
    assertEquals(1, decodes)
    assertNull(cache.get(""))
    assertEquals("bitmap:cover.jpg", cache.get("cover.jpg"))
    assertEquals(2, decodes)
  }

  @Test
  fun missingArtworkIsCachedWithoutLeakingThePreviousCover() {
    var decodes = 0
    val cache = ArtworkCache { path ->
      decodes += 1
      if (path == "missing") null else path
    }
    assertEquals("cover", cache.get("cover"))
    assertNull(cache.get("missing"))
    assertNull(cache.get("missing"))
    assertEquals(2, decodes)
    assertEquals("cover", cache.get("cover"))
    assertEquals(3, decodes)
  }
}
