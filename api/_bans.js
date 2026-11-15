// Banning: who's blocked from posting, and the owner's "ban this author" action.
// Bans live in Redis sets so they take effect instantly with no redeploy.
import crypto from 'crypto';
import { readSession, OWNER_DISCORD_ID } from './_session.js';
import { getClientIp, hashIp } from './_ip.js';
import { redisConfigured, redisCommand, redisPipeline } from './_redis.js';

// Manual fallback blocklist — add a HASHED IP here (from the "IP hash" field in
// a Discord embed) for someone whose notes are already gone from the wall, so
// there's nothing left to press Ban on.
const BLOCKED_IP_HASHES = [
    // "a1b2c3d4e5f6a7b8",
];

const RECORDS_KEY = 'ban_records';
const BLOCKED_COUNT_KEY = 'filter_blocked_count';
const BLOCKED_RECENT_KEY = 'filter_blocked_recent';
const BLOCKED_RECENT_MAX = 20;

export const IP_HASH_RE = /^[0-9a-f]{16}$/;
export const DISCORD_ID_RE = /^\d{15,21}$/;

export async function isBanned(req) {
    const session = readSession(req);
    // The owner can never lock themselves out, even if their IP hash got banned.
    if (session && session.id === OWNER_DISCORD_ID) return false;

    const ipHash = hashIp(getClientIp(req));
    if (BLOCKED_IP_HASHES.includes(ipHash)) return true;
    if (!redisConfigured()) return false;

    const checks = [['SISMEMBER', 'banned_ip_hashes', ipHash]];
    if (session) checks.push(['SISMEMBER', 'banned_discord_ids', session.id]);

    const results = await redisPipeline(checks);
    return results.some((r) => r === 1);
}

function matches(item, ipHash, discordId) {
    return (ipHash && item.ipHash === ipHash) || (discordId && item.discordId === discordId);
}

// Bans the identity and removes everything they've posted. Returns what was removed.
// `meta` (name/avatar/sample/source) is only kept so the admin page can show who
// a ban was for.
export async function banAuthor({ ipHash, discordId }, meta = {}) {
    if (discordId === OWNER_DISCORD_ID) discordId = null;
    if (ipHash) await redisCommand(['SADD', 'banned_ip_hashes', ipHash]);
    if (discordId) await redisCommand(['SADD', 'banned_discord_ids', discordId]);

    // Their guestbook notes (+ reactions on them)
    const flat = await redisCommand(['HGETALL', 'guestbook_entries']);
    const noteIds = [];
    if (Array.isArray(flat)) {
        for (let i = 0; i < flat.length; i += 2) {
            try {
                if (matches(JSON.parse(flat[i + 1]), ipHash, discordId)) noteIds.push(flat[i]);
            } catch {}
        }
    }
    if (noteIds.length) {
        await redisPipeline([
            ['HDEL', 'guestbook_entries', ...noteIds],
            ['ZREM', 'guestbook_wall_index', ...noteIds],
            ...noteIds.map((id) => ['DEL', `guestbook_reactors:${id}`]),
            ['SREM', 'guestbook_pinned', ...noteIds],
            ['INCR', 'guestbook_version']
        ]);
    }

    // Their song requests
    const songs = await redisCommand(['LRANGE', 'song_requests', '0', '-1']);
    const songRaws = [];
    if (Array.isArray(songs)) {
        for (const raw of songs) {
            try {
                if (matches(JSON.parse(raw), ipHash, discordId)) songRaws.push(raw);
            } catch {}
        }
    }
    if (songRaws.length) {
        await redisPipeline([
            ...songRaws.map((raw) => ['LREM', 'song_requests', '0', raw]),
            ['INCR', 'song_requests_version']
        ]);
    }

    const removed = { removedNotes: noteIds.length, removedSongs: songRaws.length };
    if (ipHash || discordId) {
        const id = crypto.randomBytes(6).toString('hex');
        const record = {
            id,
            ipHash: ipHash || null,
            discordId: discordId || null,
            name: typeof meta.name === 'string' ? meta.name.slice(0, 40) : null,
            avatar: typeof meta.avatar === 'string' ? meta.avatar : null,
            sample: typeof meta.sample === 'string' ? meta.sample.slice(0, 120) : null,
            source: meta.source || 'manual',
            ts: Date.now(),
            ...removed
        };
        await redisCommand(['HSET', RECORDS_KEY, id, JSON.stringify(record)]);
    }
    return removed;
}

