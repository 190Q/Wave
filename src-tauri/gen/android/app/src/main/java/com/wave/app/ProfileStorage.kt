package com.wave.app

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import java.io.File
import java.util.UUID

internal object ProfileStorage {
  private const val DEFAULT = "default"

  fun active(context: Context): String? {
    val registry = File(context.applicationInfo.dataDir, "profiles.sqlite3")
    if (!registry.exists()) return DEFAULT
    return try {
      SQLiteDatabase.openDatabase(registry.path, null, SQLiteDatabase.OPEN_READONLY).use { database ->
        database.rawQuery(
          "SELECT profiles.id FROM selection JOIN profiles ON profiles.id = selection.active_id WHERE singleton = 1",
          null,
        ).use { cursor ->
          if (!cursor.moveToFirst()) return null
          cursor.getString(0).takeIf(::valid)
        }
      }
    } catch (_: Exception) {
      null
    }
  }

  fun cacheDirectory(context: Context, id: String): File {
    require(valid(id))
    return if (id == DEFAULT) context.cacheDir else File(context.cacheDir, "profiles/$id")
  }

  fun valid(id: String): Boolean = id == DEFAULT || try {
    UUID.fromString(id).toString() == id
  } catch (_: IllegalArgumentException) {
    false
  }

  fun directory(context: Context, id: String): File {
    require(valid(id))
    val data = File(context.applicationInfo.dataDir)
    return if (id == DEFAULT) data else File(data, "profiles/$id")
  }

  fun rootId(base: String, id: String): String =
    if (id == DEFAULT) base else "$base-$id"

  fun preferences(base: String, id: String): String =
    if (id == DEFAULT) base else "$base-$id"
}
