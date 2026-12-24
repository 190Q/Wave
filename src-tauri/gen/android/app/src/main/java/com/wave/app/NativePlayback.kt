package com.wave.app

import android.content.Context
import android.media.AudioRouting
import android.media.AudioTrack
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.audio.AudioCapabilities
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import com.wave.app.eq.WaveEqAudioProcessor
import com.wave.app.eq.WaveEqBand
import com.wave.app.eq.WaveEqKind
import com.wave.app.eq.WaveEqSettings
import java.io.File
import kotlin.math.PI
import kotlin.math.cos
import org.json.JSONArray
import org.json.JSONObject

internal fun transitionFadeOutGain(progress: Double, curve: String): Float {
  val t = progress.coerceIn(0.0, 1.0)
  val gain = when (curve) {
    "linear" -> 1.0 - t
    "smoothstep" -> 1.0 - t * t * (3.0 - 2.0 * t)
    "equal-power" -> cos(t * PI / 2.0)
    else -> 1.0 - t
  }
  return gain.toFloat()
}

@OptIn(UnstableApi::class)
internal fun audioMediaItems(uri: Uri, timeline: AudioCutTimeline): List<MediaItem> =
  timeline.segments.map { segment ->
    MediaItem.Builder().setUri(uri)
      .setClippingConfiguration(MediaItem.ClippingConfiguration.Builder()
        .setStartPositionMs(segment.startMs)
        .setEndPositionMs(segment.endMs)
        .build())
      .build()
  }

internal fun randomOrderUntilCovered(
  ids: List<String>, current: String, draw: () -> String = { ids.random() },
): List<String> {
  if (ids.isEmpty()) return emptyList()
  val remaining = ids.toMutableSet()
  val order = mutableListOf(current)
  remaining.remove(current)
  while (remaining.isNotEmpty()) {
    val id = draw()
    order.add(id)
    remaining.remove(id)
  }
  return order
}

@OptIn(UnstableApi::class)
internal object NativePlayback {
  private data class TransitionFadeRequest(val outgoing: ExoPlayer, val durationMs: Long, val curve: String)

  private const val PREFERENCES = "wave-native-playback"
  private const val STATE = "state"
  private const val POSITION = "position"
  private const val EQUALISER = "equaliser"
  private const val BACKGROUND = "background-playback"
  private const val STOP_ON_CLOSE = "stop-on-close-v2"
  private const val HEADPHONE_BOOST = "headphone-boost"
  private const val AUDIOBOOK_MEDIA_BUTTONS_SEEK = "audiobook-media-buttons-seek"
  private const val AUDIOBOOK_REWIND = "audiobook-rewind"
  private const val CHECKPOINT_MS = 2000L

  private val handler = Handler(Looper.getMainLooper())
  private var context: Context? = null
  private var profile: String? = null
  private var changingProfile = false
  private var profileSwitching = false
  private var player: ExoPlayer? = null
  private var transitionOutgoing: ExoPlayer? = null
  private var transitionFade: Runnable? = null
  private var transitionFadeRequest: TransitionFadeRequest? = null
  private var equaliser = WaveEqAudioProcessor()
  private var headphoneBoost = WaveEqAudioProcessor()
  private var equaliserSettings = WaveEqSettings()
  private var ignoreAudiobookEq = false
  private var appliedEqualiserSettings: WaveEqSettings? = null
  private var headphoneBoostEnabled = true
  private var headphoneBoostActive = false
  private var audiobookMediaButtonsSeek = true
  private var audiobookRewind = JSONObject()
  private var audioTrack: AudioTrack? = null
  private var routeListener: AudioRouting.OnRoutingChangedListener? = null
  private var audioTrackGeneration = 0
  private var saved = JSONObject()
  private var path: String? = null
  private var timeline: AudioCutTimeline? = null
  private var position = 0L
  private var volume = 1f
  private var listener: ((JSONObject) -> Unit)? = null
  private var listenerOwner: Any? = null
  private var loading = false
  private var queueChanged = false
  private var pendingPlay = false
  private var pendingSystemPlay = false
  private var backgroundEnabled = true
  private var stopOnClose = false
  private var uiVisible = false
  val uiConnected: Boolean get() = uiVisible || listenerOwner != null
  val wantsPlayback: Boolean get() = pendingPlay || player?.let {
    it.playWhenReady && it.playbackState != Player.STATE_ENDED && it.playerError == null
  } == true
  private val checkpoint = object : Runnable {
    override fun run() {
      if (player?.isPlaying != true) return
      publish()
    }
  }

  private fun editedPosition(): Long {
    val playback = player?.takeIf { it.currentMediaItem != null } ?: return position
    return timeline?.editedPosition(playback.currentMediaItemIndex, playback.currentPosition)
      ?: playback.currentPosition.coerceAtLeast(0)
  }

