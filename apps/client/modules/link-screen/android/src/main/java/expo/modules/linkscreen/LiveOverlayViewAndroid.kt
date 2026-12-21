package expo.modules.linkscreen

import android.content.Context
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.os.SystemClock
import android.view.Choreographer
import android.view.View
import org.json.JSONObject
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin

internal enum class LiveOverlayColorAndroid(val key: String) {
  ACCENT("accent"),
  WARN("warn"),
  OK("ok"),
  DANGER("danger");

  companion object {
    fun fromKey(raw: String?): LiveOverlayColorAndroid =
      entries.firstOrNull { it.key == raw } ?: ACCENT
  }
}

internal data class LiveOverlayCursorAndroid(
  val x: Double,
  val y: Double,
  val state: String,
  val label: String?,
)

internal data class LiveOverlayBoxAndroid(
  val id: String,
  val x: Double,
  val y: Double,
  val w: Double,
  val h: Double,
  val color: LiveOverlayColorAndroid,
  val label: String?,
  val expiresAtMs: Long?,
)

internal data class LiveOverlayArrowAndroid(
  val id: String,
  val fromX: Double,
  val fromY: Double,
  val toX: Double,
  val toY: Double,
  val color: LiveOverlayColorAndroid,
  val label: String?,
  val expiresAtMs: Long?,
)

internal data class LiveOverlayRippleAndroid(
  val id: String,
  val x: Double,
  val y: Double,
  val color: LiveOverlayColorAndroid,
  val createdAtMs: Long,
  val durationMs: Long,
)

internal data class LiveOverlayPointAndroid(
  val x: Double,
  val y: Double,
)

internal data class LiveOverlayPathAndroid(
  val id: String,
  val points: List<LiveOverlayPointAndroid>,
  val color: LiveOverlayColorAndroid,
  val hex: String?,
  val closed: Boolean,
  val fill: Boolean,
  val fillOpacity: Float?,
  val width: Float,
  val label: String?,
  val expiresAtMs: Long?,
) {
  companion object {
    private val HEX_REGEX = Regex("^#[0-9a-fA-F]{6}$")
    fun validatedHex(raw: String?): String? = raw?.takeIf { HEX_REGEX.matches(it) }
  }
}

/** Pure JVM-testable critically-damped 2D spring matching iOS `LiveSpring2D`. */
internal class LiveSpring2DAndroid(private val omega: Double = 28.0) {
  var x: Double = 0.5
    private set
  var y: Double = 0.5
    private set
  var vx: Double = 0.0
    private set
  var vy: Double = 0.0
    private set
  var targetX: Double = 0.5
    private set
  var targetY: Double = 0.5
    private set
  var initialized: Boolean = false

  fun setTarget(tx: Double, ty: Double) {
    val cx = tx.coerceIn(0.0, 1.0)
    val cy = ty.coerceIn(0.0, 1.0)
    targetX = cx
    targetY = cy
    if (!initialized) {
      x = cx
      y = cy
      vx = 0.0
      vy = 0.0
      initialized = true
    }
  }

  fun step(dtSec: Double): Boolean {
    if (!initialized) return false
    val dt = dtSec.coerceIn(0.0, 0.05)
    val dx = x - targetX
    val dy = y - targetY
    val expTerm = exp(-omega * dt)

    val tmpX = (vx + omega * dx) * dt
    x = targetX + (dx + tmpX) * expTerm
    vx = (vx - omega * tmpX) * expTerm

    val tmpY = (vy + omega * dy) * dt
    y = targetY + (dy + tmpY) * expTerm
    vy = (vy - omega * tmpY) * expTerm

    val distSq = (x - targetX) * (x - targetX) + (y - targetY) * (y - targetY)
    val velSq = vx * vx + vy * vy
    if (distSq < 0.0005 * 0.0005 && velSq < 0.001 * 0.001) {
      x = targetX
      y = targetY
      vx = 0.0
      vy = 0.0
      return false
    }
    return true
  }
}

