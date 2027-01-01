package expo.modules.linkterminal

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Picture
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.RenderNode
import android.os.Build
import android.util.LruCache
import java.nio.ByteBuffer

/** Cache only the current viewport. A row number alone is insufficient when
 * output is streaming, history is evicted, or a TUI edits in place. */
internal class RecordedRow(width: Int, height: Int) {
  val background = TerminalRowLayer(width, height)
  val text = TerminalRowLayer(width, height)
  private var previous = ByteArray(0)
  private var incoming = ByteArray(0)

  fun invalidate() {
    if (previous.isNotEmpty()) previous = ByteArray(0)
  }

  fun clear() {
    background.record {}
    text.record {}
  }

  fun matches(buf: ByteBuffer, size: Int, selected: Boolean): Boolean {
    // Selection colors and wide handle bounds are computed during recording.
    if (selected) {
      invalidate()
      return false
    }
    if (incoming.size != size) incoming = ByteArray(size)
    buf.get(incoming)
    if (previous.contentEquals(incoming)) return true
    val spare = previous
    previous = incoming
    incoming = spare
    return false
  }
}

/** Dirty rows record draw commands; the system RenderThread rasterizes glyphs on the GPU. */
internal class TerminalRowLayer(private val width: Int, private val height: Int) {
  private val node = if (Build.VERSION.SDK_INT >= 29) RenderNode("terminal-row").apply {
    // Unqualified width/height here refer to the new RenderNode's zero bounds.
    setPosition(0, 0, this@TerminalRowLayer.width, this@TerminalRowLayer.height)
  } else null
  private val picture = Picture()
  fun record(draw: (Canvas) -> Unit) {
    val canvas = picture.beginRecording(width, height)
    try { draw(canvas) } finally { picture.endRecording() }
    if (Build.VERSION.SDK_INT >= 29 && node != null) {
      val gpu = node.beginRecording(width, height)
      try { gpu.drawPicture(picture) } finally { node.endRecording() }
    }
  }
  fun draw(canvas: Canvas, y: Float) {
    canvas.save(); canvas.translate(0f, y)
    if (Build.VERSION.SDK_INT >= 29 && node != null && canvas.isHardwareAccelerated) canvas.drawRenderNode(node)
    else canvas.drawPicture(picture)
    canvas.restore()
  }
}

internal class TerminalGraphics {
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
  private val cache = object : LruCache<Long, Bitmap>(32 * 1024 * 1024) {
    override fun sizeOf(key: Long, value: Bitmap) = value.allocationByteCount
  }
  private var placements = emptyList<LongArray>()
  fun update(handle: Long) {
    val images = GhosttyVt.nativeImages(handle)
    if (images == null || images.isEmpty()) {
      if (placements.isNotEmpty()) clear()
      return
    }
    placements = images.asList().chunked(15)
      .filter { it.size == 15 }.map { it.toLongArray() }.sortedWith(compareBy<LongArray> { it[12] }.thenBy { it[0] })
    val live = placements.map { it[1] }.toSet()
    cache.snapshot().keys.filter { it !in live }.forEach { cache.remove(it) }
    for (p in placements) {
      if (cache[p[1]] != null) continue
      val pixels = GhosttyVt.nativeImagePixels(handle, p[0]) ?: continue
      if (pixels.size < 2) continue
      val imgW = pixels[0]
      val imgH = pixels[1]
      if (imgW <= 0 || imgH <= 0 || imgW.toLong() * imgH.toLong() + 2L != pixels.size.toLong()) continue
      val bitmap = runCatching {
        Bitmap.createBitmap(pixels, 2, imgW, imgW, imgH, Bitmap.Config.ARGB_8888)
      }.getOrNull() ?: continue
      cache.put(p[1], bitmap)
    }
  }
  fun clear() { placements = emptyList(); cache.evictAll() }
  fun draw(canvas: Canvas, layer: Int, cellWidth: Float, cellHeight: Int) {
    for (p in placements) {
      val z = p[12]
      val imageLayer = if (z < Int.MIN_VALUE / 2) 0 else if (z < 0) 1 else 2
      if (imageLayer != layer) continue
      if (p[6] <= 0L || p[7] <= 0L) continue
      val bitmap = cache[p[1]] ?: continue
      val x = p[2] * cellWidth + p[4]; val y = (p[3] * cellHeight + p[5]).toFloat()
      val source = Rect(p[8].toInt(), p[9].toInt(), (p[8]+p[10]).toInt(), (p[9]+p[11]).toInt())
      canvas.save()
      if (p[13] >= 0) canvas.clipRect(p[13] * cellWidth, (p[14] * cellHeight).toFloat(), (p[13] + 1) * cellWidth, ((p[14] + 1) * cellHeight).toFloat())
      canvas.drawBitmap(bitmap, source, RectF(x, y, x + p[6], y + p[7]), paint)
      canvas.restore()
    }
  }
}
