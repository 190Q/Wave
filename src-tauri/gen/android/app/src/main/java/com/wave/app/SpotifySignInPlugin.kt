package com.wave.app

import android.app.Activity
import android.content.Intent
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.util.IdentityHashMap
import java.util.UUID

@InvokeArg
class SpotifySignInArgs {
  var revision: Long = 0
}

@TauriPlugin
class SpotifySignInPlugin(private val activity: Activity) : Plugin(activity) {
  private val pending = IdentityHashMap<Invoke, File>()
  private var active: File? = null
  private var activeRevision = -1L
  private var cancelledRevision = -1L

  @Command
  fun start(invoke: Invoke) {
    val revision = invoke.parseArgs(SpotifySignInArgs::class.java).revision
    activity.runOnUiThread { startSignIn(invoke, revision) }
  }

  private fun startSignIn(invoke: Invoke, revision: Long) {
    synchronized(this) {
      if (revision < cancelledRevision) {
        invoke.resolve(JSObject())
        return
      }
      if (active != null) {
        invoke.reject("A Spotify sign-in is already open.")
        return
      }
      val marker = File(activity.cacheDir, "spotify-sign-in-${UUID.randomUUID()}")
      try {
        if (!marker.createNewFile()) throw IllegalStateException()
        active = marker
        activeRevision = revision
        pending[invoke] = marker
        val intent = Intent(activity, SpotifySignInActivity::class.java)
          .putExtra(SpotifySignInActivity.MARKER, marker.name)
        startActivityForResult(invoke, intent, "signInResult")
      } catch (_: Exception) {
        marker.delete()
        pending.remove(invoke)
        active = null
        activeRevision = -1L
        invoke.reject("Could not open Spotify sign-in.")
      }
    }
  }

  @ActivityCallback
  fun signInResult(invoke: Invoke, result: ActivityResult) {
    synchronized(this) {
      val marker = pending.remove(invoke)
      marker?.delete()
      if (active == marker) {
        active = null
        activeRevision = -1L
      }
    }
    if (result.data?.getBooleanExtra(SpotifySignInActivity.ERROR, false) == true) {
      invoke.reject("Spotify sign-in could not start.")
      return
    }
    val answer = JSObject()
    if (result.resultCode == Activity.RESULT_OK) {
      result.data?.getStringExtra(SpotifySignInActivity.COOKIE)?.let { answer.put("cookie", it) }
    }
    invoke.resolve(answer)
  }

  @Command
  fun cancel(invoke: Invoke) {
    val revision = invoke.parseArgs(SpotifySignInArgs::class.java).revision
    activity.runOnUiThread {
      synchronized(this) {
        cancelledRevision = maxOf(cancelledRevision, revision)
        if (activeRevision < cancelledRevision) active?.delete()
      }
      invoke.resolve(JSObject())
    }
  }
}
