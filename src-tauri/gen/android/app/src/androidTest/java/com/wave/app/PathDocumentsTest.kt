package com.wave.app

import android.content.Context
import android.content.ContentValues
import android.os.Build
import android.provider.DocumentsContract
import android.provider.MediaStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.File
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PathDocumentsTest {
  @Test
  fun indexedSongsResolveToTheirStorageDocument() {
    assumeTrue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
    val context = ApplicationProvider.getApplicationContext<Context>()
    val name = "wave-path-${UUID.randomUUID()}.mp3"
    val values = ContentValues().apply {
      put(MediaStore.MediaColumns.DISPLAY_NAME, name)
      put(MediaStore.MediaColumns.MIME_TYPE, "audio/mpeg")
      put(MediaStore.MediaColumns.RELATIVE_PATH, "Music/")
      put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    val uri = checkNotNull(context.contentResolver.insert(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, values))
    try {
      val document = checkNotNull(mediaDocumentUri(context, uri))
      assertEquals("com.android.externalstorage.documents", document.authority)
      assertEquals("primary:Music/$name", DocumentsContract.getDocumentId(document))
    } finally {
      context.contentResolver.delete(uri, null, null)
    }
  }

  @Test
  fun documentFoldersStayWithinTheirOwnRoots() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val profile = checkNotNull(ProfileStorage.active(context))
    val data = ProfileStorage.directory(context, profile)
    val database = File(data, MusicDocumentsProvider.ANALYTICS_FILE)
    assumeTrue(database.isFile)
    val songs = File(data, "library/songs")
    val folder = File(songs, "path-test-${UUID.randomUUID()}").apply { mkdirs() }
    val audio = File(folder, "song.wav").apply { writeText("audio") }
    try {
      val authority = "${context.packageName}.documents"
      val songsId = ProfileStorage.rootId(MusicDocumentsProvider.ROOT_ID, profile)
      val recordId = ProfileStorage.rootId(MusicDocumentsProvider.ANALYTICS_ROOT_ID, profile)
      val folderId = MusicDocumentPaths.folderId(songs, audio, true, songsId)
      val folderUri = DocumentsContract.buildDocumentUri(authority, folderId)
      val audioUri = DocumentsContract.buildDocumentUri(authority, "$folderId/${audio.name}")
      val recordUri = DocumentsContract.buildDocumentUri(authority, recordId)
      val recordFileUri = DocumentsContract.buildDocumentUri(authority, "$recordId/${database.name}")
      val resolver = context.contentResolver

      assertTrue(DocumentsContract.isChildDocument(resolver, folderUri, audioUri))
      assertTrue(DocumentsContract.isChildDocument(resolver, recordUri, recordFileUri))
      assertFalse(DocumentsContract.isChildDocument(resolver, recordUri, audioUri))
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val tree = DocumentsContract.buildTreeDocumentUri(authority, songsId)
        val treeAudio = DocumentsContract.buildDocumentUriUsingTree(tree, "$folderId/${audio.name}")
        val path = checkNotNull(DocumentsContract.findDocumentPath(resolver, treeAudio))
        assertEquals(listOf(songsId, folderId, "$folderId/${audio.name}"), path.path)
      }

      val children = DocumentsContract.buildChildDocumentsUri(authority, recordId)
      resolver.query(children, arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID), null, null, null)!!.use {
        assertEquals(1, it.count)
        assertTrue(it.moveToFirst())
        assertEquals("$recordId/${database.name}", it.getString(0))
      }
    } finally {
      audio.delete()
      folder.delete()
    }
  }
}
