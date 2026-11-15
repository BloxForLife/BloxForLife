// GET  /api/guestbook  -> the public wall (recent notes + reactions)
// POST /api/guestbook  -> sign the guestbook
// (per-note edit/delete/react live in guestbook/[id].js)
import crypto from 'crypto';
import { readSession, OWNER_DISCORD_ID } from './_session.js';
import { redisConfigured, redisCommand, redisPipeline } from './_redis.js';
import { getClientIp, hashIp } from './_ip.js';
import { reactionsKey, reactorKey, summarizeReactions, PINNED_KEY } from './_reactions.js';
import { isBanned, logBlocked } from './_bans.js';
import { containsSlur } from './_filter.js';

const GUESTBOOK_ENABLED = true;

const RATE_LIMIT_SECONDS = 12 * 60 * 60; // 12 hours
const IP_HASH_SALT = process.env.IP_HASH_SALT || 'bloxforlife-default-salt';
const WALL_MAX_ENTRIES = 50; // how many recent notes are kept
const WALL_LIMIT = 20;       // how many the page shows

function hashToken(token) {
    return crypto.createHash('sha256').update(IP_HASH_SALT + token).digest('hex');
}

// ---------- GET: the wall ----------

// One-time upgrade for notes posted before per-note ids/edit-tokens existed
// (the old schema was a plain list at "guestbook_wall"). Gives each a fresh
// id with no edit token, so only admin can manage them, then clears the old key.
async function migrateLegacyEntries() {
    const legacy = await redisCommand(['LRANGE', 'guestbook_wall', '0', '-1']);
    if (!Array.isArray(legacy) || !legacy.length) return;

    for (const item of legacy) {
        try {
            const parsed = JSON.parse(item);
            if (typeof parsed.name !== 'string' || typeof parsed.message !== 'string') continue;
            const id = crypto.randomUUID();
            const ts = parsed.ts || Date.now();
            const entry = JSON.stringify({ name: parsed.name, message: parsed.message, ts, editTokenHash: null });
            await redisCommand(['HSET', 'guestbook_entries', id, entry]);
            await redisCommand(['ZADD', 'guestbook_wall_index', String(ts), id]);
        } catch {
            // skip malformed legacy entries
        }
    }

    await redisCommand(['DEL', 'guestbook_wall']);
}

async function wall(req, res) {
    if (!redisConfigured()) {
        return res.status(200).json({ entries: [] });
    }

    try {
        const indexCount = await redisCommand(['ZCARD', 'guestbook_wall_index']);
        if (!indexCount) await migrateLegacyEntries();

        const [recent, pinnedRaw] = await redisPipeline([
            ['ZREVRANGE', 'guestbook_wall_index', '0', String(WALL_LIMIT - 1)],
            ['SMEMBERS', PINNED_KEY]
        ]);
        // Pinned notes always show, first, even once they'd have scrolled off.
        const pinned = new Set(Array.isArray(pinnedRaw) ? pinnedRaw : []);
        const ids = [...pinned, ...(Array.isArray(recent) ? recent : []).filter((id) => !pinned.has(id))];
        if (!ids.length) {
            return res.status(200).json({ entries: [] });
        }

        const [raw, ...reactionHashes] = await redisPipeline([
            ['HMGET', 'guestbook_entries', ...ids],
            ...ids.map((id) => ['HGETALL', reactionsKey(id)])
        ]);
        const viewer = reactorKey(req);

        const entries = ids
            .map((id, i) => {
                const item = raw?.[i];
                if (!item) return null;
                try {
                    const parsed = JSON.parse(item);
                    if (typeof parsed.name !== 'string' || typeof parsed.message !== 'string') return null;
                    return {
                        id,
                        name: parsed.name,
                        message: parsed.message,
                        ts: parsed.ts || null,
                        editedTs: parsed.editedTs || null,
                        discordId: parsed.discordId || null,
                        avatar: parsed.discordAvatar || null,
                        pinned: pinned.has(id),
                        reactions: summarizeReactions(reactionHashes[i], viewer)
                    };
                } catch {
                    return null;
                }
            })
            .filter(Boolean)
            // Pinned first (newest pinned on top); the rest are already newest-first.
            .sort((a, b) => (b.pinned - a.pinned) || (a.pinned ? (b.ts || 0) - (a.ts || 0) : 0));

        return res.status(200).json({ entries });
    } catch {
        return res.status(200).json({ entries: [] });
    }
}

// ---------- POST: sign it ----------

// Atomic "set only if not already set" against Upstash Redis via its REST API.
async function checkAndSetRateLimit(ipHash) {
    if (!redisConfigured()) return { allowed: true };
    const result = await redisCommand(['SET', `guestbook_rl:${ipHash}`, '1', 'EX', String(RATE_LIMIT_SECONDS), 'NX']);
    return { allowed: result === 'OK' };
}

