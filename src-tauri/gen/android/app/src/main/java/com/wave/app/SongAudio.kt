package com.wave.app

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder

internal fun renderSharedAudio(context: Context, source: String, target: File, cuts: List<ShareAudioCut>) {
  val extractor = MediaExtractor()
  var decoder: MediaCodec? = null
  try {
    if (source.startsWith("content://")) extractor.setDataSource(context, Uri.parse(source), null)
    else extractor.setDataSource(source)
    val index = (0 until extractor.trackCount).firstOrNull {
      extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
    } ?: throw IllegalArgumentException("The file has no audio track.")
    extractor.selectTrack(index)
    val inputFormat = extractor.getTrackFormat(index)
    val mime = inputFormat.getString(MediaFormat.KEY_MIME) ?: throw IllegalArgumentException("The audio format is unavailable.")
    inputFormat.setInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
    val codec = MediaCodec.createDecoderByType(mime)
    decoder = codec
    codec.configure(inputFormat, null, null, 0)
    codec.start()
    RandomAccessFile(target, "rw").use { output ->
      output.setLength(0)
      output.write(ByteArray(44))
      val info = MediaCodec.BufferInfo()
      var rate = 0
      var channels = 0
      var bits = 0
      var formatCode = 0
      var frames = 0L
      var written = 0L
      var cutIndex = 0
      var inputEnded = false
      var outputEnded = false
      var idle = 0
      val ordered = cuts.sortedBy { it.startMs }
      while (!outputEnded) {
        var progressed = false
        if (!inputEnded) {
          val bufferIndex = codec.dequeueInputBuffer(10_000)
          if (bufferIndex >= 0) {
            val buffer = codec.getInputBuffer(bufferIndex) ?: throw IllegalStateException("Could not read the decoder input.")
            buffer.clear()
            val size = extractor.readSampleData(buffer, 0)
            if (size < 0) {
              codec.queueInputBuffer(bufferIndex, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
              inputEnded = true
            } else {
              codec.queueInputBuffer(bufferIndex, 0, size, extractor.sampleTime.coerceAtLeast(0), 0)
              extractor.advance()
            }
            progressed = true
          }
        }
        val bufferIndex = codec.dequeueOutputBuffer(info, 10_000)
        if (bufferIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
          val format = codec.outputFormat
          val nextRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
          val nextChannels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
          val encoding = if (format.containsKey(MediaFormat.KEY_PCM_ENCODING)) format.getInteger(MediaFormat.KEY_PCM_ENCODING)
            else AudioFormat.ENCODING_PCM_16BIT
          val nextBits = when (encoding) {
            AudioFormat.ENCODING_PCM_16BIT -> 16
            AudioFormat.ENCODING_PCM_FLOAT -> 32
            else -> throw IllegalStateException("The phone returned an unsupported audio format.")
          }
          if (rate != 0 && (rate != nextRate || channels != nextChannels || bits != nextBits)) {
            throw IllegalStateException("The audio format changes during the song.")
          }
          rate = nextRate
          channels = nextChannels
          bits = nextBits
          formatCode = if (encoding == AudioFormat.ENCODING_PCM_FLOAT) 3 else 1
          progressed = true
        } else if (bufferIndex >= 0) {
          if (info.size > 0) {
            if (rate <= 0 || channels <= 0 || bits == 0) throw IllegalStateException("The audio format is unavailable.")
            val buffer = codec.getOutputBuffer(bufferIndex) ?: throw IllegalStateException("Could not read the decoded audio.")
            buffer.clear()
            buffer.limit(info.offset + info.size)
            buffer.position(info.offset)
            val frameBytes = channels * bits / 8
            if (info.size % frameBytes != 0) throw IllegalStateException("The decoded audio is incomplete.")
            while (buffer.remaining() >= frameBytes) {
              while (cutIndex < ordered.size && frames >= sampleAt(ordered[cutIndex].endMs, rate)) cutIndex++
              val cut = ordered.getOrNull(cutIndex)
              val removed = cut != null && frames >= sampleAt(cut.startMs, rate)
              val boundary = if (cut == null) Long.MAX_VALUE
                else sampleAt(if (removed) cut.endMs else cut.startMs, rate)
              val count = minOf(buffer.remaining().toLong() / frameBytes, boundary - frames).toInt()
              if (count <= 0) throw IllegalStateException("The saved audio cuts are invalid.")
              val bytes = count * frameBytes
              if (removed) {
                buffer.position(buffer.position() + bytes)
              } else {
                if (written + bytes > 0xffff_ffffL - 36) throw IllegalStateException("The WAV file would be too large.")
                val block = ByteArray(bytes)
                buffer.get(block)
                output.write(block)
                written += bytes
              }
              frames += count
            }
          }
          outputEnded = info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0
          codec.releaseOutputBuffer(bufferIndex, false)
          progressed = true
        }
        idle = if (progressed) 0 else idle + 1
        if (idle > 1000) throw IllegalStateException("The phone could not finish decoding the audio.")
      }
      if (written == 0L || ordered.lastOrNull()?.let { sampleAt(it.endMs, rate) > frames } == true) {
        throw IllegalStateException("The audio ended before the saved cuts could be applied.")
      }
      output.seek(0)
      output.write(wavHeader(written.toInt(), rate, channels, bits, formatCode))
    }
  } finally {
    try { decoder?.stop() } catch (_: Exception) {}
    decoder?.release()
    extractor.release()
  }
}

private fun sampleAt(ms: Long, rate: Int): Long = (ms * rate + 500) / 1000

private fun wavHeader(size: Int, rate: Int, channels: Int, bits: Int, format: Int): ByteArray {
  val frameBytes = channels * bits / 8
  return ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
    put("RIFF".toByteArray(Charsets.US_ASCII))
    putInt(size + 36)
    put("WAVEfmt ".toByteArray(Charsets.US_ASCII))
    putInt(16)
    putShort(format.toShort())
    putShort(channels.toShort())
    putInt(rate)
    putInt(rate * frameBytes)
    putShort(frameBytes.toShort())
    putShort(bits.toShort())
    put("data".toByteArray(Charsets.US_ASCII))
    putInt(size)
  }.array()
}
