package com.wave.app

import android.app.Service
import android.content.Intent
import android.os.Bundle
import android.os.IBinder
import android.os.Process
import android.os.ResultReceiver
import org.json.JSONObject

class PlaybackOwnerTestService : Service() {
  private lateinit var client: NativePlaybackClient

  @Suppress("DEPRECATION")
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val ready = intent?.getParcelableExtra<ResultReceiver>("ready")
    client = NativePlaybackClient(applicationContext)
    client.connect {
      if (JSONObject(it).optString("type") == "snapshot") {
        ready?.send(0, Bundle().apply { putInt("pid", Process.myPid()) })
      }
    }
    return START_NOT_STICKY
  }

  override fun onBind(intent: Intent): IBinder? = null

  override fun onDestroy() {
    if (::client.isInitialized) client.close()
    super.onDestroy()
  }
}
