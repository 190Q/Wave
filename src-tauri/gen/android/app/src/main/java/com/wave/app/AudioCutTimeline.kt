package com.wave.app

internal data class AudioCut(val startMs: Long, val endMs: Long)

internal data class AudioSegment(val startMs: Long, val endMs: Long)

internal class AudioCutTimeline(sourceDurationMs: Long, cuts: List<AudioCut>) {
  val segments: List<AudioSegment>
  val durationMs: Long

  init {
    require(sourceDurationMs > 0 && cuts.isNotEmpty())
    val retained = mutableListOf<AudioSegment>()
    var source = 0L
    for (cut in cuts) {
      require(cut.startMs >= source && cut.endMs > cut.startMs && cut.endMs <= sourceDurationMs)
      if (cut.startMs > source) retained.add(AudioSegment(source, cut.startMs))
      source = cut.endMs
    }
    if (source < sourceDurationMs) retained.add(AudioSegment(source, sourceDurationMs))
    require(retained.isNotEmpty())
    segments = retained
    durationMs = retained.sumOf { it.endMs - it.startMs }
  }

  fun locate(editedMs: Long): Pair<Int, Long> {
    var remaining = editedMs.coerceIn(0, durationMs)
    for ((index, segment) in segments.withIndex()) {
      val length = segment.endMs - segment.startMs
      if (remaining < length || index == segments.lastIndex) return index to remaining.coerceAtMost(length)
      remaining -= length
    }
    error("No retained audio")
  }

  fun editedPosition(index: Int, positionMs: Long): Long {
    val selected = index.coerceIn(0, segments.lastIndex)
    return segments.take(selected).sumOf { it.endMs - it.startMs } +
      positionMs.coerceIn(0, segments[selected].endMs - segments[selected].startMs)
  }

  fun sourcePosition(index: Int, positionMs: Long): Long {
    val segment = segments[index.coerceIn(0, segments.lastIndex)]
    return segment.startMs + positionMs.coerceIn(0, segment.endMs - segment.startMs)
  }

  fun editedFromSource(sourceMs: Long): Long {
    var edited = 0L
    for (segment in segments) {
      if (sourceMs < segment.startMs) return edited
      if (sourceMs < segment.endMs) return edited + sourceMs - segment.startMs
      edited += segment.endMs - segment.startMs
    }
    return durationMs
  }
}
