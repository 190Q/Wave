package com.wave.app

import org.junit.Assert.assertEquals
import org.junit.Test

class AutomixTransitionTest {
  @Test
  fun fadeOutCurvesStartAtOneAndEndAtZero() {
    for (curve in listOf("linear", "smoothstep", "equal-power")) {
      assertEquals(1f, transitionFadeOutGain(0.0, curve), 0.0001f)
      assertEquals(0f, transitionFadeOutGain(1.0, curve), 0.0001f)
    }
  }

  @Test
  fun fadeOutCurvesUseTheirSelectedShapeAndClampProgress() {
    assertEquals(1f, transitionFadeOutGain(-1.0, "linear"), 0.0001f)
    assertEquals(0f, transitionFadeOutGain(2.0, "linear"), 0.0001f)
    assertEquals(0.5f, transitionFadeOutGain(0.5, "linear"), 0.0001f)
    assertEquals(0.5f, transitionFadeOutGain(0.5, "smoothstep"), 0.0001f)
    assertEquals(kotlin.math.sqrt(0.5).toFloat(), transitionFadeOutGain(0.5, "equal-power"), 0.0001f)
  }
}
