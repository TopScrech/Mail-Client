import { registerPushDevice, unregisterPushDevice } from '$lib/server/push';
import {
	mailProvider,
	oauthConfigured,
	mailOAuthStart,
	mailOAuthCallback,
	mailOAuthNativeTicket,
	redeemNativeTicket,
	storeNativeResult,
	redeemNativeResult,
	nativeCallback
} from '$lib/server/mail-oauth';
import { json, type RequestEvent } from '@sveltejs/kit';
import { accountColors } from '$lib/types';
import { ApiError, assert, origin, appleConfigured, allowedHosts } from '$lib/server/config';
import { db, one, all, limit, cleanup, bump, snapshot, type User } from '$lib/server/db';
import {
	session,
	requireSession,
	profile,
	appleStart,
	appleCallback,
	appleNativeOptions,
	appleNativeVerify,
	passkeyOptions,
	passkeyVerify,
	appleLinkOptions,
	appleLinkVerify,
	appleUnlinkOptions,
	appleUnlinkVerify,
	removePasskey
} from '$lib/server/auth';
import {
	serialized,
	connectAccount,
	syncAccount,
	updateMessage,
	permanentlyDeleteMessage,
	permanentlyDeleteMessages,
	updateMessageFlags,
	queueMessageMove,
	queueMessageMoves,
	processPendingMoves,
	attachment,
	messageSource,
	send
} from '$lib/server/mail';
import type { Draft, Folder } from '$lib/types';
import { hash } from '$lib/server/crypto';
import { blockSender, blockedInboxMessages, unblockSender } from '$lib/server/blocked-senders';
import { closeSessionStreams, eventStream } from '$lib/server/event-stream';
async function body(event: RequestEvent) {
	try {
		return await event.request.json();
	} catch {
		throw new ApiError(400, 'Invalid JSON request');
	}
}
function oauthAccount(email: string, provider: 'google' | 'microsoft') {
	return {
		email,
		name: email,
		imapHost: provider === 'google' ? 'imap.gmail.com' : 'outlook.office365.com',
		smtpHost: provider === 'google' ? 'smtp.gmail.com' : 'smtp.office365.com',
		smtpPort: provider === 'google' ? 465 : 587
	};
}
async function dispatch(event: RequestEvent): Promise<Response> {
	const path = event.params.path || '';
	const method = event.request.method;
	const current = session(event);
	if (method !== 'GET' && path !== 'auth/apple/callback') {
		const source = event.request.headers.get('origin');
		assert(
			source ? source === origin : !current || event.request.headers.has('authorization'),
			'Request origin is not allowed',
			403
		);
	}
	if (path.startsWith('auth/')) {
		cleanup();
		limit(`auth:${hash(event.getClientAddress())}`, 30);
	}
	if (path === 'config' && method === 'GET')
		return json({
			appleEnabled: appleConfigured(),
			mailHosts: allowedHosts(),
			mailOAuth: { google: oauthConfigured('google'), microsoft: oauthConfigured('microsoft') }
		});
	if (path === 'auth/apple/start' && method === 'GET')
		return new Response(null, { status: 302, headers: { location: appleStart(event) } });
	if (path === 'auth/apple/callback' && method === 'POST')
		return new Response(null, { status: 303, headers: { location: await appleCallback(event) } });
	if (path === 'auth/apple/native/options' && method === 'POST') return json(appleNativeOptions());
	if (path === 'auth/apple/native' && method === 'POST')
		return json(await appleNativeVerify(event, await body(event)));
	if (path === 'auth/passkey/login/options' && method === 'POST')
		return json(await passkeyOptions(event, false, (await body(event)).native === true));
	if (path === 'auth/passkey/login/verify' && method === 'POST')
		return json(await passkeyVerify(event, false, await body(event)));
	if (path.startsWith('mail/oauth/') && method === 'GET') {
		const [, , providerName, operation] = path.split('/');
		const provider = mailProvider(providerName);
		if (operation === 'start') {
			const ticket = event.url.searchParams.get('ticket');
			const nativeSession = ticket ? redeemNativeTicket(ticket, provider) : undefined;
			if (!nativeSession) limit(`connect:${requireSession(event).user_id}`, 10, 3600_000);
			return new Response(null, {
				status: 302,
				headers: { location: mailOAuthStart(event, provider, nativeSession) }
			});
		}
		if (operation === 'callback') {
			const { email, credentials, userId, sessionId, native } = await mailOAuthCallback(
				event,
				provider
			);
			if (native) {
				event.cookies.delete('mail_oauth_native', { path: '/' });
				const code = storeNativeResult(sessionId, email, credentials);
				return new Response(null, {
					status: 303,
					headers: { location: `${nativeCallback}?code=${encodeURIComponent(code)}` }
				});
			}
			await serialized(userId, async () => {
				await connectAccount(userId, oauthAccount(email, provider), credentials);
			});
			return new Response(null, { status: 303, headers: { location: '/?mailConnected=1' } });
		}
	}
	const auth = requireSession(event);
	const uid = auth.user_id;
	if (path === 'push/devices' && method === 'PUT') {
		limit(`push:${uid}`, 60);
		return json(registerPushDevice(auth, await body(event)));
	}
	if (path === 'push/devices' && method === 'DELETE') {
		unregisterPushDevice(auth, await body(event));
		return json({ ok: true });
	}
	if (path === 'events' && method === 'GET') return eventStream(event, auth);
	if (path === 'sync' && method === 'GET') void processPendingMoves(uid).catch(() => {});
	if (path === 'me' && method === 'GET') return json(profile(event));
	if (path === 'auth/apple/link/options' && method === 'POST') {
		limit(`apple-link:${auth.id}`, 10, 300_000);
		return json(appleLinkOptions(event));
	}
	if (path === 'auth/apple/link/verify' && method === 'POST') {
		limit(`apple-link-verify:${auth.id}`, 10, 300_000);
		return json(await appleLinkVerify(event, await body(event)));
	}
	if (path === 'auth/apple/unlink/options' && method === 'POST') {
		limit(`apple-unlink:${auth.id}`, 10, 300_000);
		return json(await appleUnlinkOptions(event));
	}
	if (path === 'auth/apple/unlink/verify' && method === 'POST') {
		limit(`apple-unlink-verify:${auth.id}`, 10, 300_000);
		return json(await appleUnlinkVerify(event, await body(event)));
	}
	if (path === 'auth/passkey/register/options' && method === 'POST')
		return json(await passkeyOptions(event, true, false));
	if (path === 'auth/passkey/register/verify' && method === 'POST')
		return json(await passkeyVerify(event, true, await body(event)));
	if (path === 'auth/logout' && method === 'POST') {
		db.query('DELETE FROM sessions WHERE id=?').run(auth.id);
		closeSessionStreams(auth.id);
		event.cookies.delete('session', { path: '/' });
		return json({ ok: true });
	}
	if (path.startsWith('sessions/') && method === 'DELETE') {
		const id = path.slice(9);
		db.query('DELETE FROM sessions WHERE id=? AND user_id=?').run(id, uid);
		if (!one('SELECT id FROM sessions WHERE id=?', id)) closeSessionStreams(id);
		if (id === auth.id) event.cookies.delete('session', { path: '/' });
		return json({ ok: true });
	}
	if (path.startsWith('passkeys/') && method === 'DELETE') {
		removePasskey(event, path.slice(9));
		return json({ ok: true });
	}
	if (path === 'sync' && method === 'GET') {
		const revision = one<User>('SELECT revision FROM users WHERE id=?', uid)!.revision;
		if (event.url.searchParams.get('since') === String(revision))
			return new Response(null, { status: 204 });
		return json(snapshot(uid));
	}
	if (path === 'mail/oauth/native/complete' && method === 'POST') {
		limit(`connect:${uid}`, 10, 3600_000);
		const { code } = await body(event);
		assert(typeof code === 'string' && code.length > 0, 'Missing mail authorization code');
		const { email, credentials } = redeemNativeResult(code, auth.id);
		const provider = credentials.oauth!.provider;
		return json(
			await serialized(uid, () => connectAccount(uid, oauthAccount(email, provider), credentials)),
			{ status: 201 }
		);
	}
	if (/^mail\/oauth\/[^/]+\/native$/.test(path) && method === 'POST') {
		limit(`connect:${uid}`, 10, 3600_000);
		return json({ url: mailOAuthNativeTicket(auth.id, mailProvider(path.split('/')[2])) });
	}
	if (path === 'accounts' && method === 'POST') {
		limit(`connect:${uid}`, 10, 3600_000);
		const input = await body(event);
		return json(await serialized(uid, () => connectAccount(uid, input)), { status: 201 });
	}
	if (/^accounts\/[^/]+\/reconnect$/.test(path) && method === 'POST') {
		limit(`connect:${uid}`, 10, 3600_000);
		const input = await body(event);
		return json(
			await serialized(uid, () => connectAccount(uid, input, undefined, path.split('/')[1]))
		);
	}
	if (path.startsWith('accounts/') && method === 'PATCH') {
		const { name, color } = await body(event);
		assert(name !== undefined || color !== undefined, 'Nothing to update');
		assert(
			name === undefined ||
				(typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 100),
			'Account label must be between 1 and 100 characters'
		);
		assert(
			color === undefined || color === null || accountColors.includes(color),
			'Choose a supported account color'
		);
		return serialized(uid, async () => {
			const id = path.slice(9);
			const account = one<{ data: string }>(
				'SELECT data FROM accounts WHERE id=? AND user_id=?',
				id,
				uid
			);
			assert(account, 'Account not found', 404);
			db.transaction(() => {
				db.query('UPDATE accounts SET data=? WHERE id=? AND user_id=?').run(
					JSON.stringify({
						...JSON.parse(account.data),
						...(name === undefined ? {} : { name: name.trim() }),
						...(color === undefined ? {} : { color })
					}),
					id,
					uid
				);
				bump(uid);
			})();
			return json(snapshot(uid));
		});
	}
	if (path.startsWith('accounts/') && method === 'DELETE')
		return serialized(uid, async () => {
			const id = path.slice(9);
			db.transaction(() => {
				db.query('DELETE FROM accounts WHERE id=? AND user_id=?').run(id, uid);
				for (const row of all<{ id: string; data: string }>(
					'SELECT id,data FROM drafts WHERE user_id=?',
					uid
				))
					if (JSON.parse(row.data).accountId === id)
						db.query('DELETE FROM drafts WHERE id=? AND user_id=?').run(row.id, uid);
				bump(uid);
			})();
			return json({ ok: true });
		});
	if (path === 'mail/sync' && method === 'POST') {
		limit(`mail-sync:${uid}`, 6);
		const { accountId } = await body(event);
		const ids = all<{ id: string }>('SELECT id FROM accounts WHERE user_id=?', uid)
			.map((x) => x.id)
			.filter((x) => !accountId || x === accountId);
		const errors: string[] = [];
		// Accounts use separate connections and rows, so they sync side by side instead of one after another
		await serialized(uid, () =>
			Promise.all(
				ids.map((id) =>
					syncAccount(uid, id).catch((e) => {
						errors.push(e instanceof ApiError ? e.message : 'Sync failed');
					})
				)
			)
		);
		return json({ ...snapshot(uid), errors });
	}
	if (path === 'messages' && method === 'PATCH') {
		limit(`mail-action:${uid}`, 60);
		const input = await body(event);
		assert(typeof input.id === 'string', 'Missing message');
		if (input.permanentlyDelete !== undefined) {
			assert(
				input.permanentlyDelete === true &&
					input.folder === undefined &&
					input.read === undefined &&
					input.starred === undefined,
				'Permanent deletion cannot be combined with other changes'
			);
			return serialized(uid, async () => {
				await permanentlyDeleteMessage(uid, input.id);
				return json({ ok: true, ...snapshot(uid) });
			});
		}
		const change: { read?: boolean; starred?: boolean; folder?: Folder } = {};
		if (typeof input.read === 'boolean') change.read = input.read;
		if (typeof input.starred === 'boolean') change.starred = input.starred;
		if (input.folder) {
			assert(['inbox', 'archive', 'junk', 'trash'].includes(input.folder), 'Invalid destination');
			change.folder = input.folder;
			queueMessageMove(uid, input.id, { ...change, folder: input.folder });
			void processPendingMoves(uid).catch(() => {});
			return json({ ok: true, pending: true, ...snapshot(uid) }, { status: 202 });
		}
		return serialized(uid, async () => {
			await updateMessage(uid, input.id, change);
			return json({ ok: true, ...snapshot(uid) });
		});
	}
	if (path === 'messages/bulk' && method === 'PATCH') {
		limit(`mail-action:${uid}`, 60);
		const input = await body(event);
		assert(
			Array.isArray(input.ids) &&
				input.ids.length > 0 &&
				input.ids.length <= 1000 &&
				input.ids.every((id: unknown) => typeof id === 'string'),
			'Invalid message selection'
		);
		const ids: string[] = [...new Set<string>(input.ids)];
		if (input.permanentlyDelete !== undefined) {
			assert(
				input.permanentlyDelete === true &&
					input.folder === undefined &&
					input.read === undefined &&
					input.starred === undefined,
				'Permanent deletion cannot be combined with other changes'
			);
			return serialized(uid, async () => {
				const errors = await permanentlyDeleteMessages(uid, ids);
				return json({ ok: !errors.length, ...snapshot(uid), errors });
			});
		}
		const change: { read?: boolean; starred?: boolean } = {};
		if (typeof input.read === 'boolean') change.read = input.read;
		if (typeof input.starred === 'boolean') change.starred = input.starred;
		if (input.folder) {
			assert(['inbox', 'archive', 'junk', 'trash'].includes(input.folder), 'Invalid destination');
			queueMessageMoves(uid, ids, { ...change, folder: input.folder });
			void processPendingMoves(uid).catch(() => {});
			return json({ ok: true, pending: true, ...snapshot(uid) }, { status: 202 });
		}
		assert(Object.keys(change).length, 'No message changes');
		return serialized(uid, async () => {
			const errors = await updateMessageFlags(uid, ids, change);
			return json({ ok: !errors.length, ...snapshot(uid), errors });
		});
	}
	if (path === 'blocked-senders' && method === 'POST') {
		limit(`blocked-senders:${uid}`, 60);
		const sender = blockSender(uid, (await body(event)).sender);
		// Mail already in the inbox follows the block, so the sender disappears everywhere at once
		const existing = blockedInboxMessages(uid, sender);
		if (existing.length) {
			queueMessageMoves(
				uid,
				existing.map((message) => message.id),
				{ folder: 'trash', read: true }
			);
			void processPendingMoves(uid).catch(() => {});
		}
		return json({ ok: true, ...snapshot(uid) });
	}
	if (path === 'blocked-senders' && method === 'DELETE') {
		limit(`blocked-senders:${uid}`, 60);
		unblockSender(uid, (await body(event)).sender);
		return json({ ok: true, ...snapshot(uid) });
	}
	if (path === 'messages/source' && method === 'GET') {
		limit(`message-source:${uid}`, 30);
		const source = await serialized(uid, () =>
			messageSource(uid, event.url.searchParams.get('id') || '')
		);
		return new Response(new Uint8Array(source), {
			headers: {
				'content-type': 'text/plain; charset=utf-8',
				'cache-control': 'no-store',
				'x-content-type-options': 'nosniff'
			}
		});
	}
	if (path === 'attachment' && method === 'GET') {
		limit(`attachment:${uid}`, 30);
		const file = await serialized(uid, () =>
			attachment(
				uid,
				event.url.searchParams.get('id') || '',
				Number(event.url.searchParams.get('index'))
			)
		);
		return new Response(new Uint8Array(file.content), {
			headers: {
				'content-type': 'application/octet-stream',
				'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename || 'attachment')}`,
				'x-content-type-options': 'nosniff'
			}
		});
	}
	if (path === 'drafts' && method === 'PUT') {
		const { draft } = await body(event);
		assert(
			draft &&
				typeof draft.id === 'string' &&
				draft.id.length <= 100 &&
				typeof draft.accountId === 'string',
			'Invalid draft'
		);
		for (const key of ['to', 'subject', 'text'])
			assert(
				typeof draft[key] === 'string' && draft[key].length <= (key === 'text' ? 200_000 : 2000),
				'Invalid draft'
			);
		assert(
			!draft.replyTo || (typeof draft.replyTo === 'string' && draft.replyTo.length <= 1000),
			'Invalid reply'
		);
		db.transaction(() => {
			assert(
				one('SELECT id FROM accounts WHERE id=? AND user_id=?', draft.accountId, uid),
				'Choose a connected account'
			);
			const existing = one<{ user_id: string; data: string }>(
				'SELECT user_id,data FROM drafts WHERE id=?',
				draft.id
			);
			assert(!existing || existing.user_id === uid, 'Invalid draft', 404);
			assert(
				existing ? JSON.parse(existing.data).updatedAt === draft.updatedAt : draft.updatedAt === '',
				'This draft changed on another device — your text is still here, copy it before reopening the latest draft',
				409
			);
			const clean: Draft = {
				id: draft.id,
				accountId: draft.accountId,
				to: draft.to,
				subject: draft.subject,
				text: draft.text,
				replyTo: draft.replyTo,
				updatedAt: new Date().toISOString()
			};
			db.query(
				'INSERT INTO drafts VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE user_id=excluded.user_id'
			).run(clean.id, uid, JSON.stringify(clean));
			bump(uid);
		})();
		return json(snapshot(uid));
	}
	if (path.startsWith('drafts/') && method === 'DELETE') {
		db.transaction(() => {
			db.query('DELETE FROM drafts WHERE id=? AND user_id=?').run(path.slice(7), uid);
			bump(uid);
		})();
		return json({ ok: true });
	}
	if (path === 'send' && method === 'POST') {
		limit(`send:${uid}`, 30, 3600_000);
		const form = await event.request.formData();
		let draft: Draft;
		try {
			draft = JSON.parse(String(form.get('draft')));
		} catch {
			throw new ApiError(400, 'Invalid message');
		}
		assert(
			draft &&
				['id', 'accountId', 'to', 'subject', 'text'].every(
					(x) => typeof (draft as unknown as Record<string, unknown>)[x] === 'string'
				),
			'Invalid message'
		);
		assert(
			draft.id.length <= 100 &&
				draft.accountId.length <= 100 &&
				(!draft.replyTo || (typeof draft.replyTo === 'string' && draft.replyTo.length <= 1000)),
			'Invalid message'
		);
		const requestId = String(form.get('requestId') || '');
		assert(/^[a-f0-9-]{36}$/.test(requestId), 'Missing delivery identifier');
		const uploads = form.getAll('files');
		assert(uploads.length <= 10, 'Attach up to 10 files');
		let size = 0;
		const files: { filename: string; content: Buffer }[] = [];
		for (const file of uploads) {
			assert(file instanceof File, 'Invalid attachment');
			size += file.size;
			assert(size <= 15 * 1024 * 1024, 'Attachments must total less than 15 MB', 413);
			files.push({ filename: file.name, content: Buffer.from(await file.arrayBuffer()) });
		}
		return json(await serialized(uid, () => send(uid, draft, files, `${requestId}`)));
	}
	throw new ApiError(404, 'Endpoint not found');
}
async function handle(event: RequestEvent) {
	try {
		if (event.request.body) {
			const maximum = event.request.headers.get('content-type')?.startsWith('multipart/form-data')
				? 16 * 1024 * 1024
				: 1024 * 1024;
			assert(
				Number(event.request.headers.get('content-length') || 0) <= maximum,
				'Request is too large',
				413
			);
			const reader = event.request.body.getReader();
			const chunks: Uint8Array[] = [];
			let length = 0;
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				length += value.length;
				if (length > maximum) {
					await reader.cancel();
					throw new ApiError(413, 'Request is too large');
				}
				chunks.push(value);
			}
			const data = new Uint8Array(length);
			let offset = 0;
			for (const chunk of chunks) {
				data.set(chunk, offset);
				offset += chunk.length;
			}
			event.request = new Request(event.request.url, {
				method: event.request.method,
				headers: event.request.headers,
				body: data
			});
		}
		const response = await dispatch(event);
		if (!response.headers.has('cache-control')) response.headers.set('cache-control', 'no-store');
		return response;
	} catch (error) {
		const status = error instanceof ApiError ? error.status : 500;
		const message =
			error instanceof ApiError ? error.message : 'The request could not be completed';
		if (event.request.method === 'GET' && event.params.path?.startsWith('mail/oauth/')) {
			const native =
				event.url.searchParams.has('ticket') || event.cookies.get('mail_oauth_native') === '1';
			if (native) event.cookies.delete('mail_oauth_native', { path: '/' });
			return new Response(null, {
				status: 303,
				headers: {
					location: native
						? `${nativeCallback}?error=${encodeURIComponent(message)}`
						: `/?mailError=${encodeURIComponent(message)}`,
					'cache-control': 'no-store'
				}
			});
		}
		if (event.params.path === 'auth/apple/callback')
			return new Response(null, {
				status: 303,
				headers: {
					location: `/?authError=${encodeURIComponent(message)}`,
					'cache-control': 'no-store'
				}
			});
		return json({ error: message }, { status, headers: { 'cache-control': 'no-store' } });
	}
}
export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
