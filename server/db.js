
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

const dbFile = process.env.DB_FILE || path.join(process.cwd(), "data.sqlite");
const firstInit = !fs.existsSync(dbFile);
export const db = new Database(dbFile);

db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");

if (firstInit) {
  const schema = fs.readFileSync(path.join(process.cwd(), "server", "schema.sql"), "utf8");
  db.exec(schema);
  console.log("Initialized DB schema.");
}

// helpers
export function nowSec() { return Math.floor(Date.now()/1000); }
export function todayKey() {
  const tzOffsetMin = parseInt(process.env.USER_TZ_OFFSET_MIN || "0", 10); // optional, defaults to UTC
  const d = new Date(Date.now() + tzOffsetMin*60*1000);
  return d.toISOString().slice(0,10); // YYYY-MM-DD in that pseudo tz
}
