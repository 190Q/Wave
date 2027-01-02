package com.wave.app

import java.io.File
import java.io.FileNotFoundException
import java.io.IOException

internal object MusicDocumentPaths {
  fun folderId(songs: File, path: File, reveal: Boolean, rootId: String): String {
    if (!path.isAbsolute) throw FileNotFoundException("Invalid path")
    val root = songs.canonicalFile
    val target = path.canonicalFile
    val folder = if (reveal) {
      if (target.isDirectory) throw FileNotFoundException("Not a file")
      target.parentFile ?: throw FileNotFoundException("Folder unavailable")
    } else {
      target
    }
    if (!folder.isDirectory || (folder != root && !folder.path.startsWith(root.path + File.separator))) {
      throw FileNotFoundException("Folder unavailable")
    }
    val relative = folder.relativeTo(root).invariantSeparatorsPath
    return if (relative.isEmpty()) rootId else "$rootId/$relative"
  }

  fun resolveSingleFile(directory: File, documentId: String, rootId: String, name: String): File {
    if (documentId != rootId && documentId != "$rootId/$name") {
      throw FileNotFoundException("Invalid document")
    }
    return resolve(directory, documentId, rootId)
  }

  fun resolve(songs: File, documentId: String, rootId: String = MusicDocumentsProvider.ROOT_ID): File {
    val relative = when {
      documentId == rootId -> ""
      documentId.startsWith("$rootId/") -> documentId.substring(rootId.length + 1)
      else -> throw FileNotFoundException("Invalid document")
    }
    if (documentId != rootId && relative.split('/').any {
      it.isEmpty() || it == "." || it == ".." || it.contains('\\')
    }) {
      throw FileNotFoundException("Invalid document")
    }
    val root: File
    val file: File
    try {
      root = songs.canonicalFile
      file = File(root, relative).canonicalFile
    } catch (_: IOException) {
      throw FileNotFoundException("Invalid document")
    }
    if ((file != root && !file.path.startsWith(root.path + File.separator)) || !file.exists()) {
      throw FileNotFoundException("Document not found")
    }
    return file
  }
}
