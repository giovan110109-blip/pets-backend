// Delivery intent and game state share a single-document CAS. Replay never calls any game command.
function event(actor, target, kind, gameId, version, card, audience) {
  return { key: kind+':'+gameId+':'+version, actor:{_id:String(actor._id),nickname:actor.nickname || actor.username || '桌宠好友'},
    target,kind,gameId,version,card,audience:[...new Set(audience.map(String))] }
}
function gomokuCard(game, actor) {
  if (!['won','draw'].includes(game.status)) return
  const color = game.you || (game.blackId === String(actor) ? 'black' : 'white')
  const outcome = game.status === 'draw' ? 'tie' : game.winner === color ? 'sender' : 'peer'
  const reason = game.resignedBy ? '认输结束' : '五子连线'
  const headline = outcome === 'tie' ? (game.endReason==='agreed'?'五子棋 · 双方同意和棋':'五子棋平局') : '五子棋 · '+(game.winner==='black'?'黑棋':'白棋')+'获胜 · '+reason
  const index = ({x,y}) => y * 15 + x
  const gameBoard = {moves:game.moves.map(index),line:(game.winningLine || []).map(index)}
  return { text:headline+' · 共 '+game.moves.length+' 手', outcome, gameBoard }
}
async function deliver(collection, docId, e, send) {
  try {
    const row = await send(e.actor,e.target,e.kind,e.gameId,e.version,e.card.text,e.card.outcome,e.card.leader,e.card)
    if (row?.id) await collection.updateOne({_id:docId},{$pull:{pendingResults:{key:e.key}}})
    return row
  } catch { /* Lost acknowledgement is safe: retries get the same message id. */ }
}
async function replay(collection, filter, account, send) {
  const rows = await collection.find({...filter,'pendingResults.audience':String(account)},{projection:{pendingResults:1}}).limit(8).toArray()
  for (const doc of rows) for (const e of doc.pendingResults.filter(e=>e.audience.includes(String(account))).slice(0,8)) {
    await deliver(collection,doc._id,e,send)
  }
}
module.exports = {event,gomokuCard,deliver,replay}
