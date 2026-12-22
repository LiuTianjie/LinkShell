package expo.modules.linklayout

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat

/**
 * Receives background notification action button taps (`approve`, `deny`, `cancel`) and queues
 * them into `NotificationActionQueue` so JS can act whether the app is live or cold-starting.
 */
class NotificationActionReceiver : BroadcastReceiver() {
  companion object {
    const val ACTION_NOTIFICATION_BUTTON = "expo.modules.linklayout.NOTIFICATION_ACTION"
    private const val BRAND_INDIGO = 0xFF5263E8.toInt()
    private const val FALLBACK_OPEN_REQUEST_CODE = ActiveSessionForegroundService.STATUS_NOTIFICATION_ID + 90
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ACTION_NOTIFICATION_BUTTON) return
    val actionId = intent.getStringExtra(NotificationActionQueue.EXTRA_ACTION_ID)?.takeIf { it.isNotEmpty() }
      ?: return
    val kind = intent.getStringExtra(NotificationActionQueue.EXTRA_KIND)?.takeIf { it.isNotEmpty() }
      ?: "open"
    val computerKey = intent.getStringExtra(NotificationActionQueue.EXTRA_COMPUTER_KEY)
    val sessionId = intent.getStringExtra(NotificationActionQueue.EXTRA_SESSION_ID)
    val requestId = intent.getStringExtra(NotificationActionQueue.EXTRA_REQUEST_ID)
    val optionId = intent.getStringExtra(NotificationActionQueue.EXTRA_OPTION_ID)
    val deepLink = intent.getStringExtra(NotificationActionQueue.EXTRA_DEEP_LINK)
    val hasLiveListener = NotificationActionQueue.hasActiveListener()

    NotificationActionQueue.enqueue(
      context = context,
      actionId = actionId,
      kind = kind,
      computerKey = computerKey,
      sessionId = sessionId,
      requestId = requestId,
      optionId = optionId,
      deepLink = deepLink,
      // Flush synchronously when no JS runtime is alive so process reclamation cannot lose the action.
      sync = !hasLiveListener,
    )

    if (kind == "open") {
      // Fallback launch path only; primary "open" actions bind PendingIntent.getActivity directly
      // to respect Android 12+ notification trampoline restrictions.
      val launch = buildLaunchIntent(context, deepLink)
      if (launch != null) {
        runCatching { context.startActivity(launch) }
      }
      return
    }

    val notificationId = intent.getIntExtra(NotificationActionQueue.EXTRA_NOTIFICATION_ID, -1)
    if (hasLiveListener) {
      // JS runtime is active and handling the queued action in the background: dismiss regular
      // non-FGS attention notifications immediately for snappy 1-tap feedback; FGS notifications
      // stay synced through JS's next status sync.
      if (notificationId > 0 && !ActiveSessionForegroundService.isRunning) {
        val manager = context.getSystemService(NotificationManager::class.java)
        runCatching { manager?.cancel(notificationId) }
      }
      return
    }

    // App process was reclaimed / JS runtime is not alive: never silently dismiss the notification
    // and lose the approval. Wake MainActivity directly on Android < 12, or on Android 12+ (where
    // notification trampolines are blocked) replace the notification with a direct PendingIntent
    // that launches LinkShell to execute the already-queued action immediately on boot.
    val launch = buildLaunchIntent(context, deepLink)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S && launch != null) {
      val started = runCatching {
        context.startActivity(launch)
        true
      }.getOrDefault(false)
      if (started) {
        if (notificationId > 0 && !ActiveSessionForegroundService.isRunning) {
          val manager = context.getSystemService(NotificationManager::class.java)
          runCatching { manager?.cancel(notificationId) }
        }
        return
      }
    }

    postColdStartFallbackNotification(
      context = context,
      notificationId = if (notificationId > 0) notificationId else ActiveSessionForegroundService.STATUS_NOTIFICATION_ID,
      kind = kind,
      launchIntent = launch,
    )
  }

  private fun buildLaunchIntent(context: Context, deepLink: String?): Intent? {
    val validDeepLink = deepLink?.takeIf { it.startsWith("linkshell") }
    return if (validDeepLink != null) {
      Intent(Intent.ACTION_VIEW, Uri.parse(validDeepLink)).apply {
        `package` = context.packageName
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      }
    } else {
      context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      }
    }
  }

  private fun postColdStartFallbackNotification(
    context: Context,
    notificationId: Int,
    kind: String,
    launchIntent: Intent?,
  ) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    ActiveSessionForegroundService.ensureChannels(context)
    val contentIntent = launchIntent?.let {
      PendingIntent.getActivity(
        context,
        FALLBACK_OPEN_REQUEST_CODE,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
    val title = when (kind) {
      "approve" -> AppLanguage.text(context, "请打开 LinkShell 完成批准", "Open LinkShell to finish approving", "LinkShell を開いて承認を完了してください")
      "deny" -> AppLanguage.text(context, "请打开 LinkShell 完成拒绝", "Open LinkShell to finish declining", "LinkShell を開いて拒否を完了してください")
      "cancel" -> AppLanguage.text(context, "请打开 LinkShell 停止会话", "Open LinkShell to stop the session", "LinkShell を開いてセッションを停止してください")
      else -> AppLanguage.text(context, "请打开 LinkShell 完成操作", "Open LinkShell to finish", "LinkShell を開いて操作を完了してください")
    }
    val builder = NotificationCompat.Builder(context, ActiveSessionForegroundService.ATTENTION_CHANNEL_ID)
      .setSmallIcon(R.drawable.ic_linkshell_notification)
      .setColor(BRAND_INDIGO)
      .setContentTitle(title)
      .setContentText(AppLanguage.text(context, "应用已在后台关闭，轻点此通知将自动继续执行。", "The app was closed in the background. Tap to continue.", "アプリはバックグラウンドで終了しました。タップすると続行します。"))
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setAutoCancel(true)
      .setOnlyAlertOnce(false)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
    if (contentIntent != null) {
      builder.setContentIntent(contentIntent)
      builder.addAction(0, AppLanguage.text(context, "打开继续", "Continue", "続行"), contentIntent)
    }
    runCatching { manager.notify(notificationId, builder.build()) }
  }
}