// Every ban for the admin page, newest first. Set members with no record (bans
// from before records existed) show up as bare entries so they can still be undone.
export async function listBans() {
    const [flat, ips, ids] = await redisPipeline([
        ['HGETALL', RECORDS_KEY],
        ['SMEMBERS', 'banned_ip_hashes'],
        ['SMEMBERS', 'banned_discord_ids']
    ]);
    const ipSet = new Set(Array.isArray(ips) ? ips : []);
    const idSet = new Set(Array.isArray(ids) ? ids : []);

    const bans = [];
    const coveredIps = new Set();
    const coveredIds = new Set();
    if (Array.isArray(flat)) {
        for (let i = 0; i < flat.length; i += 2) {
            let rec;
            try { rec = JSON.parse(flat[i + 1]); } catch { continue; }
            // Only show the parts of the record that are still actually banned.
            const ipHash = rec.ipHash && ipSet.has(rec.ipHash) ? rec.ipHash : null;
            const discordId = rec.discordId && idSet.has(rec.discordId) ? rec.discordId : null;
            if (!ipHash && !discordId) continue;
            if (ipHash) coveredIps.add(ipHash);
            if (discordId) coveredIds.add(discordId);
            bans.push({ ...rec, ipHash, discordId });
        }
    }
    for (const ipHash of ipSet) {
        if (!coveredIps.has(ipHash)) bans.push({ id: `ip:${ipHash}`, ipHash, discordId: null, source: 'legacy', ts: 0 });
    }
    for (const discordId of idSet) {
        if (!coveredIds.has(discordId)) bans.push({ id: `d:${discordId}`, ipHash: null, discordId, source: 'legacy', ts: 0 });
    }
    bans.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return bans;
}

// Lifts a ban: takes the IP hash / Discord id out of the ban sets and drops the record.
export async function unban({ id, ipHash, discordId }) {
    const cmds = [];
    if (ipHash) cmds.push(['SREM', 'banned_ip_hashes', ipHash]);
    if (discordId) cmds.push(['SREM', 'banned_discord_ids', discordId]);
    if (id) cmds.push(['HDEL', RECORDS_KEY, id]);
    await redisPipeline(cmds);
}

// Called whenever the slur filter rejects something. Keeps a running count plus
// the last few attempts (who + where, never the text itself) so the admin page
// can ban repeat offenders.
export async function logBlocked(req, { where, name }) {
    if (!redisConfigured()) return;
    const session = readSession(req);
    const attempt = {
        ts: Date.now(),
        where,
        name: typeof name === 'string' ? name.slice(0, 40) : null,
        ipHash: hashIp(getClientIp(req)),
        discordId: session ? session.id : null,
        avatar: session ? session.avatar : null
    };
    try {
        await redisPipeline([
            ['INCR', BLOCKED_COUNT_KEY],
            ['LPUSH', BLOCKED_RECENT_KEY, JSON.stringify(attempt)],
            ['LTRIM', BLOCKED_RECENT_KEY, '0', String(BLOCKED_RECENT_MAX - 1)]
        ]);
    } catch {}
}

export async function readBlocked() {
    const [count, recent] = await redisPipeline([
        ['GET', BLOCKED_COUNT_KEY],
        ['LRANGE', BLOCKED_RECENT_KEY, '0', String(BLOCKED_RECENT_MAX - 1)]
    ]);
    const attempts = [];
    for (const raw of Array.isArray(recent) ? recent : []) {
        try { attempts.push(JSON.parse(raw)); } catch {}
    }
    return { count: Number(count) || 0, recent: attempts };
}
