package com.wave.app

import android.database.Cursor
import android.database.MatrixCursor
import android.os.Build
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsProvider
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException

class MusicDocumentsProvider : DocumentsProvider() {
  companion object {
    const val ROOT_ID = "songs"
    const val BACKUP_ROOT_ID = "audio-backups"
    const val ANALYTICS_ROOT_ID = "listening-record"
    const val ANALYTICS_FILE = "analytics.db"
    private val ROOT_COLUMNS = arrayOf(
      DocumentsContract.Root.COLUMN_ROOT_ID,
      DocumentsContract.Root.COLUMN_DOCUMENT_ID,
      DocumentsContract.Root.COLUMN_TITLE,
      DocumentsContract.Root.COLUMN_ICON,
      DocumentsContract.Root.COLUMN_FLAGS,
      DocumentsContract.Root.COLUMN_MIME_TYPES,
    )
    private val DOCUMENT_COLUMNS = arrayOf(
      DocumentsContract.Document.COLUMN_DOCUMENT_ID,
      DocumentsContract.Document.COLUMN_DISPLAY_NAME,
      DocumentsContract.Document.COLUMN_MIME_TYPE,
      DocumentsContract.Document.COLUMN_FLAGS,
      DocumentsContract.Document.COLUMN_SIZE,
      DocumentsContract.Document.COLUMN_LAST_MODIFIED,
    )
  }

  private fun libraryRoot(profile: String): File =
    File(ProfileStorage.directory(context!!, profile), "library")

  private fun backupRoot(profile: String): File = File(libraryRoot(profile), "config/audio-backups")

  override fun onCreate(): Boolean {
    ProfileStorage.active(context!!)?.let { backupRoot(it).mkdirs() }
    return true
  }

  override fun queryRoots(projection: Array<out String>?): Cursor {
    val result = MatrixCursor(projection ?: ROOT_COLUMNS)
    val profile = ProfileStorage.active(context!!) ?: return result
    addRoot(result, ProfileStorage.rootId(ROOT_ID, profile), "${context!!.getString(R.string.app_name)} music")
    if (backupRoot(profile).isDirectory) {
      addRoot(result, ProfileStorage.rootId(BACKUP_ROOT_ID, profile), "${context!!.getString(R.string.app_name)} audio backups")
    }
    if (File(ProfileStorage.directory(context!!, profile), ANALYTICS_FILE).isFile) {
      addRoot(result, ProfileStorage.rootId(ANALYTICS_ROOT_ID, profile), "${context!!.getString(R.string.app_name)} listening record")
    }
    return result
  }

  private fun addRoot(result: MatrixCursor, id: String, title: String) {
    result.newRow().apply {
      add(DocumentsContract.Root.COLUMN_ROOT_ID, id)
      add(DocumentsContract.Root.COLUMN_DOCUMENT_ID, id)
      add(DocumentsContract.Root.COLUMN_TITLE, title)
      add(DocumentsContract.Root.COLUMN_ICON, context!!.applicationInfo.icon)
      add(DocumentsContract.Root.COLUMN_FLAGS, 0)
      add(DocumentsContract.Root.COLUMN_MIME_TYPES, "*/*")
    }
  }

  override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor {
    val result = MatrixCursor(projection ?: DOCUMENT_COLUMNS)
    addDocument(result, documentId, fileFor(documentId))
    return result
  }

  override fun queryChildDocuments(
    parentDocumentId: String,
    projection: Array<out String>?,
    sortOrder: String?,
  ): Cursor {
    val parent = fileFor(parentDocumentId)
    if (!parent.isDirectory) throw FileNotFoundException("Not a directory")
    val result = MatrixCursor(projection ?: DOCUMENT_COLUMNS)
    val profile = ProfileStorage.active(context!!) ?: return result
    val analyticsId = ProfileStorage.rootId(ANALYTICS_ROOT_ID, profile)
    val entries = if (parentDocumentId == analyticsId) {
      listOf(File(parent, ANALYTICS_FILE)).filter { it.isFile }
    } else {
      parent.listFiles().orEmpty().toList()
    }
    for (entry in entries.sortedBy { it.name.lowercase() }) {
      val id = "$parentDocumentId/${entry.name}"
      try {
        addDocument(result, id, fileFor(id))
      } catch (_: FileNotFoundException) {
        continue
      }
    }
    return result
  }

