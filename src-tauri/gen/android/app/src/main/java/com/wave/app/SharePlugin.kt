package com.wave.app

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class ShareTextArgs {
  lateinit var text: String
}

@InvokeArg
class ShareFileArgs {
  lateinit var path: String
}

internal fun shareTextIntent(text: String): Intent = Intent(Intent.ACTION_SEND).apply {
  type = "text/plain"
  putExtra(Intent.EXTRA_TEXT, text)
}

internal fun shareFileIntent(uri: Uri): Intent = Intent(Intent.ACTION_SEND).apply {
  type = "application/octet-stream"
  putExtra(Intent.EXTRA_STREAM, uri)
  clipData = ClipData.newRawUri("Wave playlist", uri)
  addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
}

@TauriPlugin
class SharePlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun shareText(invoke: Invoke) {
    val text = invoke.parseArgs(ShareTextArgs::class.java).text
    if (text.length > 200_000) {
      invoke.reject("This list is too long to share as text. Use Copy text or share a Wave playlist.")
      return
    }
    openChooser(invoke, shareTextIntent(text))
  }

  @Command
  fun shareFile(invoke: Invoke) {
    try {
      val root = File(activity.cacheDir, "wave-shares").canonicalFile
      val file = File(invoke.parseArgs(ShareFileArgs::class.java).path).canonicalFile
      if (!file.isFile || !file.path.startsWith(root.path + File.separator) || file.extension != "wavelist") {
        invoke.reject("The Wave playlist is unavailable.")
        return
      }
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
      openChooser(invoke, shareFileIntent(uri))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not prepare the Wave playlist.")
    }
  }

  private fun openChooser(invoke: Invoke, intent: Intent) {
    activity.runOnUiThread {
      try {
        activity.startActivity(Intent.createChooser(intent, null))
        invoke.resolve()
      } catch (error: Exception) {
        invoke.reject(error.message ?: "Could not open Android sharing.")
      }
    }
  }
}
