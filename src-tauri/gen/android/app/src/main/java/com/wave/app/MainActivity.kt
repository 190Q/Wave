package com.wave.app

import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  @Suppress("DEPRECATION")
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.Q) {
      window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    }
    super.onCreate(savedInstanceState)

    if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.Q) {
      resizeForKeyboard()
    }
  }

  private fun resizeForKeyboard() {
    val content = findViewById<View>(android.R.id.content)
    val bottomPadding = content.paddingBottom
    val visible = Rect()
    val location = IntArray(2)
    val density = resources.displayMetrics.density

    content.viewTreeObserver.addOnGlobalLayoutListener {
      content.getWindowVisibleDisplayFrame(visible)
      if (visible.isEmpty || content.height == 0) return@addOnGlobalLayoutListener
      content.getLocationOnScreen(location)
      val overlap = keyboardOverlap(location[1] + content.height, visible.bottom, density)
      val bottom = bottomPadding + overlap
      if (content.paddingBottom != bottom) {
        content.setPadding(content.paddingLeft, content.paddingTop, content.paddingRight, bottom)
      }
    }
  }
}

internal fun keyboardOverlap(contentBottom: Int, visibleBottom: Int, density: Float): Int {
  val overlap = (contentBottom - visibleBottom).coerceAtLeast(0)
  // Ignore the navigation bar when the keyboard is closed.
  return if (overlap > 100 * density) overlap else 0
}