  override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean {
    if (!documentId.startsWith("$parentDocumentId/")) return false
    return try {
      val parent = fileFor(parentDocumentId)
      val child = fileFor(documentId)
      parent.isDirectory && child.path.startsWith(parent.path + File.separator)
    } catch (_: FileNotFoundException) {
      false
    }
  }

  @androidx.annotation.RequiresApi(Build.VERSION_CODES.O)
  override fun findDocumentPath(parentDocumentId: String?, childDocumentId: String): DocumentsContract.Path {
    val profile = ProfileStorage.active(context!!) ?: throw FileNotFoundException("Profile unavailable")
    val rootId = listOf(ROOT_ID, BACKUP_ROOT_ID, ANALYTICS_ROOT_ID)
      .map { ProfileStorage.rootId(it, profile) }
      .firstOrNull { childDocumentId == it || childDocumentId.startsWith("$it/") }
      ?: throw FileNotFoundException("Invalid document")
    fileFor(childDocumentId)
    val start = parentDocumentId ?: rootId
    if (start != childDocumentId && !isChildDocument(start, childDocumentId)) {
      throw FileNotFoundException("Document is not in this folder")
    }
    fileFor(start)
    val path = mutableListOf(start)
    var current = start
    if (current != childDocumentId) {
      for (part in childDocumentId.substring(start.length + 1).split('/')) {
        current += "/$part"
        fileFor(current)
        path.add(current)
      }
    }
    return DocumentsContract.Path(if (parentDocumentId == null) rootId else null, path)
  }

  override fun openDocument(
    documentId: String,
    mode: String,
    signal: CancellationSignal?,
  ): ParcelFileDescriptor {
    if (mode != "r") throw FileNotFoundException("Music is read-only")
    val file = fileFor(documentId)
    if (!file.isFile) throw FileNotFoundException("Not a file")
    return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
  }

  private fun fileFor(documentId: String): File {
    val profile = ProfileStorage.active(context!!) ?: throw FileNotFoundException("Profile unavailable")
    val backupId = ProfileStorage.rootId(BACKUP_ROOT_ID, profile)
    val songsId = ProfileStorage.rootId(ROOT_ID, profile)
    val analyticsId = ProfileStorage.rootId(ANALYTICS_ROOT_ID, profile)
    if (documentId == analyticsId || documentId.startsWith("$analyticsId/")) {
      return MusicDocumentPaths.resolveSingleFile(
        ProfileStorage.directory(context!!, profile), documentId, analyticsId, ANALYTICS_FILE,
      )
    }
    val backup = documentId == backupId || documentId.startsWith("$backupId/")
    val root = if (backup) backupRoot(profile) else File(libraryRoot(profile), "songs")
    return MusicDocumentPaths.resolve(root, documentId, if (backup) backupId else songsId)
  }

  private fun addDocument(cursor: MatrixCursor, id: String, file: File) {
    val mime = if (file.isDirectory) {
      DocumentsContract.Document.MIME_TYPE_DIR
    } else {
      MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
        ?: "application/octet-stream"
    }
    cursor.newRow().apply {
      add(DocumentsContract.Document.COLUMN_DOCUMENT_ID, id)
      val profile = ProfileStorage.active(context!!)
      val name = when {
        profile != null && id == ProfileStorage.rootId(ROOT_ID, profile) -> "${context!!.getString(R.string.app_name)} music"
        profile != null && id == ProfileStorage.rootId(BACKUP_ROOT_ID, profile) -> "${context!!.getString(R.string.app_name)} audio backups"
        profile != null && id == ProfileStorage.rootId(ANALYTICS_ROOT_ID, profile) -> "${context!!.getString(R.string.app_name)} listening record"
        else -> file.name
      }
      add(DocumentsContract.Document.COLUMN_DISPLAY_NAME, name)
      add(DocumentsContract.Document.COLUMN_MIME_TYPE, mime)
      add(DocumentsContract.Document.COLUMN_FLAGS, 0)
      add(DocumentsContract.Document.COLUMN_SIZE, if (file.isFile) file.length() else null)
      add(DocumentsContract.Document.COLUMN_LAST_MODIFIED, file.lastModified())
    }
  }
}
