package com.wave.app

import org.junit.Assert.assertEquals
import org.junit.Test

class AudioCutTimelineTest {
  @Test
  fun mapsEditedAndSourcePositionsAcrossCuts() {
    val timeline = AudioCutTimeline(10_000, listOf(
      AudioCut(0, 1_000), AudioCut(3_000, 5_000), AudioCut(9_000, 10_000)
    ))
    assertEquals(listOf(AudioSegment(1_000, 3_000), AudioSegment(5_000, 9_000)), timeline.segments)
    assertEquals(6_000L, timeline.durationMs)
    assertEquals(1 to 0L, timeline.locate(2_000))
    assertEquals(1 to 4_000L, timeline.locate(9_000))
    assertEquals(2_500L, timeline.editedPosition(1, 500))
    assertEquals(5_500L, timeline.sourcePosition(1, 500))
    assertEquals(2_000L, timeline.editedFromSource(4_000))
    assertEquals(2_500L, timeline.editedFromSource(5_500))
  }

  @Test(expected = IllegalArgumentException::class)
  fun rejectsOverlappingCuts() {
    AudioCutTimeline(10_000, listOf(AudioCut(1_000, 4_000), AudioCut(3_000, 5_000)))
  }

  @Test(expected = IllegalArgumentException::class)
  fun rejectsCutsRemovingTheWholeSource() {
    AudioCutTimeline(10_000, listOf(AudioCut(0, 10_000)))
  }
}
