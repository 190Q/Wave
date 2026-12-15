package com.wave.app

import java.io.File
import java.io.FileNotFoundException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class MusicDocumentPathsTest {
  @get:Rule
  val temp = TemporaryFolder()

  @Test
  fun resolvesOnlyExistingMusicDocuments() {
    val songs = temp.newFolder("songs")
    val track = File(songs, "track").apply { mkdir() }
    val audio = File(track, "song.wav").apply { writeText("audio") }

    assertEquals(songs.canonicalFile, MusicDocumentPaths.resolve(songs, "songs"))
    assertEquals(audio.canonicalFile, MusicDocumentPaths.resolve(songs, "songs/track/song.wav"))
    assertThrows(FileNotFoundException::class.java) {
      MusicDocumentPaths.resolve(songs, "songs/missing")
    }
  }

  @Test
  fun rejectsTraversalAndOtherRoots() {
    val songs = temp.newFolder("songs")
    temp.newFile("private.txt")
    for (id in listOf("config", "songs/../private.txt", "songs/./track", "songs//track", "songs/..\\private.txt", "songs/")) {
      assertThrows(id, FileNotFoundException::class.java) {
        MusicDocumentPaths.resolve(songs, id)
      }
    }
  }

  @Test
  fun backupRootCannotReachOtherLibraryFiles() {
    val backups = temp.newFolder("audio-backups")
    val backup = File(backups, "original.wav").apply { writeText("audio") }
    assertEquals(backup.canonicalFile, MusicDocumentPaths.resolve(backups, "audio-backups/original.wav", "audio-backups"))
    for (id in listOf("songs/original.wav", "audio-backups/../private.txt")) {
      assertThrows(id, FileNotFoundException::class.java) {
        MusicDocumentPaths.resolve(backups, id, "audio-backups")
      }
    }
  }

  @Test
  fun profileRootsCannotReuseAnotherProfilesDocuments() {
    val songs = temp.newFolder("profile-songs")
    val id = "1c9ea623-14c8-4471-8354-1b0ff6af8b18"
    val other = "81d2cc4e-b0e6-4bbb-8c0c-7c7cd871d218"
    val root = ProfileStorage.rootId("songs", id)
    val audio = File(songs, "song.wav").apply { writeText("audio") }
    assertEquals("songs", ProfileStorage.rootId("songs", "default"))
    assertEquals("wave-media", ProfileStorage.preferences("wave-media", "default"))
    assertEquals("wave-media-$id", ProfileStorage.preferences("wave-media", id))
    assertEquals(audio.canonicalFile, MusicDocumentPaths.resolve(songs, "$root/song.wav", root))
    for (stale in listOf("songs/song.wav", "${ProfileStorage.rootId("songs", other)}/song.wav")) {
      assertThrows(FileNotFoundException::class.java) {
        MusicDocumentPaths.resolve(songs, stale, root)
      }
    }
  }
}
