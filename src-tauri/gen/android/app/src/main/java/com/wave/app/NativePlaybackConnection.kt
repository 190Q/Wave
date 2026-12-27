package com.wave.app

import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.RemoteException
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.util.UUID
import org.json.JSONObject

internal class NativePlaybackClient(private val context: Context) {
  private var service: Messenger? = null
  private var bound = false
  private val pending = ArrayList<JSONObject>()
  private var receive: ((String) -> Unit)? = null
  private var visible = false
  private var switchId: String? = null
  private var switchRequestId: String? = null
  private var switchReply: ((JSONObject?) -> Unit)? = null
  private var cancelReply: ((Boolean) -> Unit)? = null
  var connected = false
    private set

  private val replies = Messenger(Handler(Looper.getMainLooper()) { message ->
    val fileName = message.data.getString("file")
    val payload = if (fileName != null && fileName.startsWith("playback-") && !fileName.contains('/')) {
      try {
        val file = File(context.cacheDir, fileName)
        file.readText().also { file.delete() }
      } catch (error: Exception) {
        Log.w("Wave", "native playback state could not be read", error)
        null
      }
    } else message.data.getString("payload")
    payload?.let {
      try {
        val data = JSONObject(it)
        if (data.optString("type") == "profileSwitchReady" && data.optString("requestId") == switchId) {
          val callback = switchReply
          switchId = null
          switchReply = null
          callback?.invoke(if (data.optBoolean("ok")) data.optJSONObject("snapshot") else null)
        } else if (data.optString("type") == "profileSwitchCancelled" && data.optString("requestId") == switchRequestId) {
          val callback = cancelReply
          cancelReply = null
          switchRequestId = null
          callback?.invoke(data.optBoolean("ok"))
        } else {
          receive?.invoke(it)
        }
      } catch (error: Exception) {
        Log.w("Wave", "native playback state could not be delivered", error)
      }
    }
    true
  })

  private val connection = object : ServiceConnection {
    override fun onServiceConnected(name: ComponentName, binder: IBinder) {
      service = Messenger(binder)
      val waiting = pending.toList()
      pending.clear()
      waiting.forEach(::send)
    }

    override fun onServiceDisconnected(name: ComponentName) {
      service = null
      if (connected) pending.add(0, connectMessage())
    }
  }

  private fun connectMessage(): JSONObject =
    JSONObject().put("type", "connect").put("visible", visible)

  fun connect(callback: (String) -> Unit) {
    connected = true
    receive = callback
    send(connectMessage())
  }

  fun setVisible(visible: Boolean) {
    this.visible = visible
    send(JSONObject().put("type", "visibility").put("visible", visible))
  }

  fun send(payload: JSONObject) {
    val target = service
    if (target == null) {
      pending.add(payload)
      if (!bound) {
        bound = context.bindService(
          Intent(context, NativePlaybackConnectionService::class.java),
          connection, Context.BIND_AUTO_CREATE
        )
      }
      return
    }
    try {
      val text = payload.toString()
      val data = Bundle()
      if (text.length > 100_000) {
        val file = File(context.cacheDir, "playback-${UUID.randomUUID()}.json")
        file.writeText(text)
        data.putString("file", file.name)
      } else {
        data.putString("payload", text)
      }
      target.send(Message.obtain().apply {
        this.data = data
        replyTo = replies
      })
    } catch (error: Exception) {
      Log.w("Wave", "native playback command could not be delivered", error)
    }
  }

  fun prepareProfileSwitch(profile: String, callback: (JSONObject?) -> Unit) {
    val id = UUID.randomUUID().toString()
    switchId = id
    switchRequestId = id
    switchReply = callback
    send(JSONObject().put("type", "prepareProfileSwitch").put("requestId", id)
      .put("deadline", SystemClock.elapsedRealtime() + 10_000).put("profileId", profile))
    Handler(Looper.getMainLooper()).postDelayed({
      if (switchId == id) {
        switchId = null
        switchReply = null
        callback(null)
      }
    }, 10_000)
  }

