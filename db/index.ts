import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from './schema';

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  throw new Error(
    '[db] DATABASE_URL is not set. Set DATABASE_URL to your Railway (or local) PostgreSQL connection string.'
  );
}

const isPrivate = DATABASE_URL.includes('.railway.internal');
const ssl = isPrivate ? false : (DATABASE_URL.includes('sslmode=require') ? 'require' : false);

// Global singleton to prevent connection leaks across HMR and container warm-starts
const globalForDb = globalThis as unknown as {
  conn: postgres.Sql | undefined;
  db: ReturnType<typeof drizzle> | undefined;
};

const sql =
  globalForDb.conn ??
  postgres(DATABASE_URL, {
    ssl,
    max: 10,             // Dedicated connection pool capped at 10 for single-instance service
    idle_timeout: 60,    // Keep warm for 60s of inactivity to avoid repeated connection handshakes
    max_lifetime: 1800,  // Recycle connections every 30 minutes
    connect_timeout: 5,  // 5s connect timeout
    prepare: false,      // Disable prepared statement overhead for pooled workloads
    onnotice: () => {},
  });

globalForDb.conn = sql;

export const db = globalForDb.db ?? drizzle({ client: sql, schema });
globalForDb.db = db;