/** Pure JVM-testable overlay state model with strict `epoch` + `seq` stale-packet filtering. */
internal class LiveOverlayModelAndroid {
  var epoch: Int = 0
    private set
  var seq: Int = -1
    private set
  var dimmed: Boolean = false
    private set
  var cursor: LiveOverlayCursorAndroid? = null
    private set
  val boxes = ArrayList<LiveOverlayBoxAndroid>()
  val arrows = ArrayList<LiveOverlayArrowAndroid>()
  val ripples = ArrayList<LiveOverlayRippleAndroid>()
  val paths = ArrayList<LiveOverlayPathAndroid>()

  fun setMinimumEpoch(minEpoch: Int) {
    if (minEpoch > epoch) {
      epoch = minEpoch
      seq = -1
      clearItems()
    }
  }

  fun optimisticDim() {
    epoch += 1
    seq = -1
    dimmed = true
    clearItems()
  }

  fun clearItems() {
    cursor = null
    boxes.clear()
    arrows.clear()
    ripples.clear()
    paths.clear()
  }

  fun hasActiveAnimations(): Boolean = ripples.isNotEmpty()
  fun hasAnyItems(): Boolean = cursor != null || boxes.isNotEmpty() || arrows.isNotEmpty() || ripples.isNotEmpty() || paths.isNotEmpty()