// Drops the oldest entries once the wall grows past WALL_MAX_ENTRIES.
async function trimWall() {
    const count = await redisCommand(['ZCARD', 'guestbook_wall_index']);
    if (!count || count <= WALL_MAX_ENTRIES) return;

    const popped = await redisCommand(['ZPOPMIN', 'guestbook_wall_index', String(count - WALL_MAX_ENTRIES)]);
    if (!Array.isArray(popped) || !popped.length) return;

    // Pinned notes are never trimmed — put any that got popped straight back.
    const pinnedRaw = await redisCommand(['SMEMBERS', PINNED_KEY]);
    const pinned = new Set(Array.isArray(pinnedRaw) ? pinnedRaw : []);
    const ids = [];
    for (let i = 0; i < popped.length; i += 2) {
        if (pinned.has(popped[i])) {
            await redisCommand(['ZADD', 'guestbook_wall_index', String(popped[i + 1]), popped[i]]);
        } else {
            ids.push(popped[i]);
        }
    }
    if (ids.length) await redisCommand(['HDEL', 'guestbook_entries', ...ids]);
}

// Stores the note keyed by a fresh id (guestbook_entries hash) plus its position
// on the wall (guestbook_wall_index sorted set, scored by time). Returns an
// edit token whose hash is stored alongside the note — a fallback way for an
// anonymous submitter to prove ownership later. A logged-in submitter's
// Discord id is stored too, which works as ownership proof across browsers.
// The IP hash is kept (never shown publicly) so the owner can ban an author.
async function createEntry(name, message, discordUser, ipHash) {
    if (!redisConfigured()) return null;

    const id = crypto.randomUUID();
    const editToken = crypto.randomBytes(24).toString('hex');
    const ts = Date.now();

    const entry = JSON.stringify({
        name,
        message,
        ts,
        ipHash,
        editTokenHash: hashToken(editToken),
        discordId: discordUser?.id || null,
        discordName: discordUser?.name || null,
        discordAvatar: discordUser?.avatar || null
    });
    await redisCommand(['HSET', 'guestbook_entries', id, entry]);
    await redisCommand(['ZADD', 'guestbook_wall_index', String(ts), id]);
    await trimWall();
    await redisCommand(['INCR', 'guestbook_version']);

    return { id, editToken };
}

async function sign(req, res) {
    if (!GUESTBOOK_ENABLED) {
        return res.status(503).json({ error: 'Guestbook is temporarily closed' });
    }

    const { name, message } = req.body || {};
    if (!name || !message || typeof name !== 'string' || typeof message !== 'string') {
        return res.status(400).json({ error: 'Missing name or message' });
    }
    if (name.length > 40 || message.length > 300) {
        return res.status(400).json({ error: 'Too long' });
    }

    if (await isBanned(req)) {
        return res.status(403).json({ error: 'Blocked' });
    }
    if (containsSlur(name) || containsSlur(message)) {
        await logBlocked(req, { where: 'guestbook', name: containsSlur(name) ? null : name });
        return res.status(400).json({ error: "That's not allowed here." });
    }

    const ipHash = hashIp(getClientIp(req));
    const discordUser = readSession(req);
    const isOwner = discordUser?.id === OWNER_DISCORD_ID;

    if (!isOwner) {
        const { allowed } = await checkAndSetRateLimit(ipHash);
        if (!allowed) {
            return res.status(429).json({ error: 'You can sign the guestbook again in a bit' });
        }
    }

    const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
    if (!webhookUrl) {
        return res.status(500).json({ error: 'Webhook not configured' });
    }

    try {
        const discordRes = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                embeds: [{
                    title: 'New guestbook entry on bloxforlife.com',
                    fields: [
                        { name: 'From', value: name },
                        { name: 'Message', value: message },
                        { name: 'IP hash', value: ipHash, inline: true },
                        { name: 'Discord', value: discordUser ? `${discordUser.name} (${discordUser.id})` : 'Not logged in', inline: true }
                    ],
                    color: 13091926
                }]
            })
        });

        if (!discordRes.ok) {
            return res.status(502).json({ error: 'Discord rejected the message' });
        }

        const created = await createEntry(name, message, discordUser, ipHash);
        return res.status(200).json({ ok: true, id: created?.id ?? null, editToken: created?.editToken ?? null });
    } catch {
        return res.status(500).json({ error: 'Failed to send' });
    }
}

export default async function handler(req, res) {
    if (req.method === 'GET') return wall(req, res);
    if (req.method === 'POST') return sign(req, res);
    return res.status(405).json({ error: 'Method not allowed' });
}
