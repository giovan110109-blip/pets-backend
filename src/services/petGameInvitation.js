const WAIT_MS = 5 * 60 * 1000

function invitation(game, waiting, now = new Date()) {
  if (game?.status !== 'active' || !waiting) return null
  const deadline = new Date(game.updatedAt).getTime() + WAIT_MS
  return { expiresAt: new Date(deadline), remainingMs: Math.max(0, deadline - Number(now)) }
}

// No background job or schema migration. The first reply ends the invitation;
// until then updatedAt is the immutable time of the original invitation.
function notExpired(joinedField, now = new Date()) {
  return { $or: [{ [joinedField]: { $exists: true } }, { updatedAt: { $gt: new Date(Number(now) - WAIT_MS) } }] }
}

module.exports = { WAIT_MS, invitation, notExpired }
