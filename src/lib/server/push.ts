import { connect } from 'node:http2';
import { createHash } from 'node:crypto';
import { importPKCS8, SignJWT } from 'jose';
import { all, db, one } from './db';
import { assert } from './config';
import type { Session } from './auth';
import type { Message } from '$lib/types';
import { websiteIconDomains } from './sender-icons';

export function pushCredentials() {
	return {
		teamId: process.env.APNS_TEAM_ID || process.env.APPLE_TEAM_ID,
		keyId: process.env.APNS_KEY_ID || process.env.APPLE_KEY_ID,
		privateKey: process.env.APNS_PRIVATE_KEY || process.env.APPLE_PRIVATE_KEY
	};
}

export function pushConfigured() {
	return Object.values(pushCredentials()).every(Boolean) && !!process.env.APNS_TOPIC;
}

function deviceInput(input: unknown) {
	assert(input && typeof input === 'object', 'Invalid push registration');
	const { token, environment } = input as Record<string, unknown>;
	assert(
		typeof token === 'string' && /^[a-fA-F0-9]{32,512}$/.test(token) && token.length % 2 === 0,
		'Invalid device token'
	);
	assert(environment === 'development' || environment === 'production', 'Invalid APNs environment');
	return { token: token.toLowerCase(), environment };
}

export function registerPushDevice(session: Session, input: unknown) {
	assert(pushConfigured(), 'Push notifications are not configured on the server', 503);
	const { token, environment } = deviceInput(input);
	// Replace ownership and pending jobs when the same installation changes sessions
	const old = one<{ id: string; session_id: string }>(
		'SELECT id,session_id FROM push_devices WHERE token=? AND environment=?',
		token,
		environment
	);
	db.transaction(() => {
		if (old && old.session_id !== session.id)
			db.query('DELETE FROM push_devices WHERE id=?').run(old.id);
		db.query(
			`INSERT INTO push_devices VALUES (?,?,?,?,?) ON CONFLICT(token,environment) DO UPDATE SET updated_at=excluded.updated_at`
		).run(crypto.randomUUID(), session.id, token, environment, Date.now());
	})();
	return { ok: true };
}

export function unregisterPushDevice(session: Session, input: unknown) {
	const { token, environment } = deviceInput(input);
	db.query('DELETE FROM push_devices WHERE token=? AND environment=? AND session_id=?').run(
		token,
		environment,
		session.id
	);
}

