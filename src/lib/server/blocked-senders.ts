import { all, bump, db, one } from './db';
import { assert } from './config';
import type { Message } from '$lib/types';

const maximumBlockedSenders = 1000;
const addressPattern = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/** Accepts a full address or a domain, so one entry can block every address at that domain */
export function blockedSender(value: unknown) {
	assert(typeof value === 'string', 'Enter an email address or domain to block');
	const sender = value.trim().toLowerCase().replace(/^@/, '');
	assert(
		sender.length <= 320 && (addressPattern.test(sender) || domainPattern.test(sender)),
		'Enter an email address or domain to block'
	);
	return sender;
}

export function blockedSenders(userId: string) {
	return all<{ sender: string }>(
		'SELECT sender FROM blocked_senders WHERE user_id=? ORDER BY sender',
		userId
	).map((row) => row.sender);
}

/** A domain entry also covers its subdomains, like mail.example.com for example.com */
export function isBlockedSender(senders: Set<string>, address: string) {
	const sender = address.trim().toLowerCase();
	if (!sender || !senders.size) return false;
	if (senders.has(sender)) return true;
	const domain = sender.split('@').pop()!;
	const labels = domain.split('.');
	for (let index = 0; index < labels.length - 1; index++)
		if (senders.has(labels.slice(index).join('.'))) return true;
	return false;
}

export function blockSender(userId: string, value: unknown) {
	const sender = blockedSender(value);
	db.transaction(() => {
		if (!one('SELECT sender FROM blocked_senders WHERE user_id=? AND sender=?', userId, sender)) {
			const count = one<{ count: number }>(
				'SELECT count(*) AS count FROM blocked_senders WHERE user_id=?',
				userId
			)!.count;
			assert(count < maximumBlockedSenders, `You can block up to ${maximumBlockedSenders} senders`);
			db.query('INSERT INTO blocked_senders VALUES (?,?,?)').run(userId, sender, Date.now());
		}
		bump(userId);
	})();
	return sender;
}

export function unblockSender(userId: string, value: unknown) {
	const sender = blockedSender(value);
	db.transaction(() => {
		db.query('DELETE FROM blocked_senders WHERE user_id=? AND sender=?').run(userId, sender);
		bump(userId);
	})();
}

/** Cached inbox messages from a newly blocked sender, except ones the user is already moving elsewhere */
export function blockedInboxMessages(userId: string, sender: string) {
	const senders = new Set([sender]);
	return all<{ data: string }>(
		`SELECT data FROM messages WHERE user_id=? AND json_extract(data,'$.folder')='inbox'
		AND id NOT IN (SELECT message_id FROM pending_moves WHERE user_id=?)`,
		userId,
		userId
	)
		.map((row) => JSON.parse(row.data) as Message)
		.filter((message) => isBlockedSender(senders, message.fromAddress));
}
