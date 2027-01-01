import ExpoModulesCore
import SQLite3

// Upgrade bridge only. Never create a database or accept SQL or a path from JS.
public final class LinkLegacyStorageModule: Module {
  public func definition() -> ModuleDefinition {
    Name("LinkLegacyStorage")
    Function("read") { (group: String, key: String) throws -> [[String]] in
      let file: String
      let sql: String
      switch group {
      case "preferences":
        file = "ExpoSQLiteStorage"
        sql = "SELECT key, value FROM storage"
      case "outbox":
        file = "linkshell-outbox.db"
        sql = "SELECT client_message_id, session_id, content_json, created_at FROM outbox_items WHERE computer_key = ? ORDER BY ord, created_at"
      case "snapshot":
        file = "linkshell-snapshots.db"
        sql = "SELECT machine_json, sessions_json, next_before, next_before_id, projects_json, saved_at FROM computer_snapshots WHERE computer_key = ?"
      case "views":
        file = "linkshell-snapshots.db"
        sql = "SELECT view_json FROM computer_view_snapshots WHERE computer_key = ? ORDER BY ord"
      default: throw CocoaError(.fileReadUnsupportedScheme)
      }
      guard let directory = self.appContext?.config.documentDirectory else { throw CocoaError(.fileReadUnknown) }
      let path = directory.appendingPathComponent("SQLite").appendingPathComponent(file).path
      guard FileManager.default.fileExists(atPath: path) else { return [] }
      var db: OpaquePointer?
      defer { sqlite3_close(db) }
      guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { throw CocoaError(.fileReadUnknown) }
      var statement: OpaquePointer?
      defer { sqlite3_finalize(statement) }
      guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw CocoaError(.fileReadCorruptFile) }
      if group != "preferences" {
        guard sqlite3_bind_text(statement, 1, key, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self)) == SQLITE_OK else {
          throw CocoaError(.fileReadUnknown)
        }
      }
      var rows: [[String]] = []
      while true {
        switch sqlite3_step(statement) {
        case SQLITE_DONE: return rows
        case SQLITE_ROW:
          rows.append((0..<sqlite3_column_count(statement)).map { column in
            guard let text = sqlite3_column_text(statement, column) else { return "" }
            return String(decoding: UnsafeBufferPointer(start: text, count: Int(sqlite3_column_bytes(statement, column))), as: UTF8.self)
          })
        default: throw CocoaError(.fileReadUnknown)
        }
      }
    }
  }
}