  fun apply(message: JSONObject, nowMs: Long): Boolean {
    if (!message.has("epoch") || !message.has("seq")) return false
    val msgEpoch = message.optInt("epoch", -1)
    val msgSeq = message.optInt("seq", -1)
    val rawItems = message.optJSONArray("items") ?: return false
    if (msgEpoch < epoch) return false
    if (msgEpoch == epoch && msgSeq <= seq) return false

    epoch = msgEpoch
    seq = msgSeq
    dimmed = false

    var nextCursor: LiveOverlayCursorAndroid? = null
    boxes.clear()
    arrows.clear()
    paths.clear()

    for (i in 0 until rawItems.length()) {
      val item = rawItems.optJSONObject(i) ?: continue
      val kind = item.optString("k")
      val color = LiveOverlayColorAndroid.fromKey(item.optString("c", ""))
      val label = item.optString("label", "").takeIf { it.isNotEmpty() }
      val ttlMs = if (item.has("ttl") && !item.isNull("ttl")) item.optLong("ttl", 1000L).coerceIn(200L, 30_000L) else null
      val id = item.optString("id", kind)

      when (kind) {
        "cursor" -> {
          val cx = item.optDouble("x", Double.NaN)
          val cy = item.optDouble("y", Double.NaN)
          if (cx.isFinite() && cy.isFinite()) {
            nextCursor = LiveOverlayCursorAndroid(
              x = cx.coerceIn(0.0, 1.0),
              y = cy.coerceIn(0.0, 1.0),
              state = item.optString("s", "move"),
              label = label,
            )
          }
        }
        "box" -> {
          val r = item.optJSONArray("r") ?: continue
          if (r.length() == 4) {
            boxes.add(
              LiveOverlayBoxAndroid(
                id = id,
                x = r.optDouble(0, 0.0).coerceIn(0.0, 1.0),
                y = r.optDouble(1, 0.0).coerceIn(0.0, 1.0),
                w = r.optDouble(2, 0.0).coerceIn(0.0, 1.0),
                h = r.optDouble(3, 0.0).coerceIn(0.0, 1.0),
                color = color,
                label = label,
                expiresAtMs = ttlMs?.let { nowMs + it },
              ),
            )
          }
        }
        "arrow" -> {
          val from = item.optJSONArray("from") ?: continue
          val to = item.optJSONArray("to") ?: continue
          if (from.length() == 2 && to.length() == 2) {
            arrows.add(
              LiveOverlayArrowAndroid(
                id = id,
                fromX = from.optDouble(0, 0.0).coerceIn(0.0, 1.0),
                fromY = from.optDouble(1, 0.0).coerceIn(0.0, 1.0),
                toX = to.optDouble(0, 0.0).coerceIn(0.0, 1.0),
                toY = to.optDouble(1, 0.0).coerceIn(0.0, 1.0),
                color = color,
                label = label,
                expiresAtMs = ttlMs?.let { nowMs + it },
              ),
            )
          }
        }
        "ripple" -> {
          val rx = item.optDouble("x", Double.NaN)
          val ry = item.optDouble("y", Double.NaN)
          if (rx.isFinite() && ry.isFinite()) {
            ripples.add(
              LiveOverlayRippleAndroid(
                id = id,
                x = rx.coerceIn(0.0, 1.0),
                y = ry.coerceIn(0.0, 1.0),
                color = color,
                createdAtMs = nowMs,
                durationMs = ttlMs ?: 650L,
              ),
            )
          }
        }
        "path" -> {
          val rawPts = item.optJSONArray("pts") ?: continue
          if (rawPts.length() >= 2) {
            val pts = ArrayList<LiveOverlayPointAndroid>(min(160, rawPts.length()))
            val count = min(160, rawPts.length())
            for (j in 0 until count) {
              val pt = rawPts.optJSONArray(j) ?: continue
              if (pt.length() < 2) continue
              val px = pt.optDouble(0, Double.NaN)
              val py = pt.optDouble(1, Double.NaN)
              if (px.isFinite() && py.isFinite()) {
                pts.add(LiveOverlayPointAndroid(px.coerceIn(0.0, 1.0), py.coerceIn(0.0, 1.0)))
              }
            }
            if (pts.size >= 2) {
              val closed = item.optBoolean("closed", false)
              val fill = item.optBoolean("fill", false)
              val hex = LiveOverlayPathAndroid.validatedHex(item.optString("hex", "").takeIf { it.isNotEmpty() })
              val fillOpacity = if (item.has("fillOpacity") && !item.isNull("fillOpacity")) {
                item.optDouble("fillOpacity", 0.24).takeIf { it.isFinite() }?.toFloat()?.coerceIn(0f, 1f)
              } else {
                null
              }
              val strokeW = item.optDouble("w", 3.0).takeIf { it.isFinite() }?.toFloat()?.coerceIn(1.5f, 16f) ?: 3f
              val pathTtlMs = ttlMs ?: 15_000L
              paths.add(
                LiveOverlayPathAndroid(
                  id = id,
                  points = pts,
                  color = color,
                  hex = hex,
                  closed = closed,
                  fill = fill,
                  fillOpacity = fillOpacity,
                  width = strokeW,
                  label = label,
                  expiresAtMs = if (pathTtlMs > 0L) nowMs + pathTtlMs else null,
                ),
              )
            }
          }
        }
      }
    }

    while (ripples.size > 12) {
      ripples.removeAt(0)
    }
    cursor = nextCursor
    return true
  }

  fun pruneExpired(nowMs: Long): Boolean {
    val before = boxes.size + arrows.size + ripples.size + paths.size
    boxes.removeAll { it.expiresAtMs != null && it.expiresAtMs <= nowMs }
    arrows.removeAll { it.expiresAtMs != null && it.expiresAtMs <= nowMs }
    paths.removeAll { it.expiresAtMs != null && it.expiresAtMs <= nowMs }
    ripples.removeAll { (nowMs - it.createdAtMs) >= it.durationMs }
    return (boxes.size + arrows.size + ripples.size + paths.size) != before
  }
}

/**
 * Full-viewport hardware-accelerated Canvas overlay mounted at `LinkScreenView` index 1
 * (OUTSIDE the zoomed `rendererContainer`, avoiding 8x zoom > 4096 px GPU layer crashes).
 * Driven directly by `PKT_CONTROL` (`live.overlay`) via Choreographer at 60–120 Hz.
 */
