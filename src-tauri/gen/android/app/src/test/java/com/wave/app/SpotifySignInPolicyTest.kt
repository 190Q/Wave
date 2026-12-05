package com.wave.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpotifySignInPolicyTest {
  @Test
  fun navigationRejectsLocalAndUnsafeOrigins() {
    assertTrue(spotifyNavigationAllowed("https://accounts.spotify.com/login"))
    assertTrue(spotifyNavigationAllowed("https://open.spotify.com/"))
    for (url in listOf(
      "http://open.spotify.com", "https://localhost", "https://tauri.localhost",
      "https://127.0.0.1", "https://[::1]", "file:///data", "https://user@example.com"
    )) {
      assertFalse(url, spotifyNavigationAllowed(url))
    }
  }

  @Test
  fun sessionCookieIsReadWithoutConfusingOtherCookies() {
    assertEquals("example=value", spotifySessionCookie("other=value; sp_dc=example=value; more=value"))
    assertNull(spotifySessionCookie("sp_dcx=wrong; sp_dc="))
    assertNull(spotifySessionCookie(null))
  }
}
