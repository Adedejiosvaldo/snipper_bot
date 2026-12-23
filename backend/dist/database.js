"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.insertLog = insertLog;
const sqlite3_1 = __importDefault(require("sqlite3"));
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const sqlite = sqlite3_1.default.verbose();
// Compiled file runs from /app/dist, so ".." = /app. /app/data is the Docker
// volume (./backend/data on the host) — the DB survives rebuilds there.
const dataDir = process.env.DATA_DIR || path_1.default.join(__dirname, "..", "data");
if (!fs_1.default.existsSync(dataDir)) {
    fs_1.default.mkdirSync(dataDir, { recursive: true });
}
const dbPath = path_1.default.join(dataDir, "users.db");
const db = new sqlite.Database(dbPath, (err) => {
    if (err) {
        console.error("Error opening database", err.message);
    }
});
db.serialize(() => {
    db.run(`
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            target_group_id TEXT NOT NULL,
            delay_tier INTEGER DEFAULT 0,
            session_status TEXT DEFAULT 'disconnected',
            active_days TEXT DEFAULT '1,2,3,4,5',
            window_start INTEGER DEFAULT 958,
            window_end INTEGER DEFAULT 965
        )
    `);
    // Migration for existing DBs (errors if column already exists — ignore)
    db.run(`ALTER TABLE users ADD COLUMN active_days TEXT DEFAULT '1,2,3,4,5'`, () => { });
    db.run(`ALTER TABLE users ADD COLUMN window_start INTEGER DEFAULT 958`, () => { });
    db.run(`ALTER TABLE users ADD COLUMN window_end INTEGER DEFAULT 965`, () => { });
    db.run(`
        CREATE TABLE IF NOT EXISTS user_logs (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    TEXT    NOT NULL,
            level      TEXT    NOT NULL,
            message    TEXT    NOT NULL,
            created_at INTEGER NOT NULL
        )
    `);
    db.run(`
        CREATE INDEX IF NOT EXISTS idx_user_logs_uid ON user_logs(user_id)
    `);
});
function insertLog(userId, level, message) {
    const ts = Date.now();
    db.run("INSERT INTO user_logs (user_id, level, message, created_at) VALUES (?, ?, ?, ?)", [userId, level, message, ts], function () {
        // Trim to last 500 rows per user after each insert
        db.run(`DELETE FROM user_logs WHERE user_id = ? AND id NOT IN
         (SELECT id FROM user_logs WHERE user_id = ? ORDER BY id DESC LIMIT 500)`, [userId, userId]);
    });
}
exports.default = db;
