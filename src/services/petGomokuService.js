const { event, gomokuCard } = require('./petResultOutbox')
const { randomUUID } = require('node:crypto')
const { HttpError } = require('../utils/response')

const { invitation, notExpired } = require('./petGameInvitation')
const waiting = game => !game.confirmedRematch && !game.acceptedOpening && game.moves.length === (game.guestFirst ? 0 : 1)
const inviter = game => game.guestFirst ? game.whiteId : game.blackId
function playableAt(at) {
  const filter = notExpired('moves.1', at)
  filter.$or.push({ guestFirst:true, 'moves.0':{ $exists:true } },{confirmedRematch:true},{acceptedOpening:true})
  return filter
}
const BOARD_SIZE = 15
const MAX_NOTICES = 24
const HEX_ID = /^[a-f0-9]{24}$/i
const GAME_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const pairKey = (left, right) => [left, right].map(String).sort().join(':')
const coordinate = (value) => Number.isInteger(value) && value >= 0 && value < BOARD_SIZE
const opposite = (player) => player === 'black' ? 'white' : 'black'

function coordinates(x, y) {
  if (!coordinate(x) || !coordinate(y)) throw new HttpError('请选择棋盘内的交叉点', 400)
}

function peerKey(userId, rawPeer) {
  if (typeof rawPeer !== 'string' || !HEX_ID.test(rawPeer) || rawPeer.toLowerCase() === String(userId)) {
    throw new HttpError('请选择有效好友', 400)
  }
  return rawPeer.toLowerCase()
}

function lineFor(moves, x, y, player) {
  const squares = new Map(moves.map(move => [move.y * BOARD_SIZE + move.x, move.player]))
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
    const walk = (direction) => {
      const cells = []
      let px = x + dx * direction, py = y + dy * direction
      while (coordinate(px) && coordinate(py) && squares.get(py * BOARD_SIZE + px) === player) {
        cells.push({ x: px, y: py })
        px += dx * direction
        py += dy * direction
      }
      return cells
    }
    const line = [...walk(-1).reverse(), { x, y }, ...walk(1)]
    if (line.length >= 5) return line
  }
  return []
}

const playerFor = (game, userId) => game.blackId === String(userId) ? 'black' : 'white'
function record(game, userId) {
  const stats = {...(game.records?.[String(userId)] || {wins:0, losses:0, draws:0})}
  if (game.status === 'draw') stats.draws++
  if (game.status === 'won') stats[game.winner === playerFor(game,userId) ? 'wins' : 'losses']++
  return stats
}
function archived(game) {
  const {gameId,version,moves,blackId,whiteId,guestFirst,winningLine,status,winner,resignedBy,endReason,updatedAt} = game
  return {gameId,version,moves,blackId,whiteId,guestFirst,winningLine,status,winner,resignedBy,endReason,updatedAt:game.settledAt||updatedAt}
}
function historyRow(game, userId) {
  const {id,status,you,winner,endReason,updatedAt} = view(game,userId,new Date())
  return {id,status,you,winner,endReason,updatedAt,steps:game.moves.length}
}
function view(game, userId, now) {
  if (!game) return null
  const invite = invitation(game, waiting(game), now)
  const expired = invite?.remainingMs === 0
  const offer = game.offer && game.offer.expiresAt > now ? {type:game.offer.type,id:game.offer.id,mine:game.offer.by===String(userId),remainingMs:game.offer.expiresAt-now} : undefined
  return { id: game.gameId, version: game.version, moves: game.moves, turn: expired ? null : game.turn,
    record: record(game,userId), guestFirst: Boolean(game.guestFirst), you: playerFor(game, userId), status: expired ? 'expired' : game.status, winner: game.winner,
    winningLine: game.winningLine, updatedAt: game.updatedAt, offer,
    canResign: game.status === 'active' && !invite,
    ...(game.resignedBy ? { endReason: 'resigned', resignedBy: game.resignedBy } : game.endReason ? {endReason:game.endReason} : {}),
    ...(invite && !expired ? { invite: { ...invite, canCancel: inviter(game) === String(userId), canDecline: inviter(game) !== String(userId) } } : {}),
  }
}