  private fun trackTimeline(track: JSONObject?): AudioCutTimeline? {
    if (track?.has("audioCutError") == true && !track.isNull("audioCutError")) {
      throw IllegalArgumentException("The cut record is unavailable")
    }
    if (track == null || !track.has("audioCuts") || track.isNull("audioCuts")) return null
    val values = track.optJSONArray("audioCuts")
      ?: throw IllegalArgumentException("Invalid audio cuts")
    if (values.length() == 0) return null
    throw IllegalArgumentException("Cut playback is unavailable")
  }

  private fun failInvalidCuts(error: IllegalArgumentException) {
    Log.w("Wave", "the audio cuts are invalid", error)
    finishTransition()
    pendingPlay = false
    pendingSystemPlay = false
    loading = true
    player?.stop()
    player?.clearMediaItems()
    loading = false
    timeline = null
    listener?.invoke(JSONObject().put("type", "error"))
    publish()
  }

  fun backgroundEnabled(context: Context): Boolean {
    initialise(context)
    return backgroundEnabled
  }

  fun setBackgroundEnabled(context: Context, enabled: Boolean) {
    initialise(context)
    backgroundEnabled = enabled
    preferences(context).edit()
      .putBoolean(BACKGROUND, enabled).apply()
    if (!enabled && !uiVisible) pauseInBackground()
    WaveWidgets.refresh(context)
  }

  fun setStopOnClose(context: Context, enabled: Boolean) {
    initialise(context)
    stopOnClose = enabled
    preferences(context).edit()
      .putBoolean(STOP_ON_CLOSE, enabled).apply()
  }

  fun onAppClosed(context: Context) {
    initialise(context)
    if (!stopOnClose) return
    release()
    MediaPlayback.clear(context)
  }

  fun setHeadphoneBoostEnabled(context: Context, enabled: Boolean) {
    initialise(context)
    headphoneBoostEnabled = enabled
    preferences(context).edit()
      .putBoolean(HEADPHONE_BOOST, enabled).apply()
    updateHeadphoneBoost()
  }

  fun setAudiobookMediaButtonsSeek(context: Context, enabled: Boolean) {
    initialise(context)
    audiobookMediaButtonsSeek = enabled
    preferences(context).edit()
      .putBoolean(AUDIOBOOK_MEDIA_BUTTONS_SEEK, enabled).apply()
  }

  fun updateAudiobookRewind(context: Context, message: JSONObject) {
    initialise(context)
    audiobookRewind = message.optJSONObject("settings") ?: JSONObject()
    preferences(context).edit()
      .putString(AUDIOBOOK_REWIND, audiobookRewind.toString()).apply()
  }

  fun setUiVisible(context: Context, visible: Boolean) {
    initialise(context)
    uiVisible = visible
    if (!visible && !backgroundEnabled) pauseInBackground()
    MediaPlaybackService.syncPlayback()
  }

  private fun pauseInBackground() {
    if (player != null || pendingPlay) pause()
    context?.let { MediaPlayback.clear(it) }
  }

  fun updateEqualiser(context: Context, message: JSONObject) {
    initialise(context)
    val settings = message.optJSONObject("settings") ?: return
    equaliserSettings = parseEqualiser(settings)
    ignoreAudiobookEq = settings.optBoolean("ignoreAudiobooks")
    applyEqualiser(currentTrack())
    preferences(context).edit()
      .putString(EQUALISER, settings.toString()).apply()
  }

  private fun applyEqualiser(track: JSONObject?) {
    val enabled = equaliserSettings.enabled && !(ignoreAudiobookEq && track?.optString("mediaType") == "audiobook")
    val settings = equaliserSettings.copy(enabled = enabled)
    if (settings == appliedEqualiserSettings) return
    appliedEqualiserSettings = settings
    equaliser.setSettings(settings)
  }

  private fun parseEqualiser(settings: JSONObject): WaveEqSettings {
    val bands = settings.optJSONArray("bands") ?: JSONArray()
    val parsed = (0 until bands.length()).mapNotNull { index ->
      val band = bands.optJSONObject(index) ?: return@mapNotNull null
      val kind = when (band.optString("kind")) {
        "lowShelf" -> WaveEqKind.LOW_SHELF
        "highShelf" -> WaveEqKind.HIGH_SHELF
        "lowPass" -> WaveEqKind.LOW_PASS
        "highPass" -> WaveEqKind.HIGH_PASS
        "bandPass" -> WaveEqKind.BAND_PASS
        "notch" -> WaveEqKind.NOTCH
        else -> WaveEqKind.PEAKING
      }
      WaveEqBand(band.optString("id", index.toString()), kind, band.optDouble("freq", 20.0),
        band.optDouble("gain", 0.0), band.optDouble("q", 1.0), band.optBoolean("enabled", true))
    }
    return WaveEqSettings(settings.optBoolean("enabled"), parsed, settings.optBoolean("autoPreamp", true),
      settings.optDouble("preampDb", 0.0), settings.optBoolean("limiter", true))
  }

