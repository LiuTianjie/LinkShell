package expo.modules.linkterminal

import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.Typeface
import android.os.Build
import android.provider.Settings
import android.text.InputType
import android.view.ActionMode
import android.view.Choreographer
import android.view.GestureDetector
import android.view.HapticFeedbackConstants
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.OverScroller
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Ghostty terminal grid rendered through hardware display lists.
 *
 * Owns a libghostty-vt session via [GhosttyVt]. PTY output is fed in with
 * [write]; user input (IME text, key escape sequences, VT query responses)
 * comes back through [onInputBytes]. Rendering pulls flattened dirty-row
 * snapshots from JNI once per Choreographer frame and records dirty rows.
 * [onDraw] reuses those GPU commands and overlays images, selection and IME text.
 */
internal class GhosttyTerminalView(context: Context) : View(context) {
  var onFontSizeChanged: ((Float) -> Unit)? = null
  var onInputBytes: ((ByteArray) -> Unit)? = null
  var onGridResize: ((cols: Int, rows: Int) -> Unit)? = null
  var onBell: (() -> Unit)? = null
  var onTitleChange: ((title: String) -> Unit)? = null
  var onDirectoryChange: ((path: String) -> Unit)? = null

  private val pressedSticky = mutableMapOf<Int, Int>()

  private var handle: Long = GhosttyVt.nativeCreate(INITIAL_COLS, INITIAL_ROWS, MAX_SCROLLBACK)
  private var finished = false

  // ── Cell metrics ──
  private var fontSizeDp = FONT_SIZE_DP
  // OEM monospace substitutions and synthetic weights produce inconsistent cell shapes.
  private val textPaint = newTextPaint(terminalTypeface("Regular"))
  private val boldPaint = newTextPaint(terminalTypeface("Bold"))
  private val italicPaint = newTextPaint(terminalTypeface("Italic"))
  private val boldItalicPaint = newTextPaint(terminalTypeface("BoldItalic"))

  // Nerd Font private-use glyphs (powerline, devicons, …) are absent from the
  // system fallback chain; route those cells to the bundled symbols-only font.
  private val symbolsPaint: Paint? = try {
    newTextPaint(Typeface.createFromAsset(context.assets, SYMBOLS_FONT_ASSET))
  } catch (e: RuntimeException) {
    null
  }
  private val fillPaint = Paint()
  private val cursorPaint = Paint()
  private var cellWidth = textPaint.measureText("M")
  private var cellHeight = ceil(
    textPaint.fontMetrics.descent - textPaint.fontMetrics.ascent
  ).toInt()
  private var baseline = -textPaint.fontMetrics.ascent
  private var lastDensity = resources.displayMetrics.density
  private var underlineThickness = max(1f, lastDensity)

  // ── Grid state ──
  private var cols = INITIAL_COLS
  private var rows = INITIAL_ROWS
  private var allocatedCols = 0
  private var allocatedRows = 0
  private var layers = mutableListOf<RecordedRow>()
  private val graphics = TerminalGraphics()
  var restoring = false
  var ctrlArmed = false
  var onCtrlChanged: ((Boolean) -> Unit)? = null
  var onImportUri: ((android.net.Uri, (() -> Unit)?) -> Unit)? = null
  private var replaySize: Pair<Int, Int>? = null
  private var snapshotBuf: ByteBuffer? = null
  private var rowChars = CharArray(0)
  private var cellFg = IntArray(0)
  private var cellBg = IntArray(0)
  private var cellTextOff = IntArray(0)
  private var cellTextLen = IntArray(0)
  private var cellFlags = IntArray(0)
  private var rowSelStart = IntArray(0)
  private var rowSelEnd = IntArray(0)
  private var rowSelEndWide = BooleanArray(0)

