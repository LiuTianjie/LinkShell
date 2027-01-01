package expo.modules.linklayout

import android.database.sqlite.SQLiteDatabase
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

// Read-only upgrade bridge. Keep image attachments and large session lists out
// of Android's size-limited CursorWindow by reading the payload separately.
class LinkLegacyStorageModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("LinkLegacyStorage")
    Function("read") { group: String, key: String ->
      val (file, query, payload) = when (group) {
        "preferences" -> Triple("ExpoSQLiteStorage", "SELECT key, rowid FROM storage", "SELECT value FROM storage WHERE rowid = ?")
        "outbox" -> Triple("linkshell-outbox.db",
          "SELECT client_message_id, session_id, rowid, created_at FROM outbox_items WHERE computer_key = ? ORDER BY ord, created_at",
          "SELECT content_json FROM outbox_items WHERE rowid = ?")
        "snapshot" -> Triple("linkshell-snapshots.db",
          "SELECT machine_json, rowid, next_before, next_before_id, projects_json, saved_at FROM computer_snapshots WHERE computer_key = ?",
          "SELECT sessions_json FROM computer_snapshots WHERE rowid = ?")
        "views" -> Triple("linkshell-snapshots.db",
          "SELECT rowid FROM computer_view_snapshots WHERE computer_key = ? ORDER BY ord",
          "SELECT view_json FROM computer_view_snapshots WHERE rowid = ?")
        else -> error("Unknown legacy storage group")
      }
      val path = File(requireNotNull(appContext.reactContext).filesDir, "SQLite/$file")
      val rows = mutableListOf<List<String>>()
      if (path.isFile) {
        SQLiteDatabase.openDatabase(path.path, null, SQLiteDatabase.OPEN_READONLY or SQLiteDatabase.NO_LOCALIZED_COLLATORS).use { db ->
          db.compileStatement(payload).use { statement ->
            db.rawQuery(query, if (group == "preferences") null else arrayOf(key)).use { cursor ->
              val index = cursor.getColumnIndexOrThrow("rowid")
              while (cursor.moveToNext()) {
                statement.bindLong(1, cursor.getLong(index))
                rows.add(List(cursor.columnCount) { i ->
                  if (i == index) statement.simpleQueryForString().orEmpty() else cursor.getString(i).orEmpty()
                })
              }
            }
          }
        }
      }
      rows
    }
  }
}
