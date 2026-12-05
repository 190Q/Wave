package com.wave.app

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import androidx.webkit.ProcessGlobalConfig
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.io.File

class SpotifySignInActivity : Activity() {
  companion object {
    const val MARKER = "marker"
    const val COOKIE = "cookie"
    const val ERROR = "error"
    private const val LOGIN_URL = "https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F"
    private const val SPOTIFY_URL = "https://open.spotify.com/"
    private var configured = false
  }

  private val handler = Handler(Looper.getMainLooper())
  private var marker: File? = null
  private var webview: WebView? = null
  private var completing = false
  private var started = 0L

  private val checkSession = object : Runnable {
    override fun run() {
      if (completing) return
      if (marker?.isFile != true) {
        complete()
        return
      }
      if (SystemClock.elapsedRealtime() - started > 300_000) {
        complete(error = true)
        return
      }
      val current = webview?.url?.let(Uri::parse)
      if (current?.scheme == "https" && current.host == "open.spotify.com") {
        val cookie = spotifySessionCookie(CookieManager.getInstance().getCookie(SPOTIFY_URL))
        if (cookie != null) {
          complete(cookie)
          return
        }
      }
      handler.postDelayed(this, 500)
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    val name = intent.getStringExtra(MARKER)
    if (name == null || !name.matches(Regex("spotify-sign-in-[0-9a-f-]{36}"))) {
      setResult(RESULT_CANCELED)
      finish()
      return
    }
    marker = File(cacheDir, name)
    if (marker?.isFile != true) {
      setResult(RESULT_CANCELED)
      finish()
      return
    }
    try {
      if (!configured) {
        if (!WebViewFeature.isStartupFeatureSupported(
            this, WebViewFeature.STARTUP_FEATURE_SET_DATA_DIRECTORY_SUFFIX
          )) {
          setResult(RESULT_CANCELED, Intent().putExtra(ERROR, true))
          finish()
          return
        }
        val config = ProcessGlobalConfig().setDataDirectorySuffix(this, "spotify-sign-in")
        ProcessGlobalConfig.apply(config)
        configured = true
      }
      val view = WebView(this)
      webview = view
      view.settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        allowFileAccess = false
        allowContentAccess = false
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      }
      view.webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
          !spotifyNavigationAllowed(request.url.toString())

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
          if (request.isForMainFrame && !spotifyNavigationAllowed(request.url.toString())) {
            return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
          }
          return null
        }
      }
      val layout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        addView(Button(this@SpotifySignInActivity).apply {
          text = "Cancel sign-in"
          setOnClickListener { complete() }
        })
        addView(view, LinearLayout.LayoutParams(
          LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f
        ))
      }
      setContentView(layout)
      val cookies = CookieManager.getInstance()
      cookies.setAcceptCookie(true)
      cookies.setAcceptThirdPartyCookies(view, true)
      WebStorage.getInstance().deleteAllData()
      cookies.removeAllCookies {
        if (!completing && marker?.isFile == true) view.loadUrl(LOGIN_URL)
      }
      started = SystemClock.elapsedRealtime()
      handler.post(checkSession)
    } catch (_: Exception) {
      complete(error = true)
    }
  }

  private fun complete(cookie: String? = null, error: Boolean = false) {
    if (completing) return
    completing = true
    handler.removeCallbacks(checkSession)
    webview?.apply {
      stopLoading()
      clearHistory()
      clearCache(true)
      (parent as? ViewGroup)?.removeView(this)
      destroy()
    }
    webview = null
    marker?.delete()
    val result = Intent().putExtra(ERROR, error)
    if (cookie != null) result.putExtra(COOKIE, cookie)
    if (!configured) {
      setResult(RESULT_CANCELED, result)
      finish()
      return
    }
    WebStorage.getInstance().deleteAllData()
    CookieManager.getInstance().removeAllCookies {
      setResult(if (cookie == null) RESULT_CANCELED else RESULT_OK, result)
      finish()
    }
  }

  @Deprecated("Deprecated in Java")
  override fun onBackPressed() {
    val view = webview
    if (view != null && view.canGoBack()) view.goBack() else complete()
  }

  override fun onDestroy() {
    handler.removeCallbacks(checkSession)
    webview?.destroy()
    webview = null
    if (configured && !completing) {
      WebStorage.getInstance().deleteAllData()
      CookieManager.getInstance().removeAllCookies(null)
      marker?.delete()
    }
    super.onDestroy()
  }
}
