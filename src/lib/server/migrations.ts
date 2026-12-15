import type { Database } from 'bun:sqlite';

export function allowUnlinkedAppleAccounts(db: Database) {
	const columns = db.query('PRAGMA table_info(users)').all() as { name: string; notnull: number }[];
	if (!columns.some((column) => column.name === 'apple_sub' && column.notnull)) return;
	// Rebuild the parent table without cascading deletions into mail, sessions or passkeys
	db.exec('PRAGMA foreign_keys=OFF');
	try {
		db.transaction(() => {
			db.exec(`CREATE TABLE users_unlink_migration (id TEXT PRIMARY KEY, apple_sub TEXT UNIQUE, name TEXT NOT NULL, email TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
				INSERT INTO users_unlink_migration SELECT id,apple_sub,name,email,revision FROM users;
				DROP TABLE users;
				ALTER TABLE users_unlink_migration RENAME TO users;`);
			if (db.query('PRAGMA foreign_key_check').all().length)
				throw new Error('Apple account migration failed foreign key validation');
		})();
	} finally {
		db.exec('PRAGMA foreign_keys=ON');
	}
}

function once(db: Database, name: string, run: () => void) {
	db.exec('CREATE TABLE IF NOT EXISTS applied_migrations (name TEXT PRIMARY KEY)');
	db.transaction(() => {
		if (db.query('SELECT 1 FROM applied_migrations WHERE name=?').get(name)) return;
		run();
		db.query('INSERT INTO applied_migrations VALUES (?)').run(name);
	})();
}

// iCloud BIMI logos arrive as BIMI-Location, so earlier empty results are checked again once
export function recheckLocatedBimi(db: Database) {
	once(db, 'recheck-located-bimi', () => {
		db.exec(`UPDATE messages SET data=json_remove(data,'$.bimiLogo')
			WHERE json_type(data,'$.bimiLogo')='null'
			AND account_id IN (SELECT id FROM accounts WHERE lower(json_extract(data,'$.imapHost'))='imap.mail.me.com')`);
	});
}