  fun foregroundReady() {
    if (pendingPlay) context?.let { play(it, pendingSystemPlay) }
  }

  fun foregroundFailed() {
    if (!pendingPlay) return
    pendingPlay = false
    pendingSystemPlay = false
    listener?.invoke(JSONObject().put("type", "error"))
  }

  fun updateSessionQueue(context: Context) {
    initialise(context)
    val order = saved.optJSONObject("playback")?.optJSONArray("order") ?: return
    val source = saved.optJSONArray("tracks") ?: JSONArray()
    val byId = HashMap<String, JSONObject>()
    for (index in 0 until source.length()) {
      source.optJSONObject(index)?.let { byId[it.optString("id")] = it }
    }
    val tracks = (0 until order.length()).map { index ->
      val id = order.optString(index)
      val track = byId[id]
      QueueTrack().apply {
        this.id = id
        title = track?.optString("title")
        artist = track?.optString("artist")
        durationMs = track?.optLong("durationMs") ?: 0
      }
    }
    MediaPlayback.setQueue(context, tracks)
  }

  fun initialise(context: Context) {
    if (changingProfile) return
    val selected = checkNotNull(ProfileStorage.active(context)) { "The active profile is unavailable" }
    if (this.context != null && profile == selected) return
    val changed = this.context != null
    if (this.context != null) {
      changingProfile = true
      try {
        release()
        listener = null
        listenerOwner = null
        saved = JSONObject()
        path = null
        position = 0
        queueChanged = false
        uiVisible = false
        equaliserSettings = WaveEqSettings()
        ignoreAudiobookEq = false
        appliedEqualiserSettings = null
        MediaPlayback.resetForProfile(context)
      } finally {
        changingProfile = false
      }
    }
    this.context = context.applicationContext
    profile = selected
    profileSwitching = false
    val preferences = preferences(context)
    backgroundEnabled = preferences.getBoolean(BACKGROUND, true)
    stopOnClose = preferences.getBoolean(STOP_ON_CLOSE, false)
    headphoneBoostEnabled = preferences.getBoolean(HEADPHONE_BOOST, true)
    audiobookMediaButtonsSeek = preferences.getBoolean(AUDIOBOOK_MEDIA_BUTTONS_SEEK, true)
    audiobookRewind = try {
      JSONObject(preferences.getString(AUDIOBOOK_REWIND, null) ?: "{}")
    } catch (_: Exception) {
      JSONObject()
    }
    val encoded = preferences.getString(STATE, null)
    saved = try {
      if (encoded == null) JSONObject() else JSONObject(encoded)
    } catch (_: Exception) {
      JSONObject()
    }
    position = preferences.getLong(POSITION, saved.optLong("positionMs", 0)).coerceAtLeast(0)
    val equaliserJson = preferences.getString(EQUALISER, null)
    if (equaliserJson != null) {
      try {
        val settings = JSONObject(equaliserJson)
        equaliserSettings = parseEqualiser(settings)
        ignoreAudiobookEq = settings.optBoolean("ignoreAudiobooks")
      } catch (error: Exception) {
        Log.w("Wave", "the equaliser settings could not be restored", error)
      }
    }
    applyEqualiser(currentTrack())
    if (changed) WaveWidgets.refresh(context)
  }

  private fun preferences(context: Context) = context.getSharedPreferences(
    ProfileStorage.preferences(PREFERENCES, checkNotNull(profile)), Context.MODE_PRIVATE
  )

  fun listen(context: Context, owner: Any, callback: (JSONObject) -> Unit) {
    initialise(context)
    listenerOwner = owner
    listener = callback
    MediaPlaybackService.syncPlayback()
  }

  fun unlisten(owner: Any) {
    if (listenerOwner === owner) {
      listenerOwner = null
      listener = null
      MediaPlaybackService.syncPlayback()
    }
  }

  fun snapshot(context: Context, includePlayback: Boolean = true): JSONObject {
    initialise(context)
    val track = currentTrack()
    val playback = player
    val currentPosition = editedPosition()
    val duration = timeline?.durationMs ?: playback?.duration?.takeIf { it > 0 }
      ?: track?.optLong("durationMs", 0) ?: 0
    val state = JSONObject()
      .put("available", track != null)
      .put("live", playback?.currentMediaItem != null)
      .put("currentId", track?.optString("id") ?: JSONObject.NULL)
      .put("cursor", saved.optJSONObject("playback")?.optInt("cursor", 0) ?: 0)
      .put("path", path ?: track?.optString("path") ?: JSONObject.NULL)
      .put("positionMs", currentPosition)
      .put("durationMs", duration)
      .put("playing", playback?.playWhenReady == true &&
        playback.playbackState != Player.STATE_ENDED && playback.playerError == null &&
        playback.playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE)
    if (includePlayback) {
      state.put("playback", saved.optJSONObject("playback") ?: JSONObject())
    }
    return state
      .put("eqActive", playback?.currentMediaItem != null && equaliser.active && equaliser.enabled)
      .put("eqPreampDb", equaliser.preampDb)
  }