  // ── Selection state ──
  private var selectionMode = false
  private var actionMode: ActionMode? = null
  private var draggingHandle = HANDLE_NONE
  private var dragAnchorCol = 0
  private var dragAnchorRow = 0
  private var dragBiasRows = 0
  private var lastPressCol = 0
  private var lastPressRow = 0
  private val handlePaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private var handleRadius = HANDLE_RADIUS_DP * lastDensity
  private val magnifier =
    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
      android.widget.Magnifier(this)
    } else {
      null
    }

  private var defaultBg = 0xFF000000.toInt()
  private var defaultFg = 0xFFFFFFFF.toInt()
  // Themed selection colors; when unset, selected cells keep the classic
  // fg/bg swap. Cursor color rides the snapshot header (0 = unconfigured).
  private var selectionBg: Int? = null
  private var selectionFg: Int? = null
  private var cursorColor = 0
  private var cursorX = -1
  private var cursorY = -1
  private var cursorStyle = CURSOR_STYLE_BLOCK
  private var cursorVisible = false
  private var cursorBlinks = false

  // Cursor blinking only reuses cached display lists; glyphs are not rasterized again.
  private var blinkPhaseOn = true
  private var blinkScheduled = false
  private val blinkRunnable = object : Runnable {
    override fun run() {
      if (!blinkScheduled) return
      blinkPhaseOn = !blinkPhaseOn
      invalidate()
      postDelayed(this, BLINK_INTERVAL_MS)
    }
  }

  private var composition = ""
  private val synchronizedFrame = Runnable { scheduleFrame() }
  private var framePending = false
  private val frameCallback = Choreographer.FrameCallback {
    framePending = false
    renderFrame()
  }

  private var scrollAccum = 0f
  private var mouseScrollAccum = 0f
  private var scrollX = 0f
  private var scrollY = 0f
  private var verticalDrag: Boolean? = null
  private var stoppedFling = false
  private var dragProgram = false
  private var dragMouse = false
  private var lastWheelTime = 0L
  private var wheelPosted = false
  private val wheelFrame = Runnable {
    wheelPosted = false
    if (handle == 0L || !dragMouse || !GhosttyVt.nativeMouseCaptured(handle) || verticalDrag != true) {
      stopCapturedWheel()
    } else {
      drainCapturedWheel()
    }
  }
  private var touchDisallowedIntercept = false
  private var scrollingProgram = false

  private fun disallowParentIntercept() {
    if (!touchDisallowedIntercept) {
      touchDisallowedIntercept = true
      parent?.requestDisallowInterceptTouchEvent(true)
    }
  }

  // ── Scrollback state ──
  private val scroller = OverScroller(context)
  private var flingLastY = 0
  private fun stopCapturedWheel() {
    if (wheelPosted) removeCallbacks(wheelFrame)
    wheelPosted = false
    lastWheelTime = 0L
    mouseScrollAccum = 0f
  }

  // Match UIKit: report the first half-row immediately, then require
  // three quarters of a row to reverse. Keep coalesced steps bounded and
  // spread them across frames instead of accelerating the remote program.
  private fun drainCapturedWheel() {
    if (restoring || finished || cellHeight <= 0) {
      stopCapturedWheel()
      return
    }
    val travel = mouseScrollAccum
    if (abs(travel) < cellHeight * (if (lastWheelTime == 0L) 0.5f else 0.75f)) return
    val now = android.os.SystemClock.uptimeMillis()
    // The animation callback can land in the same frame as the MOVE.
    if (now - lastWheelTime >= 6L) {
      lastWheelTime = now
      val step = if (travel > 0) 1 else -1
      mouseScrollAccum = (travel - step * cellHeight).coerceIn(-6f * cellHeight, 6f * cellHeight)
      GhosttyVt.nativeMouseScroll(handle, step, scrollX, scrollY)?.let { onInputBytes?.invoke(it) }
    }
    if (abs(mouseScrollAccum) >= cellHeight * 0.75f && dragMouse && verticalDrag == true) {
      wheelPosted = true
      postOnAnimation(wheelFrame)
    }
  }

  internal fun scrollByPixels(delta: Float, immediateRender: Boolean = false): Boolean {
    if (handle == 0L) return false
    val captured = GhosttyVt.nativeProgramHandlesScroll(handle)
    if (captured != scrollingProgram) {
      scrollAccum = 0f
      stopCapturedWheel()
      scrollingProgram = captured
      if (!scroller.isFinished) {
        scroller.abortAnimation()
        removeCallbacks(flingRunnable)
      }
    }
    if (captured) {
      if (GhosttyVt.nativeMouseCaptured(handle)) {
        if (wheelPosted && delta * mouseScrollAccum < 0f) stopCapturedWheel()
        mouseScrollAccum += delta
        if (!wheelPosted) drainCapturedWheel()
      } else {
        // Alternate scroll maps to cursor keys. Only send complete rows.
        mouseScrollAccum += delta
        val whole = (mouseScrollAccum / cellHeight).toInt()
        mouseScrollAccum -= whole * cellHeight
        if (whole != 0 && !restoring && !finished) {
          GhosttyVt.nativeMouseScroll(handle, whole, scrollX, scrollY)?.let { onInputBytes?.invoke(it) }
        }
      }
      return true
    }
    val before = GhosttyVt.nativeScrollbar(handle) ?: return false
    if (before[0] <= before[2]) {
      scrollAccum = 0f
      return false
    }
    scrollAccum += delta
    // Keep the fractional part below the first visible row. Even the
    // first pixel up must leave the live bottom before more output arrives.
    val whole = floor(scrollAccum / cellHeight).toInt()
    if (whole != 0) GhosttyVt.nativeScroll(handle, whole)
    val after = if (whole == 0) before else GhosttyVt.nativeScrollbar(handle) ?: return false
    val movedRows = after[1] - before[1]
    scrollAccum -= movedRows * cellHeight
    val hitTop = after[1] == 0L && scrollAccum < 0f
    val hitBottom = after[1] + after[2] >= after[0] && scrollAccum > 0f
    if (hitTop || hitBottom) scrollAccum = 0f
    markScrollActivity()
    if (whole != 0) {
      if (immediateRender) {
        if (framePending) {
          Choreographer.getInstance().removeFrameCallback(frameCallback)
          framePending = false
        }
        renderFrame()
      } else {
        scheduleFrame()
      }
    } else {
      invalidate()
    }
    return !(hitTop || hitBottom) || movedRows != 0L
  }
  private var scrollbarTotal = 0L
  private var scrollbarOffset = 0L
  private var scrollbarLen = 0L
  private var lastScrollActivityAt = 0L
  private val scrollbarFadeRunnable = Runnable {
    resetScrollRate()
    invalidate()
  }
  private val scrollbarPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val jumpChipPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val jumpChipArrow = Path()
  private val flingRunnable = object : Runnable {
    override fun run() {
      if (handle == 0L ||
        GhosttyVt.nativeProgramHandlesScroll(handle) ||
        !scroller.computeScrollOffset()
      ) {
        scroller.abortAnimation()
        return
      }
      val y = scroller.currY
      val dy = (y - flingLastY).toFloat()
      flingLastY = y
      if (dy != 0f && !scrollByPixels(dy, immediateRender = true)) {
        scroller.abortAnimation()
        return
      }
      postOnAnimation(this)
    }
  }

  private val gestureDetector = GestureDetector(
    context,
    object : GestureDetector.SimpleOnGestureListener() {
      override fun onDown(e: MotionEvent) = true

      override fun onSingleTapUp(e: MotionEvent): Boolean {
        // Touching a moving transcript brakes it without opening the IME.
        if (stoppedFling || verticalDrag != null || scaleDetector.isInProgress || handle == 0L) return true
        if (scrollbarTotal > 0 && scrollbarOffset + scrollbarLen < scrollbarTotal) {
          val (cx, cy) = jumpChipCenter()
          val slop = JUMP_CHIP_RADIUS_DP * 1.5f * resources.displayMetrics.density
          if (hypot(e.x - cx, e.y - cy) <= slop) {
            GhosttyVt.nativeScrollToBottom(handle)
            scrollAccum = 0f
            scheduleFrame()
            return true
          }
        }
        if (selectionMode || actionMode != null) {
          clearSelection()
          return true
        }
        if (restoring || finished || dragMouse != GhosttyVt.nativeMouseCaptured(handle)) return true
        if (dragMouse) {
          val prompt = GhosttyVt.nativeHitsPrompt(handle, (e.y / cellHeight).toInt())
          GhosttyVt.nativeMouseTap(handle, e.x, e.y)?.let { onInputBytes?.invoke(it) }
          if (!prompt) return true
        }
        requestFocus()
        context.getSystemService(InputMethodManager::class.java)
          ?.showSoftInput(this@GhosttyTerminalView, 0)
        return true
      }

      override fun onLongPress(e: MotionEvent) {
        if (handle == 0L || finished || scaleDetector.isInProgress) return
        lastPressCol = (e.x / cellWidth).toInt().coerceIn(0, cols - 1)
        lastPressRow = ((e.y + scrollAccum) / cellHeight).toInt().coerceIn(0, rows - 1)
        performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        selectionMode = GhosttyVt.nativeSelectWord(handle, lastPressCol, lastPressRow)
        scheduleFrame()
        if (selectionMode) {
          // Keep dragging without lifting: extend from the pressed cell.
          draggingHandle = HANDLE_END
          dragAnchorCol = lastPressCol
          dragAnchorRow = lastPressRow
          dragBiasRows = 0
        } else {
          // Even without a word under the finger, offer Paste / Select all.
          startTerminalActionMode()
        }
      }

      override fun onScroll(
        e1: MotionEvent?,
        e2: MotionEvent,
        distanceX: Float,
        distanceY: Float
      ): Boolean {
        if (handle == 0L || scaleDetector.isInProgress) return false
        if (verticalDrag == null) {
          verticalDrag = kotlin.math.abs(distanceY) >= kotlin.math.abs(distanceX)
          if (verticalDrag == true) disallowParentIntercept()
        }
        // Hold the original pane and input mode throughout the gesture.
        // A horizontal back swipe or a TUI exiting must never type arrows.
        if (verticalDrag != true || GhosttyVt.nativeProgramHandlesScroll(handle) != dragProgram ||
          GhosttyVt.nativeMouseCaptured(handle) != dragMouse) {
          stopCapturedWheel()
          verticalDrag = false
          return false
        }
        // Coalesce high-frequency MOVE snapshots with output at vsync.
        scrollByPixels(distanceY)
        return true
      }

      override fun onFling(
        e1: MotionEvent?,
        e2: MotionEvent,
        velocityX: Float,
        velocityY: Float
      ): Boolean {
        if (handle == 0L || scaleDetector.isInProgress) return false
        // Inertia is local only. A remote fling can keep scrolling a TUI
        // after release, or become arrow keys when its mouse mode changes.
        if (verticalDrag != true || dragProgram || GhosttyVt.nativeProgramHandlesScroll(handle)) return false
        val bar = GhosttyVt.nativeScrollbar(handle) ?: return false
        if (bar[0] <= bar[2]) return false
        scrollingProgram = false
        // Cancel any prior fling runnable before posting a new one so two loops never stack.
        scroller.abortAnimation()
        removeCallbacks(flingRunnable)
        // Finger up (negative velocity) scrolls content down: invert.
        flingLastY = 0
        scroller.fling(0, 0, 0, -velocityY.toInt(), 0, 0, -Int.MAX_VALUE, Int.MAX_VALUE)
        postOnAnimation(flingRunnable)
        return true
      }
    }
  )

  // Mirrors the iOS pinch-zoom: every 0.1 of accumulated scale steps the
  // font size by ±1dp through the same path as the fontSize prop.
  private var pinchScale = 1f
  private var pinchLastScale = 1f
  private val scaleDetector = ScaleGestureDetector(
    context,
    object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
      override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
        pinchScale = 1f
        pinchLastScale = 1f
        return true
      }

      override fun onScale(detector: ScaleGestureDetector): Boolean {
        pinchScale *= detector.scaleFactor
        val steps = ((pinchScale - pinchLastScale) / PINCH_SCALE_STEP).toInt()
        if (steps != 0) {
          pinchLastScale += steps * PINCH_SCALE_STEP
          setFontSize(fontSizeDp + steps)
        }
        return true
      }
    }
  )

  init {
    isFocusable = true
    isFocusableInTouchMode = true
    // Consumers can override via the standard accessibilityLabel view prop.
    contentDescription = "Terminal"
  }

  private fun terminalTypeface(style: String): Typeface {
    return try {
      Typeface.createFromAsset(context.assets, "fonts/JetBrainsMonoNL-$style.ttf")
    } catch (_: RuntimeException) {
      val fallbackStyle = when (style) {
        "Bold" -> Typeface.BOLD
        "Italic" -> Typeface.ITALIC
        "BoldItalic" -> Typeface.BOLD_ITALIC
        else -> Typeface.NORMAL
      }
      Typeface.create(Typeface.MONOSPACE, fallbackStyle)
    }
  }

  private fun newTextPaint(typeface: Typeface) = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
    this.typeface = typeface
    textSize = fontSizeDp * resources.displayMetrics.density
  }

  private fun updateFontMetrics() {
    val density = resources.displayMetrics.density
    lastDensity = density
    val px = fontSizeDp * density
    for (paint in arrayOf(textPaint, boldPaint, italicPaint, boldItalicPaint, symbolsPaint)) {
      paint?.textSize = px
    }
    cellWidth = textPaint.measureText("M")
    cellHeight = ceil(textPaint.fontMetrics.descent - textPaint.fontMetrics.ascent).toInt()
    baseline = -textPaint.fontMetrics.ascent
    underlineThickness = max(1f, density)
    handleRadius = HANDLE_RADIUS_DP * density
  }

  /**
   * Base font size in dp (default 9, clamped to 6–32 like iOS); pinch-to-zoom
   * steps from the current value. Content reflows in place — libghostty-vt
   * owns the grid state, so no output is lost.
   */
  fun setFontSize(dp: Float) {
    val clamped = dp.coerceIn(MIN_FONT_SIZE_DP, MAX_FONT_SIZE_DP)
    if (clamped == fontSizeDp) return
    fontSizeDp = clamped
    onFontSizeChanged?.invoke(clamped)
    updateFontMetrics()
    // Cell geometry moved under any active selection handles.
    if (selectionMode || actionMode != null) clearSelection()
    updateGridGeometry(force = true)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    val density = resources.displayMetrics.density
    if (density != lastDensity) {
      updateFontMetrics()
      if (selectionMode || actionMode != null) clearSelection()
      updateGridGeometry(force = true)
    }
  }

  /**
   * Apply theme colors. Foreground/background/cursor/palette go into the
   * terminal itself (so OSC 4/10/11/12 queries and resets stay truthful);
   * selection colors are a renderer concern and stay here. Null fields
   * clear back to the defaults.
   */
  fun setTheme(
    foreground: String?,
    background: String?,
    cursorColor: String?,
    selectionBackground: String?,
    selectionForeground: String?,
    palette: Array<String?>?
  ) {
    if (handle == 0L) return
    layers.forEach { it.invalidate() }
    selectionBg = selectionBackground
      ?.let { GhosttyVt.nativeParseColor(it) }
      ?.takeIf { it != 0 }
    selectionFg = selectionForeground
      ?.let { GhosttyVt.nativeParseColor(it) }
      ?.takeIf { it != 0 }
    GhosttyVt.nativeSetTheme(handle, foreground, background, cursorColor, palette)
    scheduleFrame()
  }

  // ── Session I/O ──

  /** Feed PTY output into the grid. */
  fun write(data: ByteArray) {
    if (handle == 0L) return
    val response = GhosttyVt.nativeWrite(handle, data)
    if (response != null && response.isNotEmpty() && !finished && !restoring) {
      onInputBytes?.invoke(response)
    }
    drainTerminalEvents()
    holdBlinkSolid()
    scheduleFrame()
  }

  private fun drainTerminalEvents() {
    val flags = GhosttyVt.nativeTakeEventFlags(handle)
    if (flags == 0) return
    if (flags and GhosttyVt.EVENT_BELL != 0) onBell?.invoke()
    if (flags and GhosttyVt.EVENT_TITLE != 0) {
      onTitleChange?.invoke(GhosttyVt.nativeGetTitle(handle)?.toString(Charsets.UTF_8).orEmpty())
    }
    if (flags and GhosttyVt.EVENT_PWD != 0) {
      onDirectoryChange?.invoke(GhosttyVt.nativeGetPwd(handle)?.toString(Charsets.UTF_8).orEmpty())
    }
  }

  /** Mark the underlying PTY as exited: stop forwarding input. */
  fun finish(@Suppress("UNUSED_PARAMETER") exitCode: Int) {
    finished = true
  }

  fun destroy() {
    stopCapturedWheel()
    removeCallbacks(synchronizedFrame)
    graphics.clear()
    if (framePending) {
      Choreographer.getInstance().removeFrameCallback(frameCallback)
      framePending = false
    }
    blinkScheduled = false
    removeCallbacks(blinkRunnable)
    removeCallbacks(scrollbarFadeRunnable)
    resetScrollRate()
    scroller.abortAnimation()
    removeCallbacks(flingRunnable)
    actionMode?.finish()
    if (handle != 0L) {
      GhosttyVt.nativeFree(handle)
      handle = 0
    }
  }

  private fun sendBytes(bytes: ByteArray) {
    if (!finished && !restoring && bytes.isNotEmpty()) {
      if (selectionMode) clearSelection()
      scroller.abortAnimation()
      removeCallbacks(flingRunnable)
      // Typing while scrolled into history jumps back to the live view.
      if (handle != 0L && (scrollAccum != 0f || scrollbarOffset + scrollbarLen < scrollbarTotal)) {
        GhosttyVt.nativeScrollToBottom(handle)
        scrollAccum = 0f
        scheduleFrame()
      }
      holdBlinkSolid()
      onInputBytes?.invoke(bytes)
    }
  }

  private fun resetScrollRate() {
    if (Build.VERSION.SDK_INT >= 35) requestedFrameRate = REQUESTED_FRAME_RATE_CATEGORY_DEFAULT
  }

  private fun markScrollActivity() {
    // Request a high refresh rate only while manipulating local history.
    if (Build.VERSION.SDK_INT >= 35) requestedFrameRate = REQUESTED_FRAME_RATE_CATEGORY_HIGH
    lastScrollActivityAt = android.os.SystemClock.uptimeMillis()
    removeCallbacks(scrollbarFadeRunnable)
    postDelayed(scrollbarFadeRunnable, SCROLLBAR_FADE_START_MS + 16L)
  }

  private fun sendText(text: CharSequence) {
    if (text.isEmpty()) return
    if (text.length == 1 && text[0].code in 32..126) {
      key(text.toString(), text[0].isUpperCase(), false, false)
    } else {
      // An IME commit is text, not a fabricated sequence of physical keys.
      sendBytes(text.toString().toByteArray(Charsets.UTF_8))
    }
  }

  fun toggleCtrl() { ctrlArmed = !ctrlArmed; onCtrlChanged?.invoke(ctrlArmed) }
  fun key(name: String, shift: Boolean, ctrl: Boolean, alt: Boolean) {
    val named = mapOf("enter" to KeyEvent.KEYCODE_ENTER, "escape" to KeyEvent.KEYCODE_ESCAPE,
      "tab" to KeyEvent.KEYCODE_TAB, "backspace" to KeyEvent.KEYCODE_DEL,
      "up" to KeyEvent.KEYCODE_DPAD_UP, "down" to KeyEvent.KEYCODE_DPAD_DOWN,
      "left" to KeyEvent.KEYCODE_DPAD_LEFT, "right" to KeyEvent.KEYCODE_DPAD_RIGHT,
      "home" to KeyEvent.KEYCODE_MOVE_HOME, "end" to KeyEvent.KEYCODE_MOVE_END,
      "pageUp" to KeyEvent.KEYCODE_PAGE_UP, "pageDown" to KeyEvent.KEYCODE_PAGE_DOWN)
    val char = name.singleOrNull()
    val shifted = mapOf('!' to '1', '@' to '2', '#' to '3', '$' to '4', '%' to '5', '^' to '6', '&' to '7', '*' to '8', '(' to '9', ')' to '0', '{' to '[', '}' to ']', '<' to ',', '>' to '.', '~' to '`', '|' to '\\', '?' to '/', '_' to '-', '+' to '=', ':' to ';', '"' to '\'')
    val unshiftedChar = char?.let { shifted[it] ?: it }
    val code = named[name] ?: unshiftedChar?.let { charToKeyCode(it) } ?: return
    val meta = (if (shift || shifted.containsKey(char)) KeyEvent.META_SHIFT_ON else 0) or
      (if (ctrl || ctrlArmed) KeyEvent.META_CTRL_ON else 0) or (if (alt) KeyEvent.META_ALT_ON else 0)
    ctrlArmed = false; onCtrlChanged?.invoke(false)
    for (action in intArrayOf(1, 0)) GhosttyVt.nativeEncodeKey(handle, code, action, meta,
      unshiftedChar?.lowercaseChar()?.code ?: 0, if (action == 1 && char != null) name.toByteArray(Charsets.UTF_8) else null)?.let { sendBytes(it) }
  }
  fun paste(text: String) { sendPaste(text.toByteArray(Charsets.UTF_8)) }
  fun beginReplay(reset: Boolean) { restoring = true; if (reset) { graphics.clear(); write("\u001bc\u001b[3J".toByteArray()) } }
  fun replay(data: String, columns: Int, lines: Int) {
    if (handle == 0L) return
    val safeCols = columns.coerceIn(1, 4096)
    val safeRows = lines.coerceIn(1, 4096)
    replaySize = safeCols to safeRows
    GhosttyVt.nativeResize(handle, safeCols, safeRows, max(1, cellWidth.roundToInt()), max(1, cellHeight))
    write(data.toByteArray(Charsets.UTF_8))
  }
  fun endReplay() { replaySize = null; restoring = false; updateGridGeometry(true) }

  /** Paste the clipboard, same confirmation flow as the selection menu. */
  fun requestPaste() = pasteFromClipboard()

  private fun charToKeyCode(char: Char): Int {
    val lower = char.lowercaseChar()
    return when (lower) {
      in 'a'..'z' -> KeyEvent.KEYCODE_A + (lower - 'a')
      in '0'..'9' -> KeyEvent.KEYCODE_0 + (lower - '0')
      ' ' -> KeyEvent.KEYCODE_SPACE
      '[' -> KeyEvent.KEYCODE_LEFT_BRACKET
      ']' -> KeyEvent.KEYCODE_RIGHT_BRACKET
      '-' -> KeyEvent.KEYCODE_MINUS
      '=' -> KeyEvent.KEYCODE_EQUALS
      '\\' -> KeyEvent.KEYCODE_BACKSLASH
      '/' -> KeyEvent.KEYCODE_SLASH
      '.' -> KeyEvent.KEYCODE_PERIOD
      ',' -> KeyEvent.KEYCODE_COMMA
      ';' -> KeyEvent.KEYCODE_SEMICOLON
      '\'' -> KeyEvent.KEYCODE_APOSTROPHE
      '`' -> KeyEvent.KEYCODE_GRAVE
      else -> KeyEvent.KEYCODE_UNKNOWN
    }
  }

  // ── Layout / resize ──

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    val densityChanged = resources.displayMetrics.density != lastDensity
    if (densityChanged) {
      updateFontMetrics()
      if (selectionMode || actionMode != null) clearSelection()
    }
    updateGridGeometry(force = densityChanged)
  }

  private fun updateGridGeometry(force: Boolean) {
    if (width <= 0 || height <= 0 || handle == 0L || restoring) return
    val newCols = max(2, floor(width / cellWidth).toInt())
    val newRows = max(2, height / cellHeight)
    val oldCols = cols
    val changed = newCols != cols || newRows != rows
    val beforeBar = if (changed) GhosttyVt.nativeScrollbar(handle) else null
    val wasScrolledUp = beforeBar != null &&
      beforeBar[0] > beforeBar[2] &&
      beforeBar[1] + beforeBar[2] < beforeBar[0]
    val anchoredBottomRow = if (wasScrolledUp) beforeBar[1] + beforeBar[2] else -1L
    cols = newCols
    rows = newRows
    if (changed || force || layers.isEmpty()) {
      scroller.abortAnimation()
      removeCallbacks(flingRunnable)
      GhosttyVt.nativeResize(handle, cols, rows, cellWidth.roundToInt(), cellHeight)
      if (wasScrolledUp && newCols == oldCols && anchoredBottomRow >= 0L) {
        // Keyboard open/close height change while reading history: keep the bottom-most visible history row anchored above the keyboard.
        GhosttyVt.nativeScrollToRow(handle, (anchoredBottomRow - newRows).coerceAtLeast(0L))
      } else if (!wasScrolledUp) {
        scrollAccum = 0f
      }
      allocateGridBuffers(force = force)
      onGridResize?.invoke(cols, rows)
    }
    scheduleFrame()
  }

  private fun allocateGridBuffers(force: Boolean = false) {
    if (!force &&
      layers.isNotEmpty() &&
      cols <= allocatedCols &&
      rows <= allocatedRows
    ) {
      // Clear overscan boundary layers so a shrunk viewport never exposes a stale pre-resize row during sub-row scroll.
      layers.forEach { it.invalidate() }
      layers[0].clear()
      layers[rows + 1].clear()
      for (r in 0 until rows) {
        rowSelStart[r] = -1
        rowSelEnd[r] = -1
        rowSelEndWide[r] = false
      }
      return
    }
    val capCols = if (force) cols else max(cols, allocatedCols)
    val capRows = if (force) rows else max(rows, allocatedRows)
    allocatedCols = capCols
    allocatedRows = capRows
    val widthPx = max(1, ceil(capCols * cellWidth).toInt())
    layers = MutableList(capRows + 2) { RecordedRow(widthPx, cellHeight) }
    val capacity = HEADER_BYTES +
      (capRows + 2) * (ROW_HEADER_BYTES + capCols * CELL_RECORD_BYTES + capCols * MAX_CELL_TEXT_UNITS * 2 + 4)
    snapshotBuf = ByteBuffer.allocateDirect(capacity).order(ByteOrder.LITTLE_ENDIAN)
    rowChars = CharArray(capCols * MAX_CELL_TEXT_UNITS)
    cellFg = IntArray(capCols)
    cellBg = IntArray(capCols)
    cellTextOff = IntArray(capCols)
    cellTextLen = IntArray(capCols)
    cellFlags = IntArray(capCols)
    rowSelStart = IntArray(capRows) { -1 }
    rowSelEnd = IntArray(capRows) { -1 }
    rowSelEndWide = BooleanArray(capRows)
  }

  // ── Rendering ──

  private fun scheduleFrame() {
    if (framePending || !isAttachedToWindow || windowVisibility != VISIBLE) return
    framePending = true
    Choreographer.getInstance().postFrameCallback(frameCallback)
  }

  private fun renderFrame() {
    val buf = snapshotBuf ?: return
    if (restoring || layers.isEmpty()) return
    if (handle == 0L) return

    var activeBuf = buf
    var rowCount = GhosttyVt.nativeSnapshot(handle, activeBuf)
    if (rowCount == -3) {
      val nextCap = minOf(activeBuf.capacity() * 2, MAX_SNAPSHOT_BUF_BYTES)
      if (nextCap > activeBuf.capacity()) {
        activeBuf = ByteBuffer.allocateDirect(nextCap).order(ByteOrder.LITTLE_ENDIAN)
        snapshotBuf = activeBuf
        rowCount = GhosttyVt.nativeSnapshot(handle, activeBuf)
      }
    }
    if (rowCount == -2) { removeCallbacks(synchronizedFrame); postDelayed(synchronizedFrame, 16); return }
    removeCallbacks(synchronizedFrame)
    if (rowCount < 0) return
    val previousOffset = scrollbarOffset
    GhosttyVt.nativeScrollbar(handle)?.let { scrollbar ->
      scrollbarTotal = scrollbar[0]
      scrollbarOffset = scrollbar[1]
      scrollbarLen = scrollbar[2]
      // Clear stale sub-row offset when switching into alt-screen (no scrollback) or hitting bounds.
      if (scrollbarTotal <= scrollbarLen ||
        (scrollbarOffset == 0L && scrollAccum < 0f) ||
        (scrollbarOffset + scrollbarLen >= scrollbarTotal && scrollAccum > 0f)
      ) {
        scrollAccum = 0f
      }
    }

    activeBuf.position(0)
    val header = SnapshotHeader.read(activeBuf)
    if (defaultBg != header.background || defaultFg != header.foreground) {
      layers.forEach { it.invalidate() }
    }
    // A scroll can dirty the entire grid. Move GPU commands with their rows
    // only when every slot will be checked against a fresh snapshot.
    val shift = previousOffset - scrollbarOffset
    if (shift != 0L && header.dirtyKind == DIRTY_FULL && rowCount == rows + 2 &&
      shift > -rows && shift < rows
    ) {
      java.util.Collections.rotate(layers, shift.toInt())
    }
    defaultBg = header.background
    defaultFg = header.foreground
    cursorX = header.cursorX
    cursorY = header.cursorY
    cursorStyle = header.cursorStyle
    cursorVisible = header.cursorVisible
    cursorBlinks = header.cursorBlinks
    cursorColor = header.cursorColor
    syncBlinkTimer()

    // Decode each dirty row once. Background and text still need separate
    // display lists so Kitty images can be composited between the two.
    repeat(rowCount) { recordRow(activeBuf, header.cols) }
    graphics.update(handle)
    syncSelectionUi()
    invalidate()
  }

  // ── Selection ──

  /** Top-left / bottom-right cells of the rendered selection, or null. */
  private fun selectionBounds(): IntArray? {
    var top = -1
    var bottom = -1
    val visibleRows = minOf(rows, rowSelStart.size)
    for (row in 0 until visibleRows) {
      if (rowSelStart[row] >= 0) {
        if (top < 0) top = row
        bottom = row
      }
    }
    if (top < 0) return null
    return intArrayOf(top, rowSelStart[top], bottom, rowSelEnd[bottom])
  }

  /** Extra columns the end handle shifts right when the last cell is wide. */
  private fun selEndExtraCols(row: Int): Int =
    if (row < rowSelEndWide.size && rowSelEndWide[row]) 1 else 0

  private fun syncSelectionUi() {
    if (!selectionMode) return
    if (selectionBounds() == null) {
      // Scrolled out of the viewport (or collapsed): drop the whole selection
      // so the UI and terminal state never disagree.
      clearSelection()
    } else {
      actionMode?.invalidateContentRect()
    }
  }

  private fun clearSelection() {
    if (handle != 0L) GhosttyVt.nativeClearSelection(handle)
    selectionMode = false
    draggingHandle = HANDLE_NONE
    actionMode?.finish()
    scheduleFrame()
  }

  private fun selectAllContent() {
    if (handle == 0L) return
    if (GhosttyVt.nativeSelectAll(handle)) {
      selectionMode = true
      scheduleFrame()
      actionMode?.invalidate()
    }
  }

  private fun copySelection() {
    if (handle == 0L) return
    val bytes = GhosttyVt.nativeSelectionText(handle) ?: return
    val clipboard = context.getSystemService(ClipboardManager::class.java) ?: return
    clipboard.setPrimaryClip(
      ClipData.newPlainText("terminal", String(bytes, Charsets.UTF_8))
    )
    clearSelection()
  }

  private fun pasteFromClipboard() {
    if (handle == 0L || finished) return
    val clipboard = context.getSystemService(ClipboardManager::class.java) ?: return
    val clip = clipboard.primaryClip?.takeIf { it.itemCount > 0 } ?: return
    val item = clip.getItemAt(0)
    if (item.uri != null) { onImportUri?.invoke(item.uri, null); return }
    val text = item.coerceToText(context)?.toString()
    if (text.isNullOrEmpty()) return
    val bytes = text.toByteArray(Charsets.UTF_8)
    if (GhosttyVt.nativeIsPasteSafe(bytes)) {
      sendPaste(bytes)
      return
    }
    AlertDialog.Builder(context)
      .setTitle("粘贴多行文字？")
      .setMessage("内容包含换行或控制字符，终端程序可能会将它们作为命令执行。")
      .setPositiveButton("粘贴") { _, _ -> sendPaste(bytes) }
      .setNegativeButton(android.R.string.cancel, null)
      .show()
  }

  private fun sendPaste(bytes: ByteArray) {
    val encoded = GhosttyVt.nativeEncodePaste(handle, bytes) ?: return
    if (selectionMode) clearSelection() else actionMode?.finish()
    sendBytes(encoded)
  }

  private fun startTerminalActionMode() {
    val current = actionMode
    if (current != null) {
      current.invalidate()
      current.invalidateContentRect()
      return
    }
    actionMode = startActionMode(
      object : ActionMode.Callback2() {
        override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
          menu.add(Menu.NONE, MENU_COPY, 0, android.R.string.copy)
          menu.add(Menu.NONE, MENU_PASTE, 1, android.R.string.paste)
          menu.add(Menu.NONE, MENU_SELECT_ALL, 2, android.R.string.selectAll)
          return true
        }

        override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
          menu.findItem(MENU_COPY)?.isVisible = selectionMode
          return true
        }

        override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
          when (item.itemId) {
            MENU_COPY -> copySelection()
            MENU_PASTE -> pasteFromClipboard()
            MENU_SELECT_ALL -> selectAllContent()
            else -> return false
          }
          return true
        }

        override fun onDestroyActionMode(mode: ActionMode) {
          actionMode = null
        }

        override fun onGetContentRect(mode: ActionMode, view: View, outRect: Rect) {
          outRect.set(selectionContentRect())
        }
      },
      ActionMode.TYPE_FLOATING
    )
  }

  private fun selectionContentRect(): Rect {
    val dy = scrollAccum.roundToInt()
    val bounds = selectionBounds()
    return if (bounds != null) {
      val (top, topCol, bottom, bottomCol) = bounds
      val singleRow = top == bottom
      Rect(
        if (singleRow) (topCol * cellWidth).toInt() else 0,
        (top * cellHeight - dy).coerceIn(0, height),
        if (singleRow) ((bottomCol + 1 + selEndExtraCols(bottom)) * cellWidth).toInt() else width,
        ((bottom + 1) * cellHeight - dy).coerceIn(0, height)
      )
    } else {
      Rect(
        (lastPressCol * cellWidth).toInt(),
        (lastPressRow * cellHeight - dy).coerceIn(0, height),
        ((lastPressCol + 1) * cellWidth).toInt(),
        ((lastPressRow + 1) * cellHeight - dy).coerceIn(0, height)
      )
    }
  }

  /** Returns which handle (start/end) is under the touch, arming the drag anchor. */
  private fun hitTestHandle(x: Float, y: Float): Int {
    val bounds = selectionBounds() ?: return HANDLE_NONE
    val (top, topCol, bottom, bottomCol) = bounds
    val slop = HANDLE_HIT_SLOP_DP * resources.displayMetrics.density
    val startX = topCol * cellWidth
    val startY = (top + 1) * cellHeight + handleRadius - scrollAccum
    val endX = (bottomCol + 1 + selEndExtraCols(bottom)) * cellWidth
    val endY = (bottom + 1) * cellHeight + handleRadius - scrollAccum
    val distStart = hypot(x - startX, y - startY)
    val distEnd = hypot(x - endX, y - endY)
    return when {
      distEnd <= slop && distEnd <= distStart -> {
        dragAnchorCol = topCol
        dragAnchorRow = top
        dragBiasRows = 1
        HANDLE_END
      }
      distStart <= slop -> {
        dragAnchorCol = bottomCol
        dragAnchorRow = bottom
        dragBiasRows = 1
        HANDLE_START
      }
      else -> HANDLE_NONE
    }
  }

  private fun dragSelection(x: Float, y: Float) {
    if (handle == 0L) return
    val col = (x / cellWidth).toInt().coerceIn(0, cols - 1)
    val row = (((y + scrollAccum) / cellHeight).toInt() - dragBiasRows).coerceIn(0, rows - 1)
    GhosttyVt.nativeSetSelection(handle, dragAnchorCol, dragAnchorRow, col, row)
    magnifier?.show(x, y)
    scheduleFrame()
  }

  private fun drawSelectionHandles(canvas: Canvas) {
    if (!selectionMode) return
    val bounds = selectionBounds() ?: return
    val (top, topCol, bottom, bottomCol) = bounds
    handlePaint.color = if (cursorColor != 0) (cursorColor or 0xFF000000.toInt()) else HANDLE_COLOR
    val stem = max(2f, resources.displayMetrics.density * 2)
    val startX = topCol * cellWidth
    val startTop = ((top + 1) * cellHeight).toFloat()
    canvas.drawRect(startX - stem / 2, startTop - cellHeight / 3f, startX + stem / 2, startTop + handleRadius, handlePaint)
    canvas.drawCircle(startX, startTop + handleRadius, handleRadius, handlePaint)
    val endX = (bottomCol + 1 + selEndExtraCols(bottom)) * cellWidth
    val endTop = ((bottom + 1) * cellHeight).toFloat()
    canvas.drawRect(endX - stem / 2, endTop - cellHeight / 3f, endX + stem / 2, endTop + handleRadius, handlePaint)
    canvas.drawCircle(endX, endTop + handleRadius, handleRadius, handlePaint)
  }

  // ── Cursor blink ──

  private fun wantsBlink(): Boolean {
    return cursorBlinks && cursorVisible && isAttachedToWindow && windowVisibility == VISIBLE && hasWindowFocus() &&
      Settings.Global.getFloat(
        context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f
      ) != 0f
  }

  private fun syncBlinkTimer() {
    val wants = wantsBlink()
    if (wants && !blinkScheduled) {
      blinkScheduled = true
      postDelayed(blinkRunnable, BLINK_INTERVAL_MS)
    } else if (!wants && blinkScheduled) {
      blinkScheduled = false
      removeCallbacks(blinkRunnable)
      if (!blinkPhaseOn) {
        blinkPhaseOn = true
        invalidate()
      }
    }
  }

  /** Show a solid cursor and restart the blink interval (any input/output). */
  private fun holdBlinkSolid() {
    if (!blinkPhaseOn) {
      blinkPhaseOn = true
      invalidate()
    }
    if (blinkScheduled) {
      removeCallbacks(blinkRunnable)
      postDelayed(blinkRunnable, BLINK_INTERVAL_MS)
    }
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    syncBlinkTimer()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    syncBlinkTimer()
    scheduleFrame()
  }

  override fun onDetachedFromWindow() {
    stopCapturedWheel()
    if (framePending) { Choreographer.getInstance().removeFrameCallback(frameCallback); framePending = false }
    removeCallbacks(scrollbarFadeRunnable)
    resetScrollRate()
    scroller.abortAnimation(); removeCallbacks(flingRunnable)
    super.onDetachedFromWindow()
    syncBlinkTimer()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    syncBlinkTimer()
    if (visibility == VISIBLE) scheduleFrame()
    else {
      stopCapturedWheel()
      if (framePending) { Choreographer.getInstance().removeFrameCallback(frameCallback); framePending = false }
      removeCallbacks(scrollbarFadeRunnable)
      resetScrollRate()
      scroller.abortAnimation(); removeCallbacks(flingRunnable)
    }
  }

  private fun drawComposition(canvas: Canvas) {
    if (composition.isEmpty() || cursorX < 0 || cursorY < 0 || width <= 0 || height <= 0) return
    val rawW = textPaint.measureText(composition)
    val w = rawW.coerceAtMost(width.toFloat())
    val x = (cursorX * cellWidth).coerceIn(0f, max(0f, width - w))
    val y = (cursorY * cellHeight.toFloat()).coerceIn(0f, max(0f, height - cellHeight.toFloat()))
    canvas.save()
    canvas.clipRect(x, y, (x + w).coerceAtMost(width.toFloat()), (y + cellHeight).coerceAtMost(height.toFloat()))
    fillPaint.color = defaultBg
    canvas.drawRect(x, y, x + w, y + cellHeight, fillPaint)
    textPaint.color = defaultFg
    canvas.drawText(composition, x, y + baseline, textPaint)
    canvas.drawRect(x, y + cellHeight - underlineThickness, x + w, y + cellHeight, textPaint)
    canvas.restore()
  }

  private fun recordRow(buf: ByteBuffer, snapCols: Int) {
    val rowIndex = buf.int
    val selStart = buf.int
    val selEnd = buf.int
    val textUnits = buf.int
    if (rowIndex in rowSelStart.indices) {
      rowSelStart[rowIndex] = selStart
      rowSelEnd[rowIndex] = selEnd
      rowSelEndWide[rowIndex] = false
    }
    val cellsPos = buf.position()
    val textPos = cellsPos + snapCols * CELL_RECORD_BYTES

    val end = textPos + textUnits * 2
    val nextRecord = end + if (textUnits % 2 != 0) 2 else 0
    val row = layers.getOrNull(rowIndex + 1)
    if (row == null || row.matches(buf, end - cellsPos, selStart >= 0)) {
      buf.position(nextRecord)
      return
    }
    buf.position(textPos)
    if (textUnits > rowChars.size) rowChars = CharArray(textUnits)
    for (i in 0 until textUnits) rowChars[i] = buf.char

    buf.position(cellsPos)
    val colCount = minOf(snapCols, cellFg.size)
    for (col in 0 until snapCols) {
      val fg = buf.int
      val bg = buf.int
      val textOff = buf.short.toInt() and 0xFFFF
      val textLen = buf.short.toInt() and 0xFFFF
      val flags = buf.short.toInt() and 0xFFFF
      buf.short // pad
      if (col >= colCount) continue
      if (col == selEnd && flags and FLAG_WIDE != 0 && rowIndex in rowSelEndWide.indices) {
        rowSelEndWide[rowIndex] = true
      }
      val selected = selStart >= 0 && col >= selStart && col <= selEnd
      val colors = resolveCellColors(fg, bg, flags, selected, defaultFg, defaultBg, selectionFg, selectionBg)
      cellFg[col] = packedFg(colors)
      cellBg[col] = packedBg(colors)
      cellTextOff[col] = textOff
      cellTextLen[col] = textLen
      cellFlags[col] = flags
    }
    buf.position(nextRecord)

    row.background.record { canvas ->
      // The default background is drawn once, below negative-z images.
      for (col in 0 until colCount) {
        val bg = cellBg[col]
        if (bg == defaultBg && cellFlags[col] and FLAG_BG_NONE != 0 && cellFlags[col] and FLAG_INVERSE == 0 && !(selStart >= 0 && col in selStart..selEnd)) continue
        val width = if (cellFlags[col] and FLAG_WIDE != 0) cellWidth * 2 else cellWidth
        val x = col * cellWidth
        fillPaint.color = bg
        canvas.drawRect(x, 0f, x + width, cellHeight.toFloat(), fillPaint)
      }
    }
    row.text.record { canvas -> drawRowText(canvas, colCount) }
  }

  private fun drawRowText(canvas: Canvas, colCount: Int) {
    val top = 0f
    val bottom = cellHeight.toFloat()
    for (col in 0 until colCount) {
      val flags = cellFlags[col]
      val len = cellTextLen[col]
      if (len == 0 || flags and FLAG_SPACER != 0 || flags and FLAG_INVISIBLE != 0) continue
      val codepoint = Character.codePointAt(rowChars, cellTextOff[col])
      if (codepoint == 0x10EEEE) continue
      val paint = when {
        symbolsPaint != null &&
          (codepoint in PUA_BMP_FIRST..PUA_BMP_LAST || codepoint >= PUA_SUPPLEMENTARY_FIRST) ->
          symbolsPaint
        flags and FLAG_BOLD != 0 && flags and FLAG_ITALIC != 0 -> boldItalicPaint
        flags and FLAG_BOLD != 0 -> boldPaint
        flags and FLAG_ITALIC != 0 -> italicPaint
        else -> textPaint
      }
      paint.color = cellFg[col]
      if (flags and FLAG_FAINT != 0) paint.alpha = 160
      val x = col * cellWidth
      val cellRunWidth = if (flags and FLAG_WIDE != 0) cellWidth * 2 else cellWidth
      val measured = paint.measureText(rowChars, cellTextOff[col], len)
      canvas.save()
      canvas.clipRect(x, top, x + cellRunWidth, bottom)
      if (measured > cellRunWidth && measured > 0) {
        canvas.translate(x, 0f); canvas.scale(cellRunWidth / measured, 1f)
        canvas.drawText(rowChars, cellTextOff[col], len, 0f, top + baseline, paint)
      } else canvas.drawText(rowChars, cellTextOff[col], len, x, top + baseline, paint)
      canvas.restore()
      val runWidth = if (flags and FLAG_WIDE != 0) cellWidth * 2 else cellWidth
      if (flags and FLAG_UNDERLINE != 0) {
        canvas.drawRect(x, bottom - underlineThickness, x + runWidth, bottom, paint)
      }
      if (flags and FLAG_STRIKETHROUGH != 0) {
        val mid = top + cellHeight / 2f
        canvas.drawRect(x, mid - underlineThickness / 2, x + runWidth, mid + underlineThickness / 2, paint)
      }
      paint.alpha = 255
    }
  }

  override fun onDraw(canvas: Canvas) {
    canvas.drawColor(defaultBg)
    canvas.save(); canvas.translate(0f, -scrollAccum)
    val layerLimit = minOf(rows + 2, layers.size)
    graphics.draw(canvas, 0, cellWidth, cellHeight)
    for (i in 0 until layerLimit) {
      layers[i].background.draw(canvas, (i - 1) * cellHeight.toFloat())
    }
    graphics.draw(canvas, 1, cellWidth, cellHeight)
    for (i in 0 until layerLimit) {
      layers[i].text.draw(canvas, (i - 1) * cellHeight.toFloat())
    }
    graphics.draw(canvas, 2, cellWidth, cellHeight)
    drawCursor(canvas)
    drawComposition(canvas)
    drawSelectionHandles(canvas)
    canvas.restore()
    drawScrollIndicator(canvas)
    drawJumpToBottomChip(canvas)
  }

  private fun drawScrollIndicator(canvas: Canvas) {
    if (scrollbarTotal <= scrollbarLen) return
    val elapsed = android.os.SystemClock.uptimeMillis() - lastScrollActivityAt
    if (elapsed > SCROLLBAR_FADE_END_MS) return
    val alpha = if (elapsed <= SCROLLBAR_FADE_START_MS) {
      255
    } else {
      (255 * (SCROLLBAR_FADE_END_MS - elapsed) / (SCROLLBAR_FADE_END_MS - SCROLLBAR_FADE_START_MS)).toInt()
    }
    val density = resources.displayMetrics.density
    val barWidth = 3 * density
    val right = width - 2 * density
    val trackHeight = height.toFloat()
    val thumbHeight = max(16 * density, trackHeight * scrollbarLen / scrollbarTotal).coerceAtMost(trackHeight)
    val progress = (scrollbarOffset + scrollAccum / cellHeight) / (scrollbarTotal - scrollbarLen)
    val top = (trackHeight - thumbHeight) * progress.coerceIn(0f, 1f)
    scrollbarPaint.color = SCROLLBAR_COLOR
    scrollbarPaint.alpha = alpha
    canvas.drawRoundRect(
      right - barWidth, top, right, (top + thumbHeight).coerceAtMost(trackHeight),
      barWidth / 2, barWidth / 2, scrollbarPaint
    )
    if (elapsed > SCROLLBAR_FADE_START_MS) postInvalidateOnAnimation()
  }

  private fun jumpChipCenter(): Pair<Float, Float> {
    val density = resources.displayMetrics.density
    return Pair(width - 32 * density, height - 32 * density)
  }

  private fun drawJumpToBottomChip(canvas: Canvas) {
    if (scrollbarTotal <= 0 || scrollbarOffset + scrollbarLen >= scrollbarTotal) return
    val density = resources.displayMetrics.density
    val (cx, cy) = jumpChipCenter()
    val radius = JUMP_CHIP_RADIUS_DP * density
    jumpChipPaint.style = Paint.Style.FILL
    jumpChipPaint.color = JUMP_CHIP_BACKGROUND
    canvas.drawCircle(cx, cy, radius, jumpChipPaint)
    // Downward chevron.
    val span = radius * 0.45f
    jumpChipArrow.reset()
    jumpChipArrow.moveTo(cx - span, cy - span * 0.5f)
    jumpChipArrow.lineTo(cx, cy + span * 0.5f)
    jumpChipArrow.lineTo(cx + span, cy - span * 0.5f)
    jumpChipPaint.style = Paint.Style.STROKE
    jumpChipPaint.strokeWidth = 2 * density
    jumpChipPaint.color = JUMP_CHIP_ARROW_COLOR
    canvas.drawPath(jumpChipArrow, jumpChipPaint)
  }

  private fun drawCursor(canvas: Canvas) {
    if (!cursorVisible || cursorX < 0 || cursorY < 0) return
    if (cursorBlinks && blinkScheduled && !blinkPhaseOn) return
    val x = cursorX * cellWidth
    val top = (cursorY * cellHeight).toFloat()
    val bottom = top + cellHeight
    cursorPaint.color = if (cursorColor != 0) cursorColor else defaultFg
    when (cursorStyle) {
      CURSOR_STYLE_BAR -> {
        cursorPaint.style = Paint.Style.FILL
        canvas.drawRect(x, top, x + underlineThickness * 2, bottom, cursorPaint)
      }
      CURSOR_STYLE_UNDERLINE -> {
        cursorPaint.style = Paint.Style.FILL
        canvas.drawRect(x, bottom - underlineThickness * 2, x + cellWidth, bottom, cursorPaint)
      }
      CURSOR_STYLE_BLOCK_HOLLOW -> {
        cursorPaint.style = Paint.Style.STROKE
        cursorPaint.strokeWidth = underlineThickness
        canvas.drawRect(x, top, x + cellWidth, bottom, cursorPaint)
      }
      else -> {
        cursorPaint.style = Paint.Style.FILL
        cursorPaint.alpha = 170
        canvas.drawRect(x, top, x + cellWidth, bottom, cursorPaint)
        cursorPaint.alpha = 255
      }
    }
  }

  // ── Input ──

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      stoppedFling = !scroller.isFinished
      verticalDrag = null
      stopCapturedWheel()
      dragProgram = handle != 0L && GhosttyVt.nativeProgramHandlesScroll(handle)
      dragMouse = handle != 0L && GhosttyVt.nativeMouseCaptured(handle)
      scroller.abortAnimation()
      removeCallbacks(flingRunnable)
      scrollX = event.x
      scrollY = event.y
      touchDisallowedIntercept = false
    }
    if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
      stopCapturedWheel()
      touchDisallowedIntercept = false
    }
    if (event.actionMasked == MotionEvent.ACTION_CANCEL) {
      scroller.abortAnimation()
      removeCallbacks(flingRunnable)
    }
    scaleDetector.onTouchEvent(event)
    if (scaleDetector.isInProgress) {
      stopCapturedWheel()
      verticalDrag = false
      disallowParentIntercept()
      if (draggingHandle != HANDLE_NONE) {
        draggingHandle = HANDLE_NONE
        magnifier?.dismiss()
      }
      // Keep the tap/long-press detector's stream consistent; its callbacks
      // are guarded on isInProgress.
      gestureDetector.onTouchEvent(event)
      return true
    }
    if (selectionMode) {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          draggingHandle = hitTestHandle(event.x, event.y)
          if (draggingHandle != HANDLE_NONE) {
            disallowParentIntercept()
            // Hide the toolbar while dragging; it comes back on release.
            actionMode?.finish()
            return true
          }
        }
        MotionEvent.ACTION_MOVE -> if (draggingHandle != HANDLE_NONE) {
          dragSelection(event.x, event.y)
          return true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL ->
          if (draggingHandle != HANDLE_NONE) {
            draggingHandle = HANDLE_NONE
            magnifier?.dismiss()
            startTerminalActionMode()
            return true
          }
      }
    }
    return gestureDetector.onTouchEvent(event) || super.onTouchEvent(event)
  }

  override fun onCheckIsTextEditor(): Boolean = true

  override fun onDragEvent(event: android.view.DragEvent): Boolean {
    if (event.action == android.view.DragEvent.ACTION_DRAG_STARTED) return event.clipDescription != null
    if (event.action == android.view.DragEvent.ACTION_DROP) {
      val clip = event.clipData ?: return false
      val activity = generateSequence(context) { (it as? android.content.ContextWrapper)?.baseContext }.filterIsInstance<android.app.Activity>().firstOrNull()
      val permission = activity?.requestDragAndDropPermissions(event)
      val remaining = java.util.concurrent.atomic.AtomicInteger(clip.itemCount)
      val release = { if (remaining.decrementAndGet() == 0) permission?.release(); Unit }
      for (i in 0 until clip.itemCount) {
        val item = clip.getItemAt(i)
        if (item.uri != null) onImportUri?.invoke(item.uri, release) else { item.text?.let { paste(it.toString()) }; release() }
      }
      return true
    }
    return true
  }
  override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
    outAttrs.contentMimeTypes = arrayOf("image/*")
    // Password variations disable dictation in many IMEs. Disable suggestions
    // separately so normal text, CJK composition and keyboard voice remain available.
    outAttrs.inputType = InputType.TYPE_CLASS_TEXT or
      InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
    outAttrs.imeOptions = EditorInfo.IME_ACTION_NONE or
      EditorInfo.IME_FLAG_NO_FULLSCREEN or
      EditorInfo.IME_FLAG_NO_EXTRACT_UI
    return TerminalInputConnection()
  }

  override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
    return handleKeyEvent(event) || super.onKeyDown(keyCode, event)
  }

  override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean {
    return handleKeyEvent(event) || super.onKeyUp(keyCode, event)
  }

  internal fun handleKeyEvent(event: KeyEvent): Boolean {
    if (handle == 0L || finished) return false
    // Preserve plain Ctrl+V for Vim visual-block, readline quoted-insert, and tmux;
    // only Ctrl+Shift+V and Meta+V trigger clipboard paste.
    if (event.keyCode == KeyEvent.KEYCODE_V &&
      ((event.isCtrlPressed && event.isShiftPressed) || event.isMetaPressed)
    ) {
      if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) requestPaste()
      return true
    }
    @Suppress("DEPRECATION")
    if (event.action == KeyEvent.ACTION_MULTIPLE && event.characters != null) {
      sendText(event.characters)
      return true
    }
    val action = when (event.action) {
      KeyEvent.ACTION_DOWN -> if (event.repeatCount > 0) 2 else 1
      KeyEvent.ACTION_UP -> 0
      else -> return false
    }
    // Sticky accessory-bar modifiers apply to hardware keys too (don't consume ctrlArmed on bare modifier presses).
    val isModifierOnly = KeyEvent.isModifierKey(event.keyCode)
    val stickyMeta = if (action == 1 && ctrlArmed && !isModifierOnly) KeyEvent.META_CTRL_ON else pressedSticky[event.keyCode] ?: 0
    if (action == 1 && !isModifierOnly) pressedSticky[event.keyCode] = stickyMeta
    if (action == 0) pressedSticky.remove(event.keyCode)
    if (action == 1 && ctrlArmed && !isModifierOnly) { ctrlArmed = false; onCtrlChanged?.invoke(false) }
    val metaState = event.metaState or stickyMeta
    val unicode = event.getUnicodeChar(
      metaState and (KeyEvent.META_CTRL_MASK or KeyEvent.META_META_MASK).inv()
    )
    val utf8 = if (unicode != 0 && unicode and KeyCharacterMap.COMBINING_ACCENT == 0) {
      String(Character.toChars(unicode)).toByteArray(Charsets.UTF_8)
    } else {
      null
    }
    val unshifted = event.getUnicodeChar(0)
    val bytes = GhosttyVt.nativeEncodeKey(
      handle, event.keyCode, action, metaState, unshifted, utf8
    ) ?: return false
    if (bytes.isEmpty()) return false
    sendBytes(bytes)
    return true
  }

  private inner class TerminalInputConnection :
    BaseInputConnection(this@GhosttyTerminalView, true) {
    override fun commitContent(info: android.view.inputmethod.InputContentInfo, flags: Int, opts: android.os.Bundle?): Boolean {
      if (android.os.Build.VERSION.SDK_INT < 25) return false
      if (flags and InputConnection.INPUT_CONTENT_GRANT_READ_URI_PERMISSION != 0) info.requestPermission()
      onImportUri?.invoke(info.contentUri) { info.releasePermission() }
      return true
    }
    override fun setComposingText(text: CharSequence, newCursorPosition: Int): Boolean {
      composition = text.toString(); invalidate()
      return super.setComposingText(text, newCursorPosition)
    }
    override fun finishComposingText(): Boolean {
      // Do not blindly inject unconfirmed CJK pinyin/kana into the remote PTY on focus loss or cancel;
      // confirmed candidates always arrive via commitText().
      if (composition.isNotEmpty()) {
        composition = ""
        invalidate()
      }
      editable?.clear()
      return super.finishComposingText()
    }
    override fun commitText(text: CharSequence, newCursorPosition: Int): Boolean {
      composition = ""; invalidate()
      sendText(text)
      editable?.clear()
      return super.commitText("", newCursorPosition)
    }

    private fun forwardDeletes(beforeCount: Int, afterCount: Int) {
      val safeBefore = beforeCount.coerceIn(0, MAX_IME_DELETE_COUNT)
      val safeAfter = afterCount.coerceIn(0, MAX_IME_DELETE_COUNT)
      repeat(safeBefore) {
        sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL))
        sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL))
      }
      repeat(safeAfter) {
        sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_FORWARD_DEL))
        sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_FORWARD_DEL))
      }
    }

    // IMEs can use either deletion API; BaseInputConnection only edits its
    // local composing buffer, whereas committed terminal text lives remotely.
    override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
      if (beforeLength < 0 || afterLength < 0) return false
      if (composition.isEmpty()) return deleteSurroundingText(beforeLength, afterLength)
      val prevText = editable?.toString().orEmpty()
      val prevCodePoints = Character.codePointCount(prevText, 0, prevText.length)
      val result = super.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
      composition = editable?.toString().orEmpty()
      val nextCodePoints = Character.codePointCount(composition, 0, composition.length)
      val deleted = (prevCodePoints - nextCodePoints).coerceAtLeast(0)
      val excessBefore = (beforeLength - deleted).coerceAtLeast(0)
      val excessAfter = if (composition.isEmpty()) afterLength else 0
      invalidate()
      if (excessBefore > 0 || excessAfter > 0) forwardDeletes(excessBefore, excessAfter)
      return result
    }

    override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
      if (beforeLength < 0 || afterLength < 0) return false
      if (composition.isNotEmpty()) {
        val prevLen = editable?.length ?: composition.length
        val result = super.deleteSurroundingText(beforeLength, afterLength)
        composition = editable?.toString().orEmpty()
        val deleted = (prevLen - composition.length).coerceAtLeast(0)
        val excessBefore = (beforeLength - deleted).coerceAtLeast(0)
        val excessAfter = if (composition.isEmpty()) afterLength else 0
        invalidate()
        if (excessBefore > 0 || excessAfter > 0) forwardDeletes(excessBefore, excessAfter)
        return result
      }
      forwardDeletes(beforeLength, afterLength)
      return true
    }

    override fun performEditorAction(actionCode: Int): Boolean {
      sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
      sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
      return true
    }

    override fun sendKeyEvent(event: KeyEvent): Boolean {
      if (handleKeyEvent(event)) return true
      return super.sendKeyEvent(event)
    }
  }

  private companion object {
    const val FONT_SIZE_DP = 9f
    // Same bounds and step as the iOS pinch-zoom (UITerminalView).
    const val MIN_FONT_SIZE_DP = 6f
    const val MAX_FONT_SIZE_DP = 32f
    const val PINCH_SCALE_STEP = 0.1f
    const val INITIAL_COLS = 80
    const val INITIAL_ROWS = 24
    const val MAX_SCROLLBACK = 10_000L
    const val MAX_SNAPSHOT_BUF_BYTES = 16 * 1024 * 1024
    const val MAX_IME_DELETE_COUNT = 64
    const val BLINK_INTERVAL_MS = 600L
    const val SYMBOLS_FONT_ASSET = "fonts/LinkShellSymbols.ttf"

    // Nerd Font glyph ranges: BMP private-use area plus the supplementary
    // private-use planes (material icons live at U+F0000+ since v3).
    const val PUA_BMP_FIRST = 0xE000
    const val PUA_BMP_LAST = 0xF8FF
    const val PUA_SUPPLEMENTARY_FIRST = 0xF0000

    const val HANDLE_NONE = 0
    const val HANDLE_START = 1
    const val HANDLE_END = 2
    const val HANDLE_RADIUS_DP = 8f
    const val HANDLE_HIT_SLOP_DP = 24f
    const val HANDLE_COLOR = 0xFF8D9BFF.toInt()

    const val MENU_COPY = 1
    const val MENU_PASTE = 2
    const val MENU_SELECT_ALL = 3

    const val SCROLLBAR_FADE_START_MS = 800L
    const val SCROLLBAR_FADE_END_MS = 1400L
    const val SCROLLBAR_COLOR = 0xB3AAAAAA.toInt()
    const val JUMP_CHIP_RADIUS_DP = 18f
    const val JUMP_CHIP_BACKGROUND = 0xCC2A2A2E.toInt()
    const val JUMP_CHIP_ARROW_COLOR = 0xFFE0E0E0.toInt()

  }
}
