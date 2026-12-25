const MIN_COMPLETION_INTERVAL_MS = 3000;
const LEADERBOARD_LIMIT = 20;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function isValidId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value);
}

function sanitizeName(value) {
  const name = String(value || '')
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(name).slice(0, 12).join('') || '名無しの湯切り職人';
}

async function ensureSchema(db) {
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS players (
        player_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        last_completed_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS completions (
        player_id TEXT NOT NULL,
        completion_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (player_id, completion_id)
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS players_count_idx
      ON players (count DESC, updated_at ASC)
    `),
  ]);
}

async function rankingPayload(db, playerId) {
  const leaderboardResult = await db.prepare(`
    SELECT player_id, name, count
    FROM players
    WHERE count > 0
    ORDER BY count DESC, updated_at ASC
    LIMIT ?
  `).bind(LEADERBOARD_LIMIT).all();

  let previousCount = null;
  let previousRank = 0;
  const leaderboard = (leaderboardResult.results || []).map((row, index) => {
    const rank = row.count === previousCount ? previousRank : index + 1;
    previousCount = row.count;
    previousRank = rank;
    return {
      rank,
      name: row.name,
      count: row.count,
      isMe: row.player_id === playerId,
    };
  });

  const total = await db.prepare(
    'SELECT COALESCE(SUM(count), 0) AS total FROM players'
  ).first();

  let me = null;
  if (isValidId(playerId)) {
    const player = await db.prepare(
      'SELECT name, count FROM players WHERE player_id = ?'
    ).bind(playerId).first();
    if (player) {
      const ahead = await db.prepare(
        'SELECT COUNT(*) AS ahead FROM players WHERE count > ?'
      ).bind(player.count).first();
      me = {
        name: player.name,
        count: player.count,
        rank: player.count > 0 ? Number(ahead?.ahead || 0) + 1 : null,
      };
    }
  }

  return {
    leaderboard,
    me,
    totalCups: Number(total?.total || 0),
  };
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: 'database_not_configured' }, 503);
  await ensureSchema(env.DB);
  const url = new URL(request.url);
  return json(await rankingPayload(env.DB, url.searchParams.get('playerId')));
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: 'database_not_configured' }, 503);

  const origin = request.headers.get('origin');
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return json({ error: 'invalid_origin' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }

  const { playerId, action, completionId } = body || {};
  if (!isValidId(playerId)) return json({ error: 'invalid_player_id' }, 400);
  if (action !== 'register' && action !== 'complete') {
    return json({ error: 'invalid_action' }, 400);
  }
  if (action === 'complete' && !isValidId(completionId)) {
    return json({ error: 'invalid_completion_id' }, 400);
  }

  const db = env.DB;
  await ensureSchema(db);
  const now = Date.now();
  const name = sanitizeName(body.name);

  await db.prepare(`
    INSERT INTO players (player_id, name, count, last_completed_at, created_at, updated_at)
    VALUES (?, ?, 0, 0, ?, ?)
    ON CONFLICT(player_id) DO UPDATE SET
      name = excluded.name,
      updated_at = excluded.updated_at
  `).bind(playerId, name, now, now).run();

  if (action === 'complete') {
    const existing = await db.prepare(`
      SELECT completion_id FROM completions
      WHERE player_id = ? AND completion_id = ?
    `).bind(playerId, completionId).first();

    if (!existing) {
      const player = await db.prepare(
        'SELECT last_completed_at FROM players WHERE player_id = ?'
      ).bind(playerId).first();
      const retryAfterMs = Number(player?.last_completed_at || 0)
        + MIN_COMPLETION_INTERVAL_MS - now;
      if (retryAfterMs > 0) {
        return json({
          error: 'too_fast',
          retryAfterMs,
          ...(await rankingPayload(db, playerId)),
        }, 429);
      }

      const inserted = await db.prepare(`
        INSERT OR IGNORE INTO completions (player_id, completion_id, created_at)
        VALUES (?, ?, ?)
      `).bind(playerId, completionId, now).run();

      if (Number(inserted.meta?.changes || 0) > 0) {
        await db.prepare(`
          UPDATE players
          SET count = count + 1,
              last_completed_at = ?,
              updated_at = ?
          WHERE player_id = ?
        `).bind(now, now, playerId).run();
      }
    }
  }

  return json(await rankingPayload(db, playerId));
}
