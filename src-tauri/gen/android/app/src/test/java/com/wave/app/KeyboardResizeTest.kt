package com.wave.app

import org.junit.Assert.assertEquals
import org.junit.Test

class KeyboardResizeTest {
  @Test
  fun onlyKeyboardOverlapNeedsPadding() {
    assertEquals(0, keyboardOverlap(2400, 2320, 3f))
    assertEquals(900, keyboardOverlap(2400, 1500, 3f))
    assertEquals(0, keyboardOverlap(1500, 1500, 3f))
    assertEquals(0, keyboardOverlap(2400, 2400, 3f))
  }
}