  fun cancelProfileSwitch(callback: (Boolean) -> Unit) {
    val id = switchRequestId
    if (id == null) {
      callback(true)
      return
    }
    cancelReply = callback
    send(JSONObject().put("type", "cancelProfileSwitch").put("requestId", id))
    Handler(Looper.getMainLooper()).postDelayed({
      if (switchRequestId == id && cancelReply != null) {
        cancelReply = null
        callback(false)
      }
    }, 10_000)
  }

  fun close() {
    connected = false
    receive = null
    switchRequestId = null
    switchId = null
    switchReply = null
    cancelReply = null
    pending.clear()
    if (bound) context.unbindService(connection)
    bound = false
    service = null
  }
}

class NativePlaybackConnectionService : Service() {
  private var owner: IBinder? = null
  private var ownerProfile: String? = null
  private var blockedOwner: IBinder? = null
  private var blockedProfile: String? = null
  private var switchRequestId: String? = null
  private var ownerDeath: IBinder.DeathRecipient? = null
  private val handler = Handler(Looper.getMainLooper())
  private val messenger = Messenger(Handler(Looper.getMainLooper()) { message ->
    try {
      val fileName = message.data.getString("file")
      val text = if (fileName != null && fileName.startsWith("playback-") && !fileName.contains('/')) {
        val file = File(cacheDir, fileName)
        file.readText().also { file.delete() }
      } else {
        message.data.getString("payload") ?: return@Handler true
      }
      val json = JSONObject(text)
      val type = json.optString("type")
      if (type != "cancelProfileSwitch") {
        if (blockedOwner != null && message.replyTo?.binder === blockedOwner) return@Handler true
        val blocked = blockedProfile
        if (blocked != null) {
          val selected = ProfileStorage.active(this)
          if (selected == null || selected == blocked) return@Handler true
          blockedProfile = null
          switchRequestId = null
        }
      }
      when (type) {
        "prepareProfileSwitch" -> {
          val reply = message.replyTo ?: return@Handler true
          val requestId = json.optString("requestId")
          val snapshot = try {
            if (SystemClock.elapsedRealtime() > json.optLong("deadline", 0)) null
            else NativePlayback.prepareProfileSwitch(this, json.getString("profileId"))
          } catch (error: Exception) {
            Log.w("Wave", "native playback could not be stopped for the profile switch", error)
            null
          }
          if (snapshot != null) {
            blockedOwner = owner
            blockedProfile = json.getString("profileId")
            switchRequestId = requestId
          }
          reply.sendState(JSONObject().put("type", "profileSwitchReady")
            .put("requestId", requestId).put("ok", snapshot != null).put("snapshot", snapshot))
        }
        "cancelProfileSwitch" -> {
          val requestId = json.optString("requestId")
          val cancelled = switchRequestId == null || requestId == switchRequestId
          if (cancelled && switchRequestId != null) {
            blockedOwner = null
            blockedProfile = null
            switchRequestId = null
            NativePlayback.cancelProfileSwitch()
          }
          message.replyTo?.sendState(JSONObject().put("type", "profileSwitchCancelled")
            .put("requestId", requestId).put("ok", cancelled))
        }
        "connect" -> {
          val reply = message.replyTo ?: return@Handler true
          if (!watchOwner(reply.binder)) return@Handler true
          NativePlayback.setUiVisible(this, json.optBoolean("visible"))
          NativePlayback.listen(this, reply.binder) { state -> reply.sendState(state) }
          reply.sendState(NativePlayback.snapshot(this).put("type", "snapshot"))
        }
        "visibility" -> {
          val visible = json.optBoolean("visible")
          NativePlayback.setUiVisible(this, visible)
          if (visible) {
            message.replyTo?.sendState(NativePlayback.snapshot(this).put("type", "state"))
          }
        }
        "background" -> NativePlayback.setBackgroundEnabled(this, json.optBoolean("enabled", true))
        "stopOnClose" -> NativePlayback.setStopOnClose(this, json.optBoolean("enabled", false))
        "appClosed" -> NativePlayback.onAppClosed(this)
        "headphoneBoost" -> NativePlayback.setHeadphoneBoostEnabled(this, json.optBoolean("enabled", true))
        "audiobookMediaButtonsSeek" -> NativePlayback.setAudiobookMediaButtonsSeek(this, json.optBoolean("enabled", true))
        "audiobookRewind" -> NativePlayback.updateAudiobookRewind(this, json)
        "controls" -> MediaPlayback.setControls(this, json.optBoolean("enabled", true))
        "queue" -> NativePlayback.updateQueue(this, json)
        "equaliser" -> NativePlayback.updateEqualiser(this, json)
        "load" -> {
          NativePlayback.load(this, json.getString("path"), json.optLong("positionMs"), json.optBoolean("autoplay"), json)
          acknowledge(message, json)
        }
        "transition" -> {
          NativePlayback.load(
            this,
            json.getString("path"),
            json.optLong("positionMs"),
            json.optBoolean("autoplay"),
            json,
            json.optLong("fadeOutMs").coerceIn(0, 12_000),
            json.optString("fadeCurve", "smoothstep"),
          )
          acknowledge(message, json)
        }
        "finishTransition" -> NativePlayback.finishTransition()
        "play" -> NativePlayback.play(this)
        "pause" -> NativePlayback.pause(json.optBoolean("rewind", true))
        "seek" -> {
          NativePlayback.seek(json.optLong("positionMs"))
          acknowledge(message, json)
        }
        "volume" -> NativePlayback.setVolume(json.optDouble("volume", 1.0))
        "clear" -> {
          NativePlayback.clear()
          acknowledge(message, json)
        }
      }
    } catch (error: Exception) {
      Log.w("Wave", "invalid native playback command", error)
    }
    true
  })