// One bounded record per pair. Every update compares the game identity and version,
// so simultaneous starts or clicks cannot produce two active games or overwrite a move.
function makeStore(collectionFor, { now = () => new Date(), id = randomUUID, onCommit = async () => {}, archiveRounds = async () => {} } = {}) {
  async function committed(game, userId, peerId) {
    try { await onCommit([userId, peerId], userId) }
    catch { console.warn('[pets-gomoku] unable to publish update; polling remains active') }
    return view(game, userId, now())
  }
  const query = (userId, peerId) => ({ _id: pairKey(userId, peerId) })
  const get = async (userId, peerId) => view(await collectionFor().findOne(query(userId, peerId)), userId, now())
  async function overview(userId, peers) {
    if (!peers.length) return []
    const rows = await collectionFor().find({_id:{$in:peers.map(peer=>pairKey(userId,peer))}})
      .sort({updatedAt:-1}).limit(400).toArray()
    let budget=220
    return rows.map(g=>{
      const current=view(g,userId,now())
      return {peerId:g.blackId===String(userId)?g.whiteId:g.blackId,
        active:(current.status==='active'||current.offer)?{id:current.id,version:current.version,turn:current.offer?current.offer.mine?'waiting':'mine':current.turn===current.you?'mine':'waiting',
          invited:current.invite?.canDecline===true || Boolean(current.offer&&!current.offer.mine),remainingMs:current.offer?.remainingMs ?? current.invite?.remainingMs,steps:g.moves.length,updatedAt:g.updatedAt}:null,
        history:[...(['won','draw'].includes(g.status)?[g]:[]),...(g.history||[])].slice(0,Math.min(8,Math.max(0,budget))).map(v=>{budget--;return historyRow(v,userId)})}
    })
  }
  async function history(userId, peerId, requested) {
    const game = await collectionFor().findOne(query(userId,peerId))
    if (!game) return requested ? {game:null} : {history:[]}
    const ended = [...(['won','draw'].includes(game.status) ? [game] : []),...(game.history||[])]
    return requested ? {game:view(ended.find(g=>g.gameId===requested),userId,now())} :
      {history:ended.map(g=>historyRow(g,userId))}
  }
  async function start(user, peer, x, y, guestFirst = false) {
    if (!guestFirst) coordinates(x, y)
    const userId = String(user)
    const collection = collectionFor()
    const key = query(userId, peer)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const previous = await collection.findOne(key)
      const current = view(previous, userId, now())
      if (current?.status === 'active') return current
      if (['won','draw'].includes(current?.status))throw new HttpError('请发送再战邀请，等对方同意后开局',409)
      if ((previous?.pendingResults?.length || 0) >= 64) throw new HttpError('对局结果等待补送，请稍后再试',503)
      if(previous)await archiveRounds(previous)
      const next = {
        archiveMigrated:true,
        ...(previous?.pendingResults?.length ? {pendingResults:previous.pendingResults} : {}),
        history: previous ? [...(['won','draw'].includes(previous.status)?[archived(previous)]:[]),...(previous.history||[])].slice(0,40) : [],
        records: previous ? { [userId]:record(previous,userId), [peer]:record(previous,peer) } : {},
        ...key, gameId: id(), guestFirst, blackId: guestFirst ? String(peer) : userId, whiteId: guestFirst ? userId : String(peer), version: 1,
        moves: guestFirst ? [] : [{ x, y, player: 'black' }], status: 'active', turn: guestFirst ? 'black' : 'white',
        winner: null, winningLine: [], updatedAt: now(),
      }
      if (!previous) {
        try {
          await collection.insertOne(next)
          return committed(next, userId, String(peer))
        } catch (error) {
          if (error.code !== 11000) throw error
        }
      } else if ((await collection.replaceOne({
        ...key, gameId: previous.gameId, version: previous.version, status: previous.status,
      }, next)).matchedCount === 1) {
        return committed(next, userId, String(peer))
      }
    }
    throw new HttpError('棋局刚更新，请刷新再试', 409)
  }

  async function move(user, peer, gameId, version, x, y, actor = {_id:user}) {
    coordinates(x, y)
    if (typeof gameId !== 'string' || !GAME_ID.test(gameId) || !Number.isSafeInteger(version) || version < 1) {
      throw new HttpError('棋局标识无效', 400)
    }
    const userId = String(user)
    const collection = collectionFor()
    const filter = { ...query(userId, peer), gameId }
    const existing = await collection.findOne(filter)
    if (!existing) throw new HttpError('棋局不存在或已经换局，请刷新', 404)
    if (existing.version !== version) throw new HttpError('棋局刚更新，请刷新再试', 409)
    if (existing.status !== 'active') throw new HttpError('这局已经结束', 409)
    const at = now()
    if (invitation(existing, waiting(existing), at)?.remainingMs === 0) throw new HttpError('邀请已超时，请重新发起', 409)
    const player = playerFor(existing, userId)
    if (existing.turn !== player) throw new HttpError('还没轮到你', 409)
    if (existing.moves.some(move => move.x === x && move.y === y)) throw new HttpError('这里已经有棋子', 409)
    const moves = [...existing.moves, { x, y, player }]
    const winningLine = lineFor(moves, x, y, player)
    const status = winningLine.length ? 'won' : moves.length === BOARD_SIZE ** 2 ? 'draw' : 'active'
    const next = { ...existing, acceptedOpening:true,offer:null,moves, winningLine, status, winner: status === 'won' ? player : null,
      turn: status === 'active' ? opposite(player) : null, version: version + 1, updatedAt: at }
    if(status!=='active')next.settledAt=at
    const card = gomokuCard(next,userId)
    if (card) next.pendingResults = [...(existing.pendingResults || []),event(actor,{peerId:peer},'gomokuResult',gameId,next.version,card,[userId,peer])]
    if ((await collection.replaceOne({ ...filter, version, status: 'active', turn: player, ...playableAt(at) }, next)).matchedCount !== 1) {
      throw new HttpError('棋局刚更新，请刷新再试', 409)
    }
    return committed(next, userId, String(peer))
  }

  async function closeInvitation(user, peer, gameId, action) {
    if (typeof gameId !== 'string' || !GAME_ID.test(gameId)) throw new HttpError('棋局标识无效', 400)
    const userId = String(user)
    const collection = collectionFor()
    const key = { ...query(userId, peer), gameId }
    const existing = await collection.findOne(key)
    if (!existing) throw new HttpError('棋局不存在或已经换局，请刷新', 404)
    const declining = action === 'declined'
    if (declining === (inviter(existing) === userId)) {
      throw new HttpError(declining ? '只有受邀人能拒绝邀请' : '只有发起人能取消邀请', 403)
    }
    const at = now()
    const current = view(existing, userId, at)
    if (['expired', 'cancelled', 'declined'].includes(current.status)) return current
    if (!current.invite) throw new HttpError(declining ? '对局已开始，无法拒绝邀请' : '对局已开始，无法取消邀请', 409)
    const next = { ...existing, status: action, turn: null, version: existing.version + 1, updatedAt: at }
    if ((await collection.replaceOne({ ...key, version: existing.version, status: 'active', ...playableAt(at) }, next)).matchedCount !== 1) {
      throw new HttpError('棋局刚更新，请刷新再试', 409)
    }
    return committed(next, userId, String(peer))
  }

  async function resign(user, peer, gameId, version, actor = {_id:user}) {
    if (typeof gameId !== 'string' || !GAME_ID.test(gameId) || !Number.isSafeInteger(version) || version < 1) {
      throw new HttpError('棋局标识无效', 400)
    }
    const userId = String(user)
    const collection = collectionFor()
    const key = { ...query(userId, peer), gameId }
    const existing = await collection.findOne(key)
    if (!existing) throw new HttpError('棋局不存在或已经换局，请刷新', 404)
    const player = playerFor(existing, userId)
    const current = view(existing, userId, now())
    // A duplicate request after a lost reply returns the same result, without another update.
    if (existing.status === 'won' && existing.resignedBy === player) return current
    if (!current.canResign) throw new HttpError('只有进行中的对局才能主动结束', 409)
    if (existing.version !== version) throw new HttpError('棋局刚更新，请刷新后再确认结束', 409)
    const next = { ...existing, offer:null,status: 'won', turn: null, winner: opposite(player),
      winningLine: [], resignedBy: player, version: version + 1, updatedAt: now() }
    next.settledAt=next.updatedAt
    next.pendingResults = [...(existing.pendingResults || []),event(actor,{peerId:peer},'gomokuResult',gameId,next.version,gomokuCard(next,userId),[userId,peer])]
    const result = await collection.replaceOne({ ...key, version, status: 'active' }, next)
    if (result.matchedCount !== 1) throw new HttpError('棋局刚更新，请刷新后再确认结束', 409)
    return committed(next, userId, String(peer))
  }

  async function negotiate(user,peer,body,actor={_id:user}) {
    const {gameId,version,type,decision,offerId}=body||{}
    if(typeof gameId!=='string'||!GAME_ID.test(gameId)||!Number.isSafeInteger(version)||!['rematch','undo','draw'].includes(type)||
      !['request','accept','reject','cancel'].includes(decision))throw new HttpError('协商参数无效',400)
    const uid=String(user),key=query(uid,peer),collection=collectionFor(),at=now()
    const g=await collection.findOne({...key,gameId})
    if(!g)throw new HttpError('此对局已换局，请刷新',404)
    if(g.version!==version)throw new HttpError('棋局刚更新，请刷新再试',409)
    const ended=['won','draw'].includes(g.status)
    const active=g.status==='active'&&!waiting(g)
    if(!(type==='rematch'?ended:active)||type==='undo'&&g.moves.at(-1)?.player!==playerFor(g,decision==='request'?uid:g.offer?.by))
      throw new HttpError('当前状态不能执行此操作',409)
    const offer=g.offer && g.offer.expiresAt>at ? g.offer : null
    let next={...g,version:g.version+1,updatedAt:at,offer:null}
    if(decision==='request') {
      if(offer)throw new HttpError('已有待确认的申请，请先处理',409)
      next.offer={id:id(),by:uid,type,expiresAt:new Date(at.valueOf()+5*60_000)}
    }else{
      if(!offer||offer.type!==type||offer.id!==offerId)throw new HttpError('申请已过期或已处理',409)
      if((offer.by===uid)!==(decision==='cancel'))throw new HttpError('不能替对方确认',403)
      if(decision==='accept'){
        if(type==='rematch'){
          if((g.pendingResults?.length||0)>=64)throw new HttpError('对局结果等待补送，请稍后再试',503)
          // Only archive committed, completed rounds; if the archive fails, keep the old board intact.
          await archiveRounds(g)
          next={...next,archiveMigrated:true,records:{[uid]:record(g,uid),[peer]:record(g,peer)},history:[archived(g),...(g.history||[])].slice(0,40),
            settledAt:null,gameId:id(),blackId:g.whiteId,whiteId:g.blackId,version:1,status:'active',turn:'black',moves:[],
            guestFirst:false,confirmedRematch:true,winner:null,winningLine:[],resignedBy:null,endReason:null}
        }else if(type==='undo'){
          next.moves=g.moves.slice(0,-1);next.turn=g.moves.at(-1).player;next.acceptedOpening=true
        }else{
          next.settledAt=at;next.status='draw';next.turn=null;next.winner=null;next.endReason='agreed'
          next.pendingResults=[...(g.pendingResults||[]),event(actor,{peerId:peer},'gomokuResult',gameId,next.version,gomokuCard(next,uid),[uid,peer])]
        }
      }
    }
    if((await collection.replaceOne({...key,gameId,version},next)).matchedCount!==1)throw new HttpError('棋局刚更新，请刷新再试',409)
    return committed(next,uid,String(peer))
  }

  async function notices(userId, keys) {
    if (!keys.length) return []
    const user = String(userId)
    const docs = await collectionFor().find({
      _id: { $in: keys }, status: 'active',
      $and: [{ $or: [{ blackId: user, turn: 'black' }, { whiteId: user, turn: 'white' }] }, playableAt(now())],
    }, { projection: { gameId: 1, blackId: 1, whiteId: 1, version: 1, updatedAt: 1 } })
      .sort({ updatedAt: -1 }).limit(MAX_NOTICES).toArray()
    return docs.map(game => ({
      kind: 'gomoku', peerId: game.blackId === user ? game.whiteId : game.blackId, gameId: game.gameId,
      version: game.version, event: game.version === 1 ? 'invite' : 'turn', updatedAt: game.updatedAt,
    }))
  }

  return { get, overview, history, start, move, resign, negotiate, notices,
    cancel: (user,peer,gameId) => closeInvitation(user,peer,gameId,'cancelled'),
    decline: (user,peer,gameId) => closeInvitation(user,peer,gameId,'declined'),
  }
}

module.exports = { lineFor, makeStore, pairKey, peerKey }