function inboxUIDIdentity(message: Message) {
	return `uid:${message.uidValidity}:${message.uid}`;
}
function inboxMessageIdentity(message: Message) {
	const identity = message.messageId
		? ['message-id', message.messageId]
		: ['envelope', message.fromAddress, message.to, message.subject, message.date];
	return `message:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

// Called only after a successful move, in the same transaction as the cached message update
export function silenceMovedInboxMessage(original: Message, moved?: Message) {
	db.query('INSERT OR IGNORE INTO push_silent_arrivals (account_id,identity) VALUES (?,?)').run(
		original.accountId,
		moved ? inboxUIDIdentity(moved) : inboxMessageIdentity(original)
	);
}

/** True for a message the user moved into the inbox themselves, before its marker is consumed */
export function isUserMovedInboxArrival(message: Message) {
	return !!one(
		'SELECT identity FROM push_silent_arrivals WHERE account_id=? AND identity IN (?,?)',
		message.accountId,
		inboxUIDIdentity(message),
		inboxMessageIdentity(message)
	);
}

// Called inside the mailbox transaction so the watermark and jobs commit together
export function queueInboxPushes(
	userId: string,
	accountId: string,
	validity: string,
	messages: Message[]
) {
	const previous = one<{ validity: string; uid: number }>(
		'SELECT * FROM push_checkpoints WHERE account_id=?',
		accountId
	);
	const maximum = Math.max(0, ...messages.map((message) => message.uid));
	const silent = new Set(
		all<{ identity: string }>(
			'SELECT identity FROM push_silent_arrivals WHERE account_id=?',
			accountId
		).map((row) => row.identity)
	);
	const consumed = new Set<string>();
	const silentMessageIDs = new Set<string>();
	for (const message of messages) {
		const uidIdentity = inboxUIDIdentity(message);
		const messageIdentity = inboxMessageIdentity(message);
		if (silent.has(uidIdentity) || silent.has(messageIdentity)) silentMessageIDs.add(message.id);
		if (silent.has(uidIdentity)) consumed.add(uidIdentity);
		if (silent.has(messageIdentity)) consumed.add(messageIdentity);
	}
	if (previous?.validity === validity) {
		const devices = all<{ id: string }>(
			`SELECT d.id FROM push_devices d JOIN sessions s ON s.id=d.session_id WHERE s.user_id=? AND s.expires>?`,
			userId,
			Date.now()
		);
		for (const message of messages) {
			if (
				message.uid <= previous.uid ||
				message.read ||
				message.folder !== 'inbox' ||
				silentMessageIDs.has(message.id)
			)
				continue;
			for (const device of devices)
				db.query(
					'INSERT OR IGNORE INTO push_jobs (device_id,message_id,created_at) VALUES (?,?,?)'
				).run(device.id, message.id, Date.now());
		}
	}
	// Retire exact UID markers once the watermark covers them, including arrivals outside the cached window
	for (const identity of silent) {
		if (!identity.startsWith('uid:')) continue;
		const [, markerValidity, uid] = identity.split(':');
		if (
			markerValidity !== validity ||
			Number(uid) <= Math.max(previous?.validity === validity ? previous.uid : 0, maximum)
		)
			consumed.add(identity);
	}
	for (const identity of consumed)
		db.query('DELETE FROM push_silent_arrivals WHERE account_id=? AND identity=?').run(
			accountId,
			identity
		);
	// First sync and UIDVALIDITY resets establish a baseline without alerting for old mail
	db.query(
		`INSERT INTO push_checkpoints VALUES (?,?,?) ON CONFLICT(account_id) DO UPDATE SET validity=excluded.validity,uid=excluded.uid`
	).run(
		accountId,
		validity,
		previous?.validity === validity ? Math.max(previous.uid, maximum) : maximum
	);
}

/** Asks every device that was alerted about these messages to remove the alert, now that they are read or moved */
export function queueReadPushes(messageIds: string[]) {
	const query = db.query('UPDATE push_alerts SET read_at=? WHERE message_id=? AND read_at IS NULL');
	for (const id of messageIds) query.run(Date.now(), id);
}

let providerToken: { value: string; expires: number } | undefined;
async function authorization() {
	if (providerToken && providerToken.expires > Date.now()) return providerToken.value;
	const credentials = pushCredentials();
	const key = await importPKCS8(credentials.privateKey!.replace(/\\n/g, '\n'), 'ES256');
	const value = await new SignJWT({})
		.setProtectedHeader({ alg: 'ES256', kid: credentials.keyId! })
		.setIssuer(credentials.teamId!)
		.setIssuedAt()
		.sign(key);
	providerToken = { value, expires: Date.now() + 50 * 60_000 };
	return value;
}

interface PushDevice {
	device_id: string;
	token: string;
	environment: string;
	updated_at: number;
}
interface PushJob extends PushDevice {
	id: number;
	message_id: string;
	attempts: number;
	data: string;
}
export interface PushResult {
	status: number;
	reason?: string;
	timestamp?: number;
}
function notificationSender(message: Message): string {
	const name = message.from.trim();
	if (name && !name.includes('@')) return name;
	// Some senders include the mailbox in their display name
	const displayName = name.match(/^"?([^<]+?)"?\s*<[^>]+>$/)?.[1]?.trim();
	if (displayName && !displayName.includes('@')) return displayName;
	const address = message.fromAddress.trim() || name;
	const localPart = address
		.split('@')[0]
		.replace(/[._-]+/g, ' ')
		.trim();
	return localPart || 'Unknown sender';
}

/** Unread inbox mail across every account of the user, shown as the app icon badge */
export function unreadInboxCount(userId: string) {
	return (
		one<{ count: number }>(
			`SELECT count(*) count FROM messages m WHERE m.user_id=? AND json_extract(m.data,'$.folder')='inbox' AND NOT json_extract(m.data,'$.read') AND NOT EXISTS (SELECT 1 FROM pending_moves p WHERE p.message_id=m.id)`,
			userId
		)?.count ?? 0
	);
}

export function notificationPayload(message: Message, badge?: number) {
	return {
		aps: {
			category: 'MAIL_MESSAGE',
			...(badge === undefined ? {} : { badge }),
			'mutable-content': 1,
			// Wakes the app in the background so it can save and index the message
			'content-available': 1,
			alert: {
				title: notificationSender(message).slice(0, 160),
				body: message.subject.slice(0, 240)
			},
			sound: 'default',
			'thread-id': message.accountId
		},
		messageId: message.id,
		sender: {
			name: notificationSender(message).slice(0, 160),
			address: message.fromAddress.trim().slice(0, 320),
			websiteIconDomains: websiteIconDomains(message.fromAddress)
		}
	};
}

/** Silent push, which APNs only accepts without an alert, sound or badge */
export function readPayload(messageIds: string[]) {
	return { aps: { 'content-available': 1 }, readMessageIds: messageIds };
}

export async function sendReadPush(device: PushDevice, messageIds: string[]): Promise<PushResult> {
	return post(device, readPayload(messageIds), {
		'apns-push-type': 'background',
		'apns-priority': '5',
		'apns-expiration': String(Math.floor((Date.now() + READ_PUSH_LIFETIME) / 1000))
	});
}

export async function sendPush(job: PushJob): Promise<PushResult> {
	const owner = one<{ user_id: string }>(
		`SELECT s.user_id FROM push_devices d JOIN sessions s ON s.id=d.session_id JOIN push_jobs j ON j.device_id=d.id WHERE j.id=? AND d.id=? AND s.expires>?`,
		job.id,
		job.device_id,
		Date.now()
	);
	if (!owner) return { status: 200 };
	const message: Message = JSON.parse(job.data);
	return post(job, notificationPayload(message, unreadInboxCount(owner.user_id)), {
		'apns-push-type': 'alert',
		'apns-priority': '10',
		'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600),
		'apns-collapse-id': createHash('sha256').update(message.id).digest('hex')
	});
}

async function post(
	device: PushDevice,
	payload: object,
	headers: Record<string, string>
): Promise<PushResult> {
	const auth = await authorization();
	return new Promise((resolve, reject) => {
		const client = connect(
			device.environment === 'production'
				? 'https://api.push.apple.com'
				: 'https://api.sandbox.push.apple.com'
		);
		const timer = setTimeout(() => {
			client.destroy();
			reject(new Error('APNs timeout'));
		}, 15_000);
		const finish = () => {
			clearTimeout(timer);
			client.close();
		};
		client.on('error', (error) => {
			finish();
			reject(error);
		});
		const request = client.request({
			':method': 'POST',
			':path': `/3/device/${device.token}`,
			authorization: `bearer ${auth}`,
			'apns-topic': process.env.APNS_TOPIC!,
			...headers
		});
		let status = 0;
		let body = '';
		request.on('response', (headers) => {
			status = Number(headers[':status']);
		});
		request.setEncoding('utf8');
		request.on('data', (chunk) => {
			body += chunk;
		});
		request.on('error', (error) => {
			finish();
			reject(error);
		});
		request.on('end', () => {
			finish();
			try {
				resolve({ ...JSON.parse(body || '{}'), status });
			} catch {
				reject(new Error('Invalid APNs response'));
			}
		});
		request.end(JSON.stringify(payload));
	});
}

/** Handles failures shared by alerts and read pushes, returning false when the device is gone */
function recordFailure(device: PushDevice, result: PushResult, attempts: number) {
	if (['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered'].includes(result.reason || '')) {
		db.query('DELETE FROM push_devices WHERE id=? AND updated_at<=?').run(
			device.device_id,
			result.timestamp ?? device.updated_at
		);
		return false;
	}
	if (result.reason === 'ExpiredProviderToken') providerToken = undefined;
	console.warn('APNs delivery failed', {
		status: result.status,
		reason: result.reason,
		attempt: attempts + 1
	});
	return true;
}
function retryTime(attempts: number) {
	return Date.now() + Math.min(300_000, 5000 * 2 ** Math.min(attempts, 6));
}

const READ_PUSH_LIFETIME = 86_400_000;
const ALERT_LIFETIME = 30 * 86_400_000;
// Keeps the payload under the 4 KB APNs limit
const READ_PUSH_BYTES = 3500;

/**
 * Sends one silent push per device covering all its read messages, since iOS throttles silent pushes
 * Bulk moves reach the provider one by one, so pushes wait for the user's queue instead of being split across it
 */
async function deliverReadPushes(
	send: (device: PushDevice, messageIds: string[]) => Promise<PushResult>
) {
	db.query('DELETE FROM push_alerts WHERE sent_at<? OR read_at<?').run(
		Date.now() - ALERT_LIFETIME,
		Date.now() - READ_PUSH_LIFETIME
	);
	const rows = all<PushDevice & { message_id: string; attempts: number }>(
		`SELECT a.device_id,a.message_id,a.attempts,d.token,d.environment,d.updated_at FROM push_alerts a JOIN push_devices d ON d.id=a.device_id JOIN sessions s ON s.id=d.session_id WHERE a.read_at IS NOT NULL AND a.next_attempt<=? AND s.expires>? AND NOT EXISTS (SELECT 1 FROM pending_moves p WHERE p.user_id=s.user_id) ORDER BY a.read_at`,
		Date.now(),
		Date.now()
	);
	for (const [deviceId, alerts] of Map.groupBy(rows, (row) => row.device_id)) {
		const batch: typeof alerts = [];
		let bytes = 0;
		for (const alert of alerts) {
			bytes += Buffer.byteLength(JSON.stringify(alert.message_id)) + 1;
			if (batch.length && bytes > READ_PUSH_BYTES) break;
			batch.push(alert);
		}
		const device = batch[0];
		// Signing out during an earlier delivery revokes the rest
		if (!one('SELECT id FROM push_devices WHERE id=?', deviceId)) continue;
		let result: PushResult;
		try {
			result = await send(
				device,
				batch.map((alert) => alert.message_id)
			);
		} catch {
			result = { status: 0, reason: 'TransportError' };
		}
		const retry = result.status !== 200 && recordFailure(device, result, device.attempts);
		db.transaction(() => {
			for (const { message_id, attempts } of batch)
				if (retry)
					db.query(
						'UPDATE push_alerts SET attempts=attempts+1,next_attempt=? WHERE device_id=? AND message_id=?'
					).run(retryTime(attempts), deviceId, message_id);
				else
					db.query('DELETE FROM push_alerts WHERE device_id=? AND message_id=?').run(
						deviceId,
						message_id
					);
		})();
	}
}

export async function deliverPushes(
	send: (job: PushJob) => Promise<PushResult> = sendPush,
	sendRead: (device: PushDevice, messageIds: string[]) => Promise<PushResult> = sendReadPush
) {
	db.query('DELETE FROM push_jobs WHERE created_at<?').run(Date.now() - 3600_000);
	const jobs = all<PushJob>(
		`SELECT j.*,d.token,d.environment,d.updated_at,m.data FROM push_jobs j JOIN push_devices d ON d.id=j.device_id JOIN sessions s ON s.id=d.session_id JOIN messages m ON m.id=j.message_id WHERE j.next_attempt<=? AND s.expires>? LIMIT 50`,
		Date.now(),
		Date.now()
	);
	for (const queued of jobs) {
		// Re-read after each awaited delivery to honor revocation and read/trash changes
		const job = one<PushJob>(
			`SELECT j.*,d.token,d.environment,d.updated_at,m.data FROM push_jobs j JOIN push_devices d ON d.id=j.device_id JOIN sessions s ON s.id=d.session_id JOIN messages m ON m.id=j.message_id WHERE j.id=? AND s.expires>?`,
			queued.id,
			Date.now()
		);
		if (!job) continue;
		const message: Message = JSON.parse(job.data);
		if (
			message.read ||
			message.folder !== 'inbox' ||
			one('SELECT message_id FROM pending_moves WHERE message_id=?', message.id)
		) {
			db.query('DELETE FROM push_jobs WHERE id=?').run(job.id);
			continue;
		}
		// Recorded before sending, so a read during delivery or an ambiguous failure still removes the alert
		db.query('INSERT OR IGNORE INTO push_alerts (device_id,message_id,sent_at) VALUES (?,?,?)').run(
			job.device_id,
			job.message_id,
			Date.now()
		);
		let result: PushResult;
		try {
			result = await send(job);
		} catch {
			result = { status: 0, reason: 'TransportError' };
		}
		if (result.status === 200 || !recordFailure(job, result, job.attempts))
			db.query('DELETE FROM push_jobs WHERE id=?').run(job.id);
		else
			db.query('UPDATE push_jobs SET attempts=attempts+1,next_attempt=? WHERE id=?').run(
				retryTime(job.attempts),
				job.id
			);
	}
	await deliverReadPushes(sendRead);
}

export function startPushWorker() {
	let busy = false;
	const timer = setInterval(async () => {
		if (busy || !pushConfigured()) return;
		busy = true;
		try {
			await deliverPushes();
		} catch {
			console.error('APNs queue processing failed');
		} finally {
			busy = false;
		}
	}, 5000);
	timer.unref?.();
	return () => clearInterval(timer);
}