  private fun acknowledge(message: Message, command: JSONObject) {
    if (!command.has("commandId")) return
    message.replyTo?.sendState(NativePlayback.snapshot(this, includePlayback = false)
      .put("type", "state").put("commandId", command.optLong("commandId")))
  }

  private fun Messenger.sendState(state: JSONObject) {
    try {
      val text = state.toString()
      val bundle = Bundle()
      if (text.length > 100_000) {
        val file = File(cacheDir, "playback-${UUID.randomUUID()}.json")
        file.writeText(text)
        bundle.putString("file", file.name)
      } else {
        bundle.putString("payload", text)
      }
      send(Message.obtain().apply {
        data = bundle
      })
    } catch (error: Exception) {
      Log.w("Wave", "native playback state could not be delivered", error)
    }
  }

  private fun watchOwner(binder: IBinder): Boolean {
    if (owner === binder) return true
    forgetOwner()
    owner = binder
    ownerProfile = ProfileStorage.active(this)
    val death = IBinder.DeathRecipient {
      handler.post {
        if (owner === binder) {
          val currentOwner = ownerProfile != null && ownerProfile == ProfileStorage.active(this)
          if (currentOwner) NativePlayback.setUiVisible(this, false)
          forgetOwner()
          if (currentOwner) NativePlayback.onAppClosed(this)
        }
      }
    }
    ownerDeath = death
    return try {
      binder.linkToDeath(death, 0)
      true
    } catch (_: RemoteException) {
      ownerDeath = null
      val currentOwner = ownerProfile != null && ownerProfile == ProfileStorage.active(this)
      forgetOwner()
      if (currentOwner) {
        NativePlayback.setUiVisible(this, false)
        NativePlayback.onAppClosed(this)
      }
      false
    }
  }

  private fun forgetOwner() {
    owner?.let { binder ->
      if (binder.isBinderAlive) ownerDeath?.let { binder.unlinkToDeath(it, 0) }
      NativePlayback.unlisten(binder)
    }
    owner = null
    ownerProfile = null
    ownerDeath = null
  }

  override fun onBind(intent: Intent): IBinder = messenger.binder

  override fun onDestroy() {
    val ownerDied = owner?.isBinderAlive == false
    val currentOwner = ownerProfile != null && ownerProfile == ProfileStorage.active(this)
    if (currentOwner) NativePlayback.setUiVisible(this, false)
    forgetOwner()
    if (ownerDied && currentOwner) NativePlayback.onAppClosed(this)
    super.onDestroy()
  }
}