internal class LiveOverlayViewAndroid(context: Context) : View(context), Choreographer.FrameCallback {
  private val density = resources.displayMetrics.density.coerceAtLeast(1f)
  private val model = LiveOverlayModelAndroid()
  private val spring = LiveSpring2DAndroid()
  private var choreographerRunning = false
  private var lastFrameNanos = 0L

  // Video projection rect in LinkScreenView pixel coordinates (updated from layoutRendererNow)
  private var videoLeft = 0f
  private var videoTop = 0f
  private var videoW = 0f
  private var videoH = 0f

  private val boxStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeWidth = 2f * density
  }
  private val boxFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val arrowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeWidth = 2.2f * density
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
  }
  private val cursorFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val cursorStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeWidth = 1.5f * density
    color = Color.argb(242, 255, 255, 255)
  }
  private val labelBgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val labelTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.WHITE
    textSize = 11f * density
    isFakeBoldText = true
    textAlign = Paint.Align.CENTER
  }
  private val cursorPath = Path().apply {
    moveTo(0f, 0f)
    lineTo(0f, 18f * density)
    lineTo(5f * density, 13.5f * density)
    lineTo(11.5f * density, 13.5f * density)
    close()
  }
  private val arrowPath = Path()
  private val tempRect = RectF()

  init {
    isClickable = false
    isFocusable = false
    setWillNotDraw(false)
  }

  fun setVideoProjection(left: Float, top: Float, width: Float, height: Float) {
    if (videoLeft == left && videoTop == top && videoW == width && videoH == height) return
    videoLeft = left
    videoTop = top
    videoW = width
    videoH = height
    if (model.hasAnyItems()) invalidate()
  }

  fun setMinimumEpoch(minEpoch: Int) {
    model.setMinimumEpoch(minEpoch)
    if (!model.hasAnyItems()) {
      stopChoreographer()
      invalidate()
    }
  }

  fun optimisticDim() {
    model.optimisticDim()
    stopChoreographer()
    invalidate()
  }

  fun reset() {
    model.clearItems()
    spring.initialized = false
    stopChoreographer()
    invalidate()
  }

  fun applyOverlayMessage(message: JSONObject) {
    val nowMs = SystemClock.elapsedRealtime()
    if (!model.apply(message, nowMs)) return
    val c = model.cursor
    if (c != null) {
      spring.setTarget(c.x, c.y)
    } else {
      spring.initialized = false
    }
    invalidate()
    startChoreographerIfNeeded()
  }

  override fun onDetachedFromWindow() {
    stopChoreographer()
    super.onDetachedFromWindow()
  }

  private fun startChoreographerIfNeeded() {
    if (choreographerRunning) return
    choreographerRunning = true
    lastFrameNanos = System.nanoTime()
    Choreographer.getInstance().postFrameCallback(this)
  }

  private fun stopChoreographer() {
    if (!choreographerRunning) return
    choreographerRunning = false
    Choreographer.getInstance().removeFrameCallback(this)
  }

  override fun doFrame(frameTimeNanos: Long) {
    if (!choreographerRunning) return
    val dtSec = ((frameTimeNanos - lastFrameNanos).coerceAtLeast(0L)) / 1_000_000_000.0
    lastFrameNanos = frameTimeNanos

    val moving = spring.step(dtSec)
    val nowMs = SystemClock.elapsedRealtime()
    model.pruneExpired(nowMs)
    invalidate()

    if (
      moving ||
      model.hasActiveAnimations() ||
      model.boxes.any { it.expiresAtMs != null } ||
      model.arrows.any { it.expiresAtMs != null } ||
      model.paths.any { it.expiresAtMs != null }
    ) {
      Choreographer.getInstance().postFrameCallback(this)
    } else {
      choreographerRunning = false
    }
  }

  /** Semantic colors strictly matching `apps/client/src/theme/brand-colors.json`. */
  private fun resolveColor(token: LiveOverlayColorAndroid): Int {
    val isDark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) != Configuration.UI_MODE_NIGHT_NO
    return when (token) {
      LiveOverlayColorAndroid.ACCENT -> if (isDark) Color.rgb(0x8d, 0x9b, 0xff) else Color.rgb(0x4c, 0x5f, 0xd5)
      LiveOverlayColorAndroid.OK -> if (isDark) Color.rgb(0x4c, 0xc3, 0x8a) else Color.rgb(0x18, 0x7a, 0x4a)
      LiveOverlayColorAndroid.WARN -> if (isDark) Color.rgb(0xff, 0xad, 0x5c) else Color.rgb(0xad, 0x52, 0x00)
      LiveOverlayColorAndroid.DANGER -> if (isDark) Color.rgb(0xff, 0x7b, 0x72) else Color.rgb(0xc8, 0x32, 0x2f)
    }
  }

  private fun withAlpha(color: Int, alpha01: Float): Int {
    val a = (alpha01.coerceIn(0f, 1f) * 255f).toInt()
    return Color.argb(a, Color.red(color), Color.green(color), Color.blue(color))
  }

  private fun projX(nx: Double): Float {
    val w = if (videoW > 1f) videoW else width.toFloat()
    val l = if (videoW > 1f) videoLeft else 0f
    return l + (nx * w).toFloat()
  }

  private fun projY(ny: Double): Float {
    val h = if (videoH > 1f) videoH else height.toFloat()
    val t = if (videoH > 1f) videoTop else 0f
    return t + (ny * h).toFloat()
  }

  override fun onDraw(canvas: Canvas) {
    if (!model.hasAnyItems()) return
    val baseW = if (videoW > 1f) videoW else width.toFloat()
    val baseH = if (videoH > 1f) videoH else height.toFloat()
    val baseL = if (videoW > 1f) videoLeft else 0f
    val baseT = if (videoH > 1f) videoTop else 0f
    val nowMs = SystemClock.elapsedRealtime()
    val radius = 8f * density

    for (box in model.boxes) {
      val color = resolveColor(box.color)
      tempRect.set(
        baseL + (box.x * baseW).toFloat(),
        baseT + (box.y * baseH).toFloat(),
        baseL + ((box.x + box.w) * baseW).toFloat().coerceAtLeast((box.x * baseW).toFloat() + 2f),
        baseT + ((box.y + box.h) * baseH).toFloat().coerceAtLeast((box.y * baseH).toFloat() + 2f),
      )
      boxFillPaint.color = withAlpha(color, 0.12f)
      boxStrokePaint.color = withAlpha(color, 0.92f)
      canvas.drawRoundRect(tempRect, radius, radius, boxFillPaint)
      canvas.drawRoundRect(tempRect, radius, radius, boxStrokePaint)
      box.label?.let { drawLabel(canvas, it, tempRect.left, max(16f * density, tempRect.top - 10f * density), color, alignLeft = true) }
    }

    for (arrow in model.arrows) {
      val color = resolveColor(arrow.color)
      val x1 = projX(arrow.fromX)
      val y1 = projY(arrow.fromY)
      val x2 = projX(arrow.toX)
      val y2 = projY(arrow.toY)
      val angle = atan2((y2 - y1).toDouble(), (x2 - x1).toDouble())
      val head = 10f * density
      arrowPath.reset()
      arrowPath.moveTo(x1, y1)
      arrowPath.lineTo(x2, y2)
      arrowPath.moveTo(x2 - head * cos(angle - Math.PI / 6).toFloat(), y2 - head * sin(angle - Math.PI / 6).toFloat())
      arrowPath.lineTo(x2, y2)
      arrowPath.lineTo(x2 - head * cos(angle + Math.PI / 6).toFloat(), y2 - head * sin(angle + Math.PI / 6).toFloat())
      arrowPaint.color = withAlpha(color, 0.95f)
      canvas.drawPath(arrowPath, arrowPaint)
      arrow.label?.let { drawLabel(canvas, it, (x1 + x2) * 0.5f, (y1 + y2) * 0.5f - 14f * density, color, alignLeft = false) }
    }

    for (stroke in model.paths) {
      if (stroke.points.size < 2) continue
      val color = stroke.hex?.let { runCatching { Color.parseColor(it) }.getOrNull() } ?: resolveColor(stroke.color)
      val firstX = projX(stroke.points[0].x)
      val firstY = projY(stroke.points[0].y)
      arrowPath.reset()
      arrowPath.moveTo(firstX, firstY)
      for (idx in 1 until stroke.points.size) {
        arrowPath.lineTo(projX(stroke.points[idx].x), projY(stroke.points[idx].y))
      }
      if (stroke.closed) arrowPath.close()
      if (stroke.fill && stroke.closed) {
        boxFillPaint.color = withAlpha(color, stroke.fillOpacity ?: 0.24f)
        canvas.drawPath(arrowPath, boxFillPaint)
      }
      arrowPaint.color = withAlpha(color, 0.95f)
      arrowPaint.strokeWidth = stroke.width * density
      canvas.drawPath(arrowPath, arrowPaint)
      arrowPaint.strokeWidth = 2.2f * density
      stroke.label?.let { drawLabel(canvas, it, firstX, max(16f * density, firstY - 10f * density), color, alignLeft = true) }
    }

    for (ripple in model.ripples) {
      val t = ((nowMs - ripple.createdAtMs).toDouble() / max(50L, ripple.durationMs).toDouble()).coerceIn(0.0, 1.0)
      val eased = 1.0 - (1.0 - t).pow(3.0)
      val r = (8f + 34f * eased.toFloat()) * density
      val rx = projX(ripple.x)
      val ry = projY(ripple.y)
      val color = resolveColor(ripple.color)
      boxFillPaint.color = withAlpha(color, (0.22 * (1.0 - t)).toFloat())
      boxStrokePaint.color = withAlpha(color, (0.9 * (1.0 - t)).toFloat())
      canvas.drawCircle(rx, ry, r, boxFillPaint)
      canvas.drawCircle(rx, ry, r, boxStrokePaint)
    }

    val cur = model.cursor
    if (cur != null && spring.initialized) {
      val cx = projX(spring.x)
      val cy = projY(spring.y)
      val color = resolveColor(if (cur.state == "click") LiveOverlayColorAndroid.WARN else LiveOverlayColorAndroid.ACCENT)
      boxFillPaint.color = withAlpha(color, if (cur.state == "think") 0.34f else 0.22f)
      canvas.drawCircle(cx, cy, 16f * density, boxFillPaint)

      canvas.save()
      canvas.translate(cx, cy)
      cursorFillPaint.color = color
      canvas.drawPath(cursorPath, cursorFillPaint)
      canvas.drawPath(cursorPath, cursorStrokePaint)
      canvas.restore()

      cur.label?.let { drawLabel(canvas, it, cx + 12f * density, cy + 18f * density, color, alignLeft = true) }
    }
  }

  private fun drawLabel(canvas: Canvas, text: String, x: Float, y: Float, color: Int, alignLeft: Boolean) {
    val textW = labelTextPaint.measureText(text)
    val padX = 7f * density
    val padY = 4f * density
    val halfH = (labelTextPaint.textSize * 0.5f) + padY
    val w = textW + padX * 2f
    val left = if (alignLeft) x else x - w * 0.5f
    val right = left + w
    tempRect.set(left, y - halfH, right, y + halfH)
    labelBgPaint.color = withAlpha(color, 0.92f)
    canvas.drawRoundRect(tempRect, halfH, halfH, labelBgPaint)
    val baseline = y - ((labelTextPaint.descent() + labelTextPaint.ascent()) * 0.5f)
    canvas.drawText(text, left + w * 0.5f, baseline, labelTextPaint)
  }
}