  fun updateQueue(context: Context, message: JSONObject) {
    initialise(context)
    val playback = player
    val oldTimeline = if (playback?.currentMediaItem != null) timeline else try {
      trackTimeline(currentTrack())
    } catch (_: IllegalArgumentException) {
      null
    }
    val oldSourcePosition = if (playback?.currentMediaItem != null) {
      oldTimeline?.sourcePosition(playback.currentMediaItemIndex, playback.currentPosition) ?: playback.currentPosition
    } else if (oldTimeline != null) {
      val (index, offset) = oldTimeline.locate(position)
      oldTimeline.sourcePosition(index, offset)
    } else position
    val tracks = message.optJSONArray("tracks") ?: JSONArray()
    val playbackState = message.optJSONObject("playback") ?: JSONObject()
    saved.put("tracks", tracks)
    saved.put("playback", playbackState)
    currentTrack()?.let { saved.put("currentId", it.optString("id")) }
    val updatedTrack = currentTrack()
    applyEqualiser(updatedTrack)
    val nextTimeline = try {
      if (updatedTrack == null && playback?.currentMediaItem != null) timeline else trackTimeline(updatedTrack)
    } catch (error: IllegalArgumentException) {
      failInvalidCuts(error)
      return
    }
    if (oldTimeline?.segments != nextTimeline?.segments) {
      position = nextTimeline?.editedFromSource(oldSourcePosition) ?: oldSourcePosition
      if (playback?.currentMediaItem != null && path != null) {
        val resume = playback.playWhenReady || pendingPlay
        load(context, path!!, position, resume)
      }
    }
    updateSessionQueue(context)
    persist()
    if (path != null) {
      publish()
      if (pendingPlay) play(context, pendingSystemPlay)
    }
  }

  fun load(
    context: Context,
    filePath: String,
    startMs: Long,
    autoplay: Boolean,
    metadata: JSONObject? = null,
    overlapFadeOutMs: Long? = null,
    fadeCurve: String = "smoothstep",
  ) {
    initialise(context)
    finishTransition()
    val startPlaying = autoplay && (backgroundEnabled || uiVisible)
    val outgoing = if (startPlaying && overlapFadeOutMs != null && overlapFadeOutMs > 0) {
      player?.takeIf { it.playWhenReady && it.currentMediaItem != null && it.playerError == null }
    } else null
    pendingPlay = startPlaying
    pendingSystemPlay = false
    val content = filePath.startsWith("content://")
    val file = File(filePath)
    val uri = if (content) Uri.parse(filePath) else Uri.fromFile(file)
    if (!available(context, filePath)) {
      pendingPlay = false
      player?.stop()
      player?.clearMediaItems()
      listener?.invoke(JSONObject().put("type", "error"))
      publish()
      return
    }
    path = if (content) filePath else file.absolutePath
    position = startMs.coerceAtLeast(0)
    val track = trackForPath(path!!)
    track?.let {
      saved.put("currentId", it.optString("id"))
      val playbackState = saved.optJSONObject("playback")
      val cursor = metadata?.optInt("queueCursor", -1) ?: -1
      if (cursor >= 0 && playbackState?.optJSONArray("order")?.optString(cursor) == it.optString("id")) {
        playbackState.put("cursor", cursor)
      }
      for (field in listOf("audioCuts", "sourceDurationMs", "durationMs", "audioCutError", "mediaType")) {
        if (metadata?.has(field) == true) it.put(field, metadata.opt(field))
      }
    }
    val nextTimeline = try {
      if (metadata?.has("audioCutError") == true && !metadata.isNull("audioCutError")) {
        throw IllegalArgumentException("The cut record is unavailable")
      }
      trackTimeline(track ?: metadata)
    } catch (error: IllegalArgumentException) {
      failInvalidCuts(error)
      return
    }
    val activeOutgoing = outgoing.takeIf { nextTimeline == null }
    if (activeOutgoing != null) {
      equaliser = WaveEqAudioProcessor()
      headphoneBoost = WaveEqAudioProcessor()
      appliedEqualiserSettings = null
      headphoneBoostActive = false
    }
    applyEqualiser(if (metadata?.has("mediaType") == true && !metadata.isNull("mediaType")) metadata else track)
    timeline = nextTimeline
    val playback = if (activeOutgoing == null) {
      ensurePlayer()
    } else {
      newPlayer(manageAudioFocus = false).also {
        transitionOutgoing = activeOutgoing
        player = it
        it.volume = 0f
      }
    }
    loading = true
    if (nextTimeline == null) {
      playback.setMediaItem(MediaItem.fromUri(uri), position)
    } else {
      val (index, offset) = nextTimeline.locate(position)
      playback.setMediaItems(audioMediaItems(uri, nextTimeline), index, offset)
    }
    playback.playWhenReady = false
    playback.prepare()
    loading = false
    publish()
    persist()
    if (startPlaying) play(context)
    if (activeOutgoing != null) {
      startTransitionFade(activeOutgoing, overlapFadeOutMs ?: 0, fadeCurve)
    }
  }

