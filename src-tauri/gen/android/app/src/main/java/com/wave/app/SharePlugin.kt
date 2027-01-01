package com.wave.app

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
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

internal fun shareFileIntent(uri: Uri, extension: String = "wavelist"): Intent = Intent(Intent.ACTION_SEND).apply {
  type = if (extension == "png") "image/png" else "application/octet-stream"
  putExtra(Intent.EXTRA_STREAM, uri)
  val label = when (extension) {
    "png" -> "Wave Swell"
    "db" -> "Wave analytics"
    else -> "Wave playlist"
  }
  clipData = ClipData.newRawUri(label, uri)
  addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
}

internal fun copyImageToClipboard(context: Context, uri: Uri) {
  val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
  clipboard.setPrimaryClip(ClipData.newUri(context.contentResolver, "Wave Swell", uri))
}

@TauriPlugin
class SharePlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun shareText(invoke: Invoke) {
    val text = invoke.parseArgs(ShareTextArgs::class.java).text
    if (text.length > 200_000) {
      invoke.reject("This text is too long to share. Use Copy text instead.")
      return
    }
    openChooser(invoke, shareTextIntent(text))
  }

  @Command
  fun shareFile(invoke: Invoke) {
    try {
      val root = File(activity.cacheDir, "wave-shares").canonicalFile
      val file = File(invoke.parseArgs(ShareFileArgs::class.java).path).canonicalFile
      if (!file.isFile || !file.path.startsWith(root.path + File.separator) ||
        file.extension !in setOf("wavelist", "db", "png")) {
        invoke.reject("The shared file is unavailable.")
        return
      }
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
      openChooser(invoke, shareFileIntent(uri, file.extension))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not prepare the shared file.")
    }
  }

  @Command
  fun copyImage(invoke: Invoke) {
    try {
      val root = File(activity.cacheDir, "wave-clipboard").canonicalFile
      val file = File(invoke.parseArgs(ShareFileArgs::class.java).path).canonicalFile
      if (!file.isFile || !file.path.startsWith(root.path + File.separator) || file.extension != "png") {
        invoke.reject("The image is unavailable.")
        return
      }
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
      activity.runOnUiThread {
        try {
          copyImageToClipboard(activity, uri)
          invoke.resolve()
        } catch (error: Exception) {
          invoke.reject(error.message ?: "Could not copy the image.")
        }
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Could not copy the image.")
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
