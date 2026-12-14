package com.wave.app

import org.junit.Assert.assertEquals
import org.junit.Test

class ShuffleTest {
  @Test
  fun randomDrawsContinueUntilEveryDistinctSongAppears() {
    val ids = listOf("one", "two", "one", "three")
    val draws = listOf("one", "two", "one", "three").iterator()
    assertEquals(listOf("one", "one", "two", "one", "three"),
      randomOrderUntilCovered(ids, "one") { draws.next() })
    assertEquals(listOf("one"), randomOrderUntilCovered(listOf("one", "one"), "one") {
      error("unexpected random draw")
    })
    assertEquals(emptyList<String>(), randomOrderUntilCovered(emptyList(), "one"))
  }
}
