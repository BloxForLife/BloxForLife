// Owner-only moderation, /api/admin:
//   GET                                         -> { bans, blocked: { count, recent } }
//   POST { action: 'ban', ipHash?, discordId?, name? }   -> ban by hash / Discord id
//   POST { action: 'unban', id, ipHash?, discordId? }    -> lift a ban
import { readSession, OWNER_DISCORD_ID } from './_session.js';
import { redisConfigured } from './_redis.js';
import { banAuthor, listBans, unban, readBlocked, IP_HASH_RE, DISCORD_ID_RE } from './_bans.js';

function cleanIds(body) {
    const ipHash = typeof body.ipHash === 'string' ? body.ipHash.trim().toLowerCase() : '';
    const discordId = typeof body.discordId === 'string' ? body.discordId.trim() : '';
    return {
        ipHash: IP_HASH_RE.test(ipHash) ? ipHash : null,
        discordId: DISCORD_ID_RE.test(discordId) && discordId !== OWNER_DISCORD_ID ? discordId : null,
        badIp: !!ipHash && !IP_HASH_RE.test(ipHash),
        badId: !!discordId && !DISCORD_ID_RE.test(discordId)
    };
}

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');

    const session = readSession(req);
    if (!session || session.id !== OWNER_DISCORD_ID) {
        return res.status(403).json({ error: 'Owner only' });
    }
    if (!redisConfigured()) {
        return res.status(503).json({ error: 'Storage not configured' });
    }

    if (req.method === 'GET') {
        const [bans, blocked] = await Promise.all([listBans(), readBlocked()]);
        return res.status(200).json({ bans, blocked });
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};

    // TEMPORARY: lets the owner read the Sensitive IP_HASH_SALT env var once
    // (Vercel never shows it again). Remove after it's been copied.
    if (body.action === 'reveal-salt') {
        const salt = process.env.IP_HASH_SALT;
        return res.status(200).json({ salt: salt || null });
    }

    const { ipHash, discordId, badIp, badId } = cleanIds(body);
    if (badIp) return res.status(400).json({ error: 'IP hashes are 16 characters, 0-9 and a-f' });
    if (badId) return res.status(400).json({ error: "That doesn't look like a Discord ID" });

    if (body.action === 'ban') {
        if (!ipHash && !discordId) return res.status(400).json({ error: 'Give an IP hash or a Discord ID' });
        const removed = await banAuthor(
            { ipHash, discordId },
            { name: typeof body.name === 'string' ? body.name : null, source: body.source === 'filter' ? 'filter' : 'manual' }
        );
        return res.status(200).json({ ok: true, ...removed });
    }

    if (body.action === 'unban') {
        const id = typeof body.id === 'string' && /^[\w:]{1,40}$/.test(body.id) ? body.id : null;
        if (!id && !ipHash && !discordId) return res.status(400).json({ error: 'Nothing to unban' });
        await unban({ id, ipHash, discordId });
        return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
}
