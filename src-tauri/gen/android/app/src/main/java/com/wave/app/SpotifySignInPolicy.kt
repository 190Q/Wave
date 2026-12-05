package com.wave.app

import java.net.URI

internal fun spotifyNavigationAllowed(url: String): Boolean {
  val uri = runCatching { URI(url) }.getOrNull() ?: return false
  val host = uri.host?.lowercase() ?: return false
  val lastLabel = host.substringAfterLast('.', "")
  return uri.scheme.equals("https", ignoreCase = true) && uri.userInfo == null &&
    host != "localhost" && !host.endsWith(".localhost") &&
    lastLabel.isNotEmpty() && lastLabel.all { it in 'a'..'z' }
}

internal fun spotifySessionCookie(header: String?): String? =
  header?.split(';')?.asSequence()?.map { it.trim() }
    ?.firstOrNull { it.startsWith("sp_dc=") && it.length > 6 }
    ?.substringAfter('=')
