package com.wave.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NativePlaybackClearAckTest {
  @Test
  fun clearReturnsAcknowledgement() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    assumeTrue(context.packageName.endsWith(".resumptiontest"))
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val connected = CountDownLatch(1)
    val acknowledged = CountDownLatch(1)
    lateinit var client: NativePlaybackClient
    var live = true
    instrumentation.runOnMainSync {
      client = NativePlaybackClient(context)
      client.connect {
        val message = JSONObject(it)
        if (message.optString("type") == "snapshot") connected.countDown()
        if (message.optLong("commandId", -1) == 42L) {
          live = message.optBoolean("live")
          acknowledged.countDown()
        }
      }
    }
    try {
      assertTrue(connected.await(10, TimeUnit.SECONDS))
      instrumentation.runOnMainSync {
        client.send(JSONObject().put("type", "clear").put("commandId", 42))
      }
      assertTrue(acknowledged.await(10, TimeUnit.SECONDS))
      assertFalse(live)
    } finally {
      instrumentation.runOnMainSync { client.close() }
    }
  }
}
