// The Lego fund bar and the live poll, /api/extras:
//   GET                                            -> { fund, poll }
//   POST { action: 'vote', option }                -> vote (or change your vote)
// Owner only:
//   POST { action: 'fund', saved, goal, currency } -> set the fund bar (goal 0 hides it)
//   POST { action: 'poll', question, options[] }   -> start a new poll (replaces the old one)
//   POST { action: 'poll-close' }                  -> stop voting, keep results up
//   POST { action: 'poll-remove' }                 -> take the poll down
import crypto from 'crypto';
import { readSession, OWNER_DISCORD_ID } from './_session.js';
import { redisConfigured, redisCommand, redisPipeline } from './_redis.js';
import { reactorKey } from './_reactions.js';
import { isBanned } from './_bans.js';

const FUND_KEY = 'fund';
const POLL_KEY = 'poll';
const MAX_OPTIONS = 4;

const votesKey = (pollId) => `poll_votes:${pollId}`;

function parse(raw) {
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

function bump() {
    return redisCommand(['INCR', 'extras_version']);
}

// Counts come straight from the votes hash (voter -> option index), so a
// changed vote can never be double counted.
function pollView(poll, flatVotes, viewer) {
    if (!poll) return null;
    const counts = poll.options.map(() => 0);
    let mine = null;
    if (Array.isArray(flatVotes)) {
        for (let i = 0; i < flatVotes.length; i += 2) {
            const idx = Number(flatVotes[i + 1]);
            if (!Number.isInteger(idx) || idx < 0 || idx >= counts.length) continue;
            counts[idx] += 1;
            if (flatVotes[i] === viewer) mine = idx;
        }
    }
    return {
        id: poll.id,
        question: poll.question,
        options: poll.options,
        open: !!poll.open,
        counts,
        total: counts.reduce((a, b) => a + b, 0),
        mine
    };
}

async function readAll(req) {
    const [fundRaw, pollRaw] = await redisCommand(['MGET', FUND_KEY, POLL_KEY]);
    const fund = parse(fundRaw);
    const poll = parse(pollRaw);
    const votes = poll ? await redisCommand(['HGETALL', votesKey(poll.id)]) : null;
    return {
        fund: fund && fund.goal > 0 ? fund : null,
        poll: pollView(poll, votes, reactorKey(req))
    };
}

function cleanMoney(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 && n <= 1e7 ? Math.round(n * 100) / 100 : null;
}

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');

    if (!redisConfigured()) {
        if (req.method === 'GET') return res.status(200).json({ fund: null, poll: null });
        return res.status(503).json({ error: 'Storage not configured' });
    }

    if (req.method === 'GET') {
        try {
            return res.status(200).json(await readAll(req));
        } catch {
            return res.status(200).json({ fund: null, poll: null });
        }
    }
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const session = readSession(req);
    const isOwner = !!(session && session.id === OWNER_DISCORD_ID);

    if (body.action === 'vote') {
        if (await isBanned(req)) return res.status(403).json({ error: 'Blocked' });
        const poll = parse(await redisCommand(['GET', POLL_KEY]));
        if (!poll) return res.status(404).json({ error: 'No poll right now' });
        if (!poll.open) return res.status(400).json({ error: 'Voting is closed' });
        const option = Number(body.option);
        if (!Number.isInteger(option) || option < 0 || option >= poll.options.length) {
            return res.status(400).json({ error: 'Bad option' });
        }
        await redisCommand(['HSET', votesKey(poll.id), reactorKey(req), String(option)]);
        await bump();
        return res.status(200).json({ ok: true, ...(await readAll(req)) });
    }

    if (!isOwner) return res.status(403).json({ error: 'Owner only' });

    if (body.action === 'fund') {
        const saved = cleanMoney(body.saved);
        const goal = cleanMoney(body.goal);
        if (saved === null || goal === null) return res.status(400).json({ error: 'Saved and goal must be numbers' });
        const currency = typeof body.currency === 'string' ? body.currency.trim().slice(0, 4) : '';
        await redisCommand(['SET', FUND_KEY, JSON.stringify({ saved, goal, currency: currency || '$', updatedAt: Date.now() })]);
        await bump();
        return res.status(200).json({ ok: true, ...(await readAll(req)) });
    }

    if (body.action === 'poll') {
        const question = typeof body.question === 'string' ? body.question.trim().slice(0, 120) : '';
        const options = (Array.isArray(body.options) ? body.options : [])
            .map((o) => (typeof o === 'string' ? o.trim().slice(0, 60) : ''))
            .filter(Boolean)
            .slice(0, MAX_OPTIONS);
        if (!question) return res.status(400).json({ error: 'Missing question' });
        if (options.length < 2) return res.status(400).json({ error: 'A poll needs at least 2 options' });

        const old = parse(await redisCommand(['GET', POLL_KEY]));
        const poll = { id: crypto.randomBytes(6).toString('hex'), question, options, open: true, ts: Date.now() };
        await redisPipeline([
            ...(old ? [['DEL', votesKey(old.id)]] : []),
            ['SET', POLL_KEY, JSON.stringify(poll)]
        ]);
        await bump();
        return res.status(200).json({ ok: true, ...(await readAll(req)) });
    }

    if (body.action === 'poll-close' || body.action === 'poll-remove') {
        const poll = parse(await redisCommand(['GET', POLL_KEY]));
        if (!poll) return res.status(404).json({ error: 'No poll right now' });
        if (body.action === 'poll-close') {
            await redisCommand(['SET', POLL_KEY, JSON.stringify({ ...poll, open: false })]);
        } else {
            await redisPipeline([['DEL', POLL_KEY], ['DEL', votesKey(poll.id)]]);
        }
        await bump();
        return res.status(200).json({ ok: true, ...(await readAll(req)) });
    }

    return res.status(400).json({ error: 'Unknown action' });
}