  fun play(context: Context, system: Boolean = false) {
    initialise(context)
    if (!backgroundEnabled && !uiVisible) return
    if (currentTrack() == null) return
    if (!MediaPlaybackService.isForeground()) {
      pendingPlay = true
      pendingSystemPlay = system
      publish()
      if (!MediaPlayback.startService(context)) foregroundFailed()
      return
    }
    pendingPlay = true
    if (system) setVolume(currentTrack()?.optDouble("gain", 1.0) ?: 1.0)
    val playback = player
    if (playback?.currentMediaItem == null) {
      val track = currentTrack() ?: return
      volume = track.optDouble("gain", 1.0).toFloat().coerceIn(0f, 1f)
      load(context, track.optString("path"), position, true)
      return
    }
    if (playback.playbackState == Player.STATE_ENDED) seek(0)
    if (playback.playbackState == Player.STATE_IDLE) playback.prepare()
    playback.play()
    pendingPlay = false
    pendingSystemPlay = false
    publish()
  }

  fun pause(rewind: Boolean = true) {
    finishTransition()
    val wasPlaying = pendingPlay || player?.let {
      it.playWhenReady && it.playbackState != Player.STATE_ENDED
    } == true
    val track = currentTrack()
    val target = audiobookRewindPosition(
      rewind && wasPlaying, track?.optString("mediaType"), audiobookRewind.optBoolean("enabled"),
      audiobookRewind.optInt("seconds", 30), editedPosition()
    )
    pendingPlay = false
    pendingSystemPlay = false
    player?.pause()
    if (target != null) seek(target) else publish()
  }

  fun seek(value: Long) {
    finishTransition()
    position = value.coerceAtLeast(0)
    val current = player
    val cutTimeline = timeline
    if (current != null && cutTimeline != null) {
      val (index, offset) = cutTimeline.locate(position)
      current.seekTo(index, offset)
    } else {
      current?.seekTo(position)
    }
    publish()
  }

  fun setVolume(value: Double) {
    volume = value.toFloat().coerceIn(0f, 1f)
    player?.volume = volume
  }

  fun clear() {
    finishTransition()
    handler.removeCallbacks(checkpoint)
    pendingPlay = false
    pendingSystemPlay = false
    saved = JSONObject()
    path = null
    timeline = null
    position = 0
    player?.stop()
    player?.clearMediaItems()
    persist()
    context?.let { MediaPlayback.clear(it) }
  }

  fun handleControl(context: Context, action: String, value: Double?): Boolean {
    initialise(context)
    if (profileSwitching) return true
    if (!backgroundEnabled && !uiVisible) return false
    if (currentTrack() == null) return false
    when (action) {
      "play" -> play(context, true)
      "pause" -> pause()
      "toggle" -> if (player?.playWhenReady == true) pause() else play(context, true)
      "stop" -> { pause(false); seek(0) }
      "next" -> mediaStep(1)
      "previous" -> mediaStep(-1)
      "seekTo" -> seek((value ?: 0.0).toLong())
      "seekBy" -> seek(editedPosition() + (value ?: 0.0).toLong())
      "skipToQueueItem" -> jump((value ?: -1.0).toInt())
      else -> return false
    }
    return true
  }

  private fun mediaStep(direction: Int) {
    val track = currentTrack()
    if (audiobookMediaButtonsSeek && track?.optString("mediaType") == "audiobook") {
      val duration = timeline?.durationMs ?: player?.duration?.takeIf { it > 0 }
        ?: track.optLong("durationMs", 0)
      val target = (editedPosition() + direction * MediaSeek.STEP_MS.toLong()).coerceAtLeast(0)
      seek(if (duration > 0) target.coerceAtMost(duration) else target)
    } else {
      step(direction)
    }
  }

  fun recentTrack(context: Context): JSONObject? {
    initialise(context)
    return currentTrack()?.takeIf { available(context, it.optString("path")) }
  }

  private fun available(context: Context, path: String): Boolean =
    if (path.startsWith("content://")) {
      runCatching { context.contentResolver.openFileDescriptor(Uri.parse(path), "r")?.use { true } ?: false }.getOrDefault(false)
    } else File(path).isFile

