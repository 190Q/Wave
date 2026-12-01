package com.wave.app

import android.graphics.Bitmap

internal fun mediaArtwork(bitmap: Bitmap): Bitmap {
  val width = bitmap.width
  val height = bitmap.height
  if (width <= height) return bitmap
  val pixels = IntArray(width * height)
  bitmap.getPixels(pixels, 0, width, 0, 0, width, height)
  val inset = artworkSideInset(width, height, pixels)
  return if (inset == 0) bitmap else Bitmap.createBitmap(bitmap, inset, 0, height, height)
}
