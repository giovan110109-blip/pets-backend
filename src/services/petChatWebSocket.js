const { randomUUID } = require('node:crypto')
const { WebSocket, WebSocketServer } = require('ws')
const { getSessionUser } = require('./petAccountService')
const push = require('./petChatPushService')
const presence = require('./petPresenceService')

const PATH = '/api/pets/chat/push'
const HEARTBEAT_MS = 25_000
const AUTH_TIMEOUT_MS = 5_000
const MAX_CONNECTIONS = 512
const MAX_PER_ACCOUNT = 8

function startPetChatWebSocket(server) {
  if (!push.isEnabled()) return () => {}
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false })
  const users = new Map()
  const sockets = new Map()
  const send = (socket, message) => {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 16_384) { socket.terminate(); return }
    socket.send(JSON.stringify(message), (error) => { if (error) socket.terminate() })
  }

  function attachPresence(state) {
    if (state.presenceAttach) return
    state.presenceAttach = presence.attach(state.leaseId, state.id).then(() => {
      state.presenceAttached = true
    }).catch(() => { /* 在线状态暂时不可用，不影响消息连接；下次心跳重试。 */ })
      .finally(() => { state.presenceAttach = undefined })
  }

  function upgrade(request, socket, head) {
    if (request.url?.split('?')[0] !== PATH) {
      // 这台服务目前只提供桌宠 WebSocket，明确拒绝未知路径。
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    // 令牌仅在首个数据帧里使用；不接收 URL 凭据，不允许普通网页悄悄接管连接。
    if (request.url !== PATH || (request.headers.origin && request.headers.origin !== 'null')) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    if (wss.clients.size >= MAX_CONNECTIONS) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws))
  }
  server.on('upgrade', upgrade)

  wss.on('connection', (socket) => {
    const authTimeout = setTimeout(() => socket.terminate(), AUTH_TIMEOUT_MS)
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      clearTimeout(authTimeout)
      const state = sockets.get(socket)
      if (state) {
        const peers = users.get(state.id)
        peers?.delete(socket)
        if (!peers?.size) users.delete(state.id)
        sockets.delete(socket)
        // 等正在进行的首次建租结束，避免快连快断留下有效记录。
        const cleanup = () => presence.detach(state.leaseId).catch(() => {})
        if (state.presenceAttach) void state.presenceAttach.then(cleanup)
        else void cleanup()
      }
    })
    socket.once('message', async (frame, binary) => {
      try {
        const auth = !binary && JSON.parse(frame.toString())
        if (auth?.type !== 'auth' || typeof auth.token !== 'string' || !/^pets_[0-9a-f]{64}$/i.test(auth.token)) {
          socket.close(1008, 'authentication required')
          return
        }
        const bearer = 'Bearer ' + auth.token
        const id = String((await getSessionUser(bearer))._id)
        if (socket.readyState !== WebSocket.OPEN) return
        const peers = users.get(id) ?? new Set()
        if (peers.size >= MAX_PER_ACCOUNT) { socket.close(1013, 'retry later'); return }
        const state = { id, bearer, alive: true, checkedAt: Date.now(), checking: false, leaseId: randomUUID() }
        peers.add(socket)
        users.set(id, peers)
        sockets.set(socket, state)
        clearTimeout(authTimeout)
        socket.on('pong', () => { state.alive = true })
        socket.on('message', () => socket.close(1008, 'unsupported message'))
        send(socket, { type: 'ready' })
        attachPresence(state)
      } catch { if (socket.readyState === WebSocket.OPEN) socket.close(1008, 'authentication failed') }
    })
  })

  const notify = (ids) => {
    for (const id of ids) for (const socket of users.get(id) ?? []) send(socket, { type: 'changed' })
  }
  const unlisten = push.listen(notify)

  let ticking = false
  let refreshingPresence = false
  const timer = setInterval(async () => {
    if (ticking) return
    ticking = true
    try {
      const now = Date.now()
      const leases = []
      for (const [socket, state] of sockets) {
        if (!state.alive) { socket.terminate(); continue }
        state.alive = false
        if (socket.readyState !== WebSocket.OPEN) continue
        socket.ping(undefined, undefined, (err) => { if (err) socket.terminate() })
        if (state.presenceAttached) leases.push(state)
        else attachPresence(state)
        if (!state.checking && now - state.checkedAt >= 60_000) {
          state.checking = true
          void getSessionUser(state.bearer).then((user) => {
            if (String(user._id) !== state.id) socket.terminate()
            else state.checkedAt = Date.now()
          }).catch(() => socket.terminate()).finally(() => { state.checking = false })
        }
      }
      if (leases.length && !refreshingPresence) {
        refreshingPresence = true
        void presence.refresh(leases.map((state) => state.leaseId)).then((matched) => {
          // 连接仍在但租约曾因数据库短暂不可用而过期清理时，下轮心跳补建。
          if (matched < leases.length) for (const state of leases) state.presenceAttached = false
        }).catch(() => {}).finally(() => { refreshingPresence = false })
      }
      const ids = [...users.keys()]
      if (!ids.length) return
      const revisions = await push.revisions(ids)
      for (const [socket, state] of sockets) {
        // 定期批量发送当前位置，能发现跨实例漏报；客户端已同步到该位置时不再拉 HTTP。
        const revision = revisions.get(state.id) ?? 0
        send(socket, { type: 'revision', revision })
      }
    } catch { /* 临时数据库错误由下一次心跳重试。 */ }
    finally { ticking = false }
  }, HEARTBEAT_MS)
  timer.unref()

  return () => {
    clearInterval(timer)
    unlisten()
    server.off('upgrade', upgrade)
    for (const socket of wss.clients) socket.terminate()
    wss.close()
  }
}

module.exports = { startPetChatWebSocket }