  fun release() {
    finishTransition()
    handler.removeCallbacks(checkpoint)
    pendingPlay = false
    pendingSystemPlay = false
    audioTrackGeneration++
    clearAudioTrack()
    player?.let {
      position = editedPosition()
      saved.put("positionMs", position)
      persist()
      it.release()
    }
    player = null
    path = null
    timeline = null
  }

  fun prepareProfileSwitch(context: Context, expected: String): JSONObject {
    check(ProfileStorage.active(context) == expected) { "The selected profile has changed" }
    initialise(context)
    check(profile == expected) { "The selected profile has changed" }
    profileSwitching = true
    try {
      pause(false)
      val snapshot = snapshot(context)
      check(profile == expected && ProfileStorage.active(context) == expected) {
        "The selected profile has changed"
      }
      release()
      if (!preferences(context).edit().putString(STATE, saved.toString()).putLong(POSITION, position).commit()) {
        throw IllegalStateException("The playback checkpoint could not be saved")
      }
      MediaPlayback.resetForProfile(context)
      return snapshot
    } catch (error: Exception) {
      profileSwitching = false
      throw error
    }
  }

  fun cancelProfileSwitch() {
    profileSwitching = false
  }

  private fun clearAudioTrack() {
    routeListener?.let { listener -> audioTrack?.removeOnRoutingChangedListener(listener) }
    routeListener = null
    audioTrack = null
    updateHeadphoneBoost()
  }

  private fun followAudioTrack(track: AudioTrack) {
    clearAudioTrack()
    audioTrack = track
    val listener = AudioRouting.OnRoutingChangedListener {
      if (audioTrack === track) updateHeadphoneBoost()
    }
    routeListener = listener
    track.addOnRoutingChangedListener(listener, handler)
    updateHeadphoneBoost()
  }

