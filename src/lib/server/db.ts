import { websiteIconDomains } from './sender-icons';
import { Database } from 'bun:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { ApiError } from './config';
import type { Snapshot } from '$lib/types';
import { changed } from './events';
import { allowUnlinkedAppleAccounts, recheckLocatedBimi } from './migrations';
const path = process.env.DATABASE_PATH || './data/mail-otter.sqlite';
if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
export const db = new Database(path, { create: true });
if (path !== ':memory:') chmodSync(path, 0o600);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, apple_sub TEXT UNIQUE, name TEXT NOT NULL, email TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS push_devices (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, token TEXT NOT NULL, environment TEXT NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(token,environment));
CREATE TABLE IF NOT EXISTS push_checkpoints (account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, validity TEXT NOT NULL, uid INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS push_silent_arrivals (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, identity TEXT NOT NULL, PRIMARY KEY(account_id,identity));
CREATE TABLE IF NOT EXISTS push_jobs (id INTEGER PRIMARY KEY, device_id TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE(device_id,message_id));
CREATE TABLE IF NOT EXISTS push_alerts (device_id TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE, message_id TEXT NOT NULL, sent_at INTEGER NOT NULL, read_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(device_id,message_id));
CREATE INDEX IF NOT EXISTS push_alerts_message ON push_alerts(message_id);
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL, secret TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pending_moves (message_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, changes TEXT NOT NULL, message TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS pending_moves_owner ON pending_moves(user_id);
CREATE TABLE IF NOT EXISTS moved_messages (old_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, new_id TEXT NOT NULL, moved_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_owner ON messages(user_id, account_id);
CREATE TABLE IF NOT EXISTS body_jobs (message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, size INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS body_jobs_account ON body_jobs(account_id, next_attempt);
CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rate_limits (id TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sends (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, state TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS blocked_senders (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, sender TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(user_id,sender));
`);
allowUnlinkedAppleAccounts(db);
recheckLocatedBimi(db);
export interface User {
	id: string;
	apple_sub: string | null;
	name: string;
	email: string;
	revision: number;
}
export function one<T>(sql: string, ...params: (string | number)[]) {
	return db.query(sql).get(...params) as T | null;
}
export function all<T>(sql: string, ...params: (string | number)[]) {
	return db.query(sql).all(...params) as T[];
}
export function bump(userId: string) {
	db.query('UPDATE users SET revision=revision+1 WHERE id=?').run(userId);
	changed(userId);
}
export function snapshot(userId: string): Snapshot {
	return db.transaction(() => ({
		revision: one<User>('SELECT * FROM users WHERE id=?', userId)!.revision,
		accounts: all<{ data: string }>('SELECT data FROM accounts WHERE user_id=?', userId).map((x) =>
			JSON.parse(x.data)
		),
		// Queued moves already show in their destination, so clients never wait for the provider
		messages: all<{ data: string; changes: string | null }>(
			'SELECT m.data, p.changes FROM messages m LEFT JOIN pending_moves p ON p.message_id=m.id AND p.user_id=m.user_id WHERE m.user_id=?',
			userId
		).map((x) => {
			const message = { ...JSON.parse(x.data), ...(x.changes ? JSON.parse(x.changes) : {}) };
			return { ...message, websiteIconDomains: websiteIconDomains(message.fromAddress || '') };
		}),
		drafts: all<{ data: string }>('SELECT data FROM drafts WHERE user_id=?', userId).map((x) =>
			JSON.parse(x.data)
		),
		blockedSenders: all<{ sender: string }>(
			'SELECT sender FROM blocked_senders WHERE user_id=? ORDER BY sender',
			userId
		).map((x) => x.sender)
	}))();
}
export function challenge(id: string, kind: string, data: unknown) {
	db.query('INSERT INTO challenges VALUES (?,?,?,?)').run(
		id,
		kind,
		JSON.stringify(data),
		Date.now() + 300_000
	);
}
export function consume<T>(id: string, kind: string): T {
	const row = db
		.query('DELETE FROM challenges WHERE id=? AND kind=? RETURNING *')
		.get(id, kind) as { data: string; expires: number } | null;
	if (!row || row.expires < Date.now())
		throw new ApiError(400, 'Sign-in expired — please try again');
	return JSON.parse(row.data);
}
export function limit(id: string, maximum = 30, windowMs = 60_000) {
	db.transaction(() => {
		const now = Date.now();
		db.query('DELETE FROM rate_limits WHERE expires<?').run(now);
		const row = one<{ count: number }>('SELECT count FROM rate_limits WHERE id=?', id);
		if (row && row.count >= maximum)
			throw new ApiError(429, 'Too many requests — try again shortly');
		db.query(
			'INSERT INTO rate_limits VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1'
		).run(id, now + windowMs);
	})();
}
export function cleanup() {
	db.query('DELETE FROM challenges WHERE expires<?').run(Date.now());
	db.query('DELETE FROM sessions WHERE expires<?').run(Date.now());
	db.query('DELETE FROM sends WHERE expires<?').run(Date.now());
}