  private fun updateHeadphoneBoost() {
    val routes = try {
      val track = audioTrack
      if (track == null) emptyList()
      else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) track.routedDevices.map { it.type }
      else listOfNotNull(track.routedDevice?.type)
    } catch (_: IllegalStateException) {
      emptyList()
    }
    val active = headphoneBoostActive(headphoneBoostEnabled, routes)
    if (active == headphoneBoostActive) return
    headphoneBoostActive = active
    headphoneBoost.setSettings(headphoneBoostSettings(active))
  }

  private fun startTransitionFade(outgoing: ExoPlayer, durationMs: Long, curve: String) {
    if (player?.isPlaying != true) {
      transitionFadeRequest = TransitionFadeRequest(outgoing, durationMs, curve)
      return
    }
    runTransitionFade(outgoing, durationMs, curve)
  }

  private fun startPendingTransitionFade() {
    val request = transitionFadeRequest ?: return
    if (player?.isPlaying != true) return
    transitionFadeRequest = null
    runTransitionFade(request.outgoing, request.durationMs, request.curve)
  }

  private fun runTransitionFade(outgoing: ExoPlayer, durationMs: Long, curve: String) {
    val startVolume = outgoing.volume
    val startedAt = android.os.SystemClock.elapsedRealtime()
    val duration = durationMs.coerceIn(1, 12_000)
    val fade = object : Runnable {
      override fun run() {
        if (transitionOutgoing !== outgoing) return
        val progress = (android.os.SystemClock.elapsedRealtime() - startedAt).toDouble() / duration
        outgoing.volume = startVolume * transitionFadeOutGain(progress, curve)
        if (progress >= 1.0) {
          finishTransition()
        } else {
          handler.postDelayed(this, 16)
        }
      }
    }
    transitionFade = fade
    handler.post(fade)
  }

  fun finishTransition() {
    val outgoing = transitionOutgoing ?: return
    transitionFade?.let(handler::removeCallbacks)
    transitionFade = null
    transitionFadeRequest = null
    transitionOutgoing = null
    outgoing.volume = 0f
    outgoing.stop()
    outgoing.clearMediaItems()
    outgoing.release()
    player?.setAudioAttributes(mediaAudioAttributes(), true)
  }

  private fun ensurePlayer(): ExoPlayer {
    player?.let { return it }
    return newPlayer().also { player = it }
  }

  private fun newPlayer(manageAudioFocus: Boolean = true): ExoPlayer {
    val app = context!!
    val generation = ++audioTrackGeneration
    val renderers = object : DefaultRenderersFactory(app) {
      override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioTrackPlaybackParams: Boolean): AudioSink =
        DefaultAudioSink.Builder(context)
          .setAudioCapabilities(AudioCapabilities.DEFAULT_AUDIO_CAPABILITIES)
          .setAudioProcessors(arrayOf(equaliser, headphoneBoost))
          .setAudioTrackProvider { config, attributes, sessionId ->
            val track = DefaultAudioSink.AudioTrackProvider.DEFAULT.getAudioTrack(config, attributes, sessionId)
            handler.post {
              if (audioTrackGeneration == generation) followAudioTrack(track)
            }
            track
          }
          .setEnableFloatOutput(false)
          .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
          .build()
    }
    val playback = ExoPlayer.Builder(app, renderers).build()
    playback.setAudioAttributes(mediaAudioAttributes(), manageAudioFocus)
    playback.setHandleAudioBecomingNoisy(true)
    playback.volume = volume
    playback.addAnalyticsListener(object : AnalyticsListener {
      override fun onAudioPositionAdvancing(eventTime: AnalyticsListener.EventTime, playoutStartSystemTimeMs: Long) {
        updateHeadphoneBoost()
      }
    })
    playback.addListener(object : Player.Listener {
      override fun onPlayerError(error: PlaybackException) {
        if (this@NativePlayback.player !== playback) return
        finishTransition()
        Log.w("Wave", "native playback failed", error)
        listener?.invoke(JSONObject().put("type", "error"))
      }

      override fun onEvents(eventPlayer: Player, events: Player.Events) {
        if (loading) return
        if (this@NativePlayback.player !== playback) {
          if (this@NativePlayback.transitionOutgoing === playback) {
            val incoming = this@NativePlayback.player ?: return
            val interrupted = playback.playbackSuppressionReason != Player.PLAYBACK_SUPPRESSION_REASON_NONE ||
              !playback.playWhenReady
            if (interrupted && incoming.playWhenReady) {
              incoming.pause()
              publish()
            } else if (playback.isPlaying && !incoming.playWhenReady) {
              incoming.play()
              publish()
            }
          }
          return
        }
        startPendingTransitionFade()
        if (events.contains(Player.EVENT_PLAYBACK_STATE_CHANGED) &&
          eventPlayer.playbackState == Player.STATE_ENDED && eventPlayer.playWhenReady) {
          listener?.invoke(JSONObject().put("type", "ended"))
          step(1, finished = true)
        } else {
          publish()
        }
      }
    })
    return playback
  }

  private fun mediaAudioAttributes(): AudioAttributes =
    AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build()

  private fun step(direction: Int, finished: Boolean = false) {
    val playback = saved.optJSONObject("playback") ?: return
    val order = playback.optJSONArray("order") ?: return
    if (order.length() == 0) return
    val track = currentTrack()
    val chapters = track?.optJSONArray("chapterStartsMs")
    if (!finished && chapters != null && chapters.length() > 0) {
      val current = editedPosition()
      var index = chapters.length() - 1
      while (index > 0 && current < chapters.optLong(index)) index--
      val target = index + direction
      if (target in 0 until chapters.length()) {
        seek(chapters.optLong(target))
        return
      }
    }
    var cursor = playback.optInt("cursor", 0) + direction
    if (cursor !in 0 until order.length()) {
      if (playback.optString("repeat") != "all" || !modesAllowed(track)) {
        if (finished) pause(false)
        return
      }
      cursor = if (direction > 0) 0 else order.length() - 1
    }
    jump(cursor)
  }

  private fun jump(cursor: Int) {
    val playback = saved.optJSONObject("playback") ?: return
    val order = playback.optJSONArray("order") ?: return
    if (cursor !in 0 until order.length()) return
    val track = trackForId(order.optString(cursor)) ?: return
    val app = context ?: return
    if (!available(app, track.optString("path"))) {
      pause(false)
      listener?.invoke(JSONObject().put("type", "error"))
      return
    }
    var nextCursor = cursor
    if (playback.optBoolean("shuffle") && modesAllowed(currentTrack()) != modesAllowed(track)) {
      val source = playback.optJSONArray("sourceOrder") ?: order
      val ids = (0 until source.length()).map { source.optString(it) }
      val target = track.optString("id")
      val nextOrder = if (modesAllowed(track)) shuffledOrder(ids, target, playback.optString("shuffleMode", "no-repeats")) else ids
      nextCursor = nextOrder.indexOf(target).coerceAtLeast(0)
      playback.put("order", JSONArray(nextOrder))
      queueChanged = true
      updateSessionQueue(app)
    }
    playback.put("cursor", nextCursor)
    saved.put("currentId", track.optString("id"))
    volume = track.optDouble("gain", 1.0).toFloat().coerceIn(0f, 1f)
    player?.volume = volume
    load(app, track.optString("path"), 0, true)
  }

  private fun modesAllowed(track: JSONObject?): Boolean =
    track?.optString("mediaType") != "audiobook" || track?.optBoolean("playbackModesAllowed", false) == true

  private fun shuffledOrder(ids: List<String>, current: String, mode: String): List<String> {
    if (ids.isEmpty()) return emptyList()
    if (mode == "true-random-all") return randomOrderUntilCovered(ids, current)
    if (mode == "true-random") return listOf(current) + List(ids.size - 1) { ids.random() }
    if (mode !in listOf("artist-mix", "album-order", "genre-order", "artist-order")) {
      return listOf(current) + ids.filter { it != current }.shuffled()
    }
    val tracks = saved.optJSONArray("tracks") ?: JSONArray()
    val byId = HashMap<String, JSONObject>()
    for (index in 0 until tracks.length()) {
      tracks.optJSONObject(index)?.let { byId[it.optString("id")] = it }
    }
    fun key(id: String): String {
      val track = byId[id]
      fun field(name: String) = track?.optString(name, "")?.trim()?.lowercase() ?: ""
      return when (mode) {
        "genre-order" -> field("genre")
        "album-order" -> field("album") + "\u0000" + field("albumArtist").ifEmpty { field("artist") }
        else -> field("artist")
      }
    }
    val groups = ids.groupBy(::key).mapValues { it.value.toMutableList() }.toMutableMap()
    val currentKey = key(current)
    if (mode == "artist-mix") {
      groups[currentKey]?.remove(current)
      val ranks = groups.keys.associateWith { Math.random() }
      val heap = java.util.PriorityQueue<String>(compareByDescending<String> { groups[it]?.size ?: 0 }
        .thenByDescending { ranks[it] ?: 0.0 })
      groups.forEach { (key, tracks) -> tracks.shuffle(); if (tracks.isNotEmpty()) heap.add(key) }
      val result = mutableListOf(current)
      var previous = currentKey
      while (heap.isNotEmpty()) {
        var next = heap.remove()
        if (next == previous && heap.isNotEmpty()) {
          val other = heap.remove()
          heap.add(next)
          next = other
        }
        val group = groups.getValue(next)
        result.add(group.removeAt(group.lastIndex))
        previous = next
        if (group.isNotEmpty()) heap.add(next)
      }
      return result
    }
    val keys = groups.keys.shuffled().toMutableList()
    keys.remove(currentKey)
    keys.add(0, currentKey)
    return keys.flatMap { key ->
      val group = groups[key] ?: emptyList()
      if (mode == "album-order") group.sortedWith(compareBy<String> { byId[it]?.optInt("discNo", 0) ?: 0 }
        .thenBy { byId[it]?.optInt("trackNo", 0) ?: 0 }
        .thenBy { byId[it]?.optString("title", "") ?: "" }) else group
    }
  }

  private fun currentTrack(): JSONObject? {
    val activePath = path
    if (activePath != null) return trackForPath(activePath)
    val id = saved.optString("currentId")
    if (id.isNotEmpty()) trackForId(id)?.let { return it }
    val playback = saved.optJSONObject("playback") ?: return null
    val order = playback.optJSONArray("order") ?: return null
    return trackForId(order.optString(playback.optInt("cursor", 0)))
  }

  private fun trackForPath(path: String): JSONObject? = findTrack { it.optString("path") == path }

  private fun trackForId(id: String): JSONObject? = findTrack { it.optString("id") == id }

  private fun findTrack(match: (JSONObject) -> Boolean): JSONObject? {
    val tracks = saved.optJSONArray("tracks") ?: return null
    for (index in 0 until tracks.length()) {
      val track = tracks.optJSONObject(index) ?: continue
      if (match(track)) return track
    }
    return null
  }

  private fun publish() {
    val app = context ?: return
    currentTrack()?.let { track ->
      saved.put("currentId", track.optString("id"))
      val playback = saved.optJSONObject("playback")
      val order = playback?.optJSONArray("order")
      if (playback != null && order != null && order.optString(playback.optInt("cursor", 0)) != track.optString("id")) {
        for (index in 0 until order.length()) {
          if (order.optString(index) == track.optString("id")) {
            playback.put("cursor", index)
            break
          }
        }
      }
    }
    val state = snapshot(app, includePlayback = false)
    position = state.optLong("positionMs", 0)
    saved.put("positionMs", position)
    currentTrack()?.let { track ->
      if (backgroundEnabled || uiVisible) {
        MediaPlayback.show(app, Song().apply {
          title = track.optString("title")
          artist = track.optString("artist")
          album = track.optString("album")
          artworkPath = track.optString("artwork")
          colour = track.optString("colour")
          durationMs = state.optLong("durationMs", 0)
          positionMs = position
          playing = state.optBoolean("playing")
        })
      }
    }
    preferences(app).edit().putLong(POSITION, position).apply()
    if (queueChanged) state.put("playback", saved.optJSONObject("playback"))
    listener?.invoke(state.put("type", "state"))
    queueChanged = false
    handler.removeCallbacks(checkpoint)
    if (player?.isPlaying == true) handler.postDelayed(checkpoint, CHECKPOINT_MS)
  }

  private fun persist() {
    val app = context ?: return
    try {
      preferences(app).edit()
        .putString(STATE, saved.toString()).putLong(POSITION, position).apply()
    } catch (error: Exception) {
      Log.w("Wave", "the native playback state could not be saved", error)
    }
  }
}
