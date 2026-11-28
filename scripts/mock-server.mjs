import { createServer } from "node:http"
import { request as proxyRequest } from "node:http"
import { connect } from "node:net"
import { readFile, stat } from "node:fs/promises"
import { extname, join, normalize, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const output = join(root, "out")
const port = Number(process.env.PORT || 8080)
const nextPort = Number(process.env.DEV_NEXT_PORT || 0)
const tokens = new Map()
// 从 https://phira.5wyxi.com/staff 提取的成员 id（硬编码部分，用于 lobby-main 房间的在线玩家）
const staff = [712, 2, 69, 62495, 134153, 2368, 471275, 1727, 383, 349, 2164, 29050, 32162, 1178, 7134, 2596, 1725410, 5942, 407, 1785150, 1558, 81, 420417, 19781, 54664, 407551, 702870, 638889, 288403, 3339, 18164, 407560, 51815, 10351, 731, 47650, 12663, 9863, 1047456, 30532, 13369, 508559]
const pools = [
  { id: 0, chartIds: [74673, 74615, 74166, 74086, 74665], favoriteId: 1024, default: true, category: "MANUAL", sizeLimit: null, roundsPerStay: null, order: 10 },
  { id: 1, chartIds: [2048, 2050, 2077], favoriteId: null, default: true, category: "REGULAR", sizeLimit: 15, roundsPerStay: 3, order: 20 },
  { id: 2, chartIds: [3001, 3018, 3090, 3112], favoriteId: 3018, default: false, category: "CONFIGURED", sizeLimit: 15, roundsPerStay: 3, order: 30 },
]
// 管理员名单，与真实服务端的 data/admins.json 对应
const admins = [2]
const submissions = []
const backups = new Map()
let nextPoolId = 3
let nextAdminId = 100
// 假的谱面索引，够把筛选与生成流程跑通
const indexedCharts = Array.from({ length: 120 }, (_, index) => {
  const id = 5000 + index
  const configured = index % 3 === 0
  return {
    id,
    name: `Mock Chart ${id}`,
    level: `AT Lv.${15 + (index % 6)}`,
    difficulty: 15 + (index % 6),
    rating: 0.86 + (index % 10) / 100,
    ratingCount: 8 + (index % 40),
    // 只有每 10 首超过 6 分钟，方便观察 TB 过滤
    durationSeconds: index % 10 === 0 ? 380 + index : 90 + index,
    tags: configured ? ["plain"] : ["regular"],
  }
})
const rooms = [room("lobby-main", true, 42, 1000, 0, [0, 1, 2], "Playing", staff), room("night-owl", false, 8, 32, 1, [1, 2], "WaitForReady"), room("zenith-test", true, 16, 64, 2, [2], "SelectChart")]
const closedRooms = new Map()
const pendingPoolModes = new Map()
const ranking = Array.from({ length: 57 }, (_, index) => {
  const playerId = index + 1
  return {
    playerId,
    name: index === 0 ? "冠军玩家" : index === 1 ? "管理员" : `玩家 ${playerId}`,
    points: 1000 - Math.floor(index / 2) * 10,
    // 同名次由服务端计算，前端不根据页码重算。
    rank: index - (index % 2) + 1,
    validRounds: 120 - index,
    wins: Math.max(0, 12 - Math.floor(index / 3)),
    lastPlayedAt: Date.now() - index * 36_000_000,
  }
})
const records = Array.from({ length: 57 }, (_, index) => {
  const player = ranking[index]
  const finishedAt = Date.now() - index * 3_600_000
  const aborted = index > 0 && index % 13 === 0
  const result = {
    playerId: player.playerId,
    playerName: player.name,
    rank: 1,
    score: 1_000_000 - index * 1234,
    accuracy: 0.99 - index * 0.0001,
    std: 0.01 + index * 0.0001,
    gainedPoints: index === 0 ? 100 : 75,
    totalPoints: player.points,
  }
  return {
    id: `mock-room-${finishedAt}-${index}`,
    roomId: index % 2 === 0 ? "lobby-main" : "night-owl",
    chartId: 1000 + index,
    chartName: `Mock Chart ${1000 + index}`,
    startedAt: finishedAt - 180_000,
    finishedAt,
    aborted,
    results: aborted ? [] : [result],
  }
})

function room(id, live, players, maxPlayer, currentPoolId, poolIds, state = "WaitForReady", playerIds = null) {
  const item = {
    roomId: id,
    state,
    live,
    locked: false,
    cycle: true,
    host: null,
    players: playerIds ? playerIds.map((pid) => ({ id: pid })) : Array.from({ length: players }, (_, index) => ({ id: index + 1 })),
    monitors: [],
    chart: null,
    type: "local",
    config: { minPlayer: 1, maxPlayer, selectCountdown: 30, readyCountdown: 10, forceFinish: 60, interval: 1 },
    pool: {
      currentPoolId,
      pools: poolIds.map(pool).filter(Boolean),
      pendingPoolId: null,
      pendingMode: null,
      rotationEnabled: poolIds.length > 1,
      favoriteId: null,
      finishedRoundsSinceRefresh: 0,
      roundsPerStay: 1,
      nextRefreshAfterRounds: 1,
    },
  }
  syncRoomPoolStatus(item)
  return item
}
function pool(id) { return pools.find((item) => item.id === id) }
function syncRoomPoolStatus(item) {
  const status = item.pool
  const current = status.pools.find((candidate) => candidate.id === status.currentPoolId)
  const poolQuota = Number(current?.roundsPerStay)
  const roomQuota = Number(item.config.interval)
  status.roundsPerStay = Number.isInteger(poolQuota) && poolQuota > 0 ? poolQuota : Math.max(1, Number.isInteger(roomQuota) && roomQuota > 0 ? roomQuota : 1)
  status.pendingMode = status.pendingPoolId === null ? null : pendingPoolModes.get(item.roomId) || "NEXT_REFRESH"
  status.rotationEnabled = status.pools.length > 1
  status.nextRefreshAfterRounds = status.pendingMode === "NEXT_ROUND"
    ? 1
    : Math.max(0, status.roundsPerStay - status.finishedRoundsSinceRefresh)
}
function applyPendingRoomPool(item) {
  const status = item.pool
  if (status.pendingPoolId === null || !status.pools.some((candidate) => candidate.id === status.pendingPoolId)) return
  status.currentPoolId = status.pendingPoolId
  status.pendingPoolId = null
  status.finishedRoundsSinceRefresh = 0
  pendingPoolModes.delete(item.roomId)
  syncRoomPoolStatus(item)
}
function advanceRoomPool(item) {
  const status = item.pool
  status.finishedRoundsSinceRefresh += 1
  if (status.pendingPoolId !== null) {
    const mode = pendingPoolModes.get(item.roomId) || "NEXT_REFRESH"
    if (mode === "NEXT_ROUND" || status.finishedRoundsSinceRefresh >= status.roundsPerStay) applyPendingRoomPool(item)
    else syncRoomPoolStatus(item)
    return
  }
  if (status.finishedRoundsSinceRefresh >= status.roundsPerStay && status.pools.length) {
    const currentIndex = status.pools.findIndex((candidate) => candidate.id === status.currentPoolId)
    const next = status.pools[(currentIndex + 1) % status.pools.length]
    status.currentPoolId = next.id
    status.finishedRoundsSinceRefresh = 0
    syncRoomPoolStatus(item)
  } else {
    syncRoomPoolStatus(item)
  }
}

const RULES = {
  REGULAR: { tags: ["regular"], minRating: 0.84, minRatingCount: 5, minDifficulty: 17, minDuration: null },
  CONFIGURED: { tags: ["plain"], minRating: 0.8, minRatingCount: 5, minDifficulty: null, minDuration: null },
  TB: { tags: ["regular", "plain"], minRating: 0.84, minRatingCount: 5, minDifficulty: null, minDuration: 360 },
}
function screen(category) {
  const rule = RULES[category]
  if (!rule) return []
  return indexedCharts
    .filter((chart) => chart.tags.some((tag) => rule.tags.includes(tag)))
    .filter((chart) => chart.rating > rule.minRating && chart.ratingCount >= rule.minRatingCount)
    .filter((chart) => rule.minDifficulty == null || chart.difficulty >= rule.minDifficulty)
    .filter((chart) => rule.minDuration == null || (chart.durationSeconds ?? 0) >= rule.minDuration)
    .sort((a, b) => b.rating - a.rating)
}
function findRoom(id) { return rooms.find((item) => item.roomId === id) }
function json(response, body, status = 200) { response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); response.end(JSON.stringify(body)) }
function rawJson(response, content, filename) { response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename=\"${filename}\"`, "Cache-Control": "no-store" }); response.end(content) }
// 服务端错误体用 reason，mock 保持一致，前端才能用同一套解析
function fail(response, reason, status = 400) { json(response, { ok: false, reason }, status) }
function authorized(request, response, write = false) { const token = request.headers.authorization?.replace(/^Bearer\s+/, ""); const session = token && tokens.get(token); if (!session) { fail(response, "未登录", 401); return false } if (write && !session.isAdmin) { fail(response, "需要管理员权限", 403); return false } return true }
async function rawBody(request) { let value = ""; for await (const chunk of request) value += chunk; return value }
async function body(request) { try { return JSON.parse(await rawBody(request) || "{}") } catch { return {} } }

function dataDocument(kind) {
  if (kind === "admins") return JSON.stringify(admins)
  if (kind === "pools") return JSON.stringify({ pools })
  if (kind === "records") return JSON.stringify(records)
  if (kind === "submissions") return JSON.stringify({ submissions })
  if (kind === "points") return JSON.stringify({
    version: 2,
    players: Object.fromEntries(ranking.map((entry) => [entry.playerId, {
      name: entry.name,
      points: entry.points,
      valid_rounds: entry.validRounds,
      wins: entry.wins,
      last_played_at: entry.lastPlayedAt,
    }])),
    settled_rounds: {},
  })
  throw new Error("未知数据类型")
}

function mergeRows(current, incoming, keyOf) {
  const merged = new Map()
  for (const row of current) merged.set(keyOf(row), row)
  for (const row of incoming) merged.set(keyOf(row), row)
  return [...merged.values()]
}

function importData(kind, raw, merge, createBackup = true) {
  let incoming
  try { incoming = JSON.parse(raw) } catch { throw new Error("不是有效的 JSON") }
  const currentRaw = dataDocument(kind)
  const current = JSON.parse(currentRaw)
  const backup = createBackup ? `${kind}-${Date.now()}.json` : ""
  if (createBackup) backups.set(`${kind}:${backup}`, currentRaw)
  let count = 0
  if (kind === "admins") {
    if (!Array.isArray(incoming) || incoming.some((id) => !Number.isInteger(id) || id <= 0)) throw new Error("管理员 ID 必须为正整数数组")
    const rows = merge ? mergeRows(current, incoming, (id) => id) : incoming
    admins.splice(0, admins.length, ...new Set(rows))
    count = admins.length
  } else if (kind === "pools") {
    if (!Array.isArray(incoming?.pools)) throw new Error("缺少 pools 数组")
    const rows = merge ? mergeRows(current.pools, incoming.pools, (pool) => pool.id) : incoming.pools
    pools.splice(0, pools.length, ...rows)
    count = pools.length
  } else if (kind === "records") {
    if (!Array.isArray(incoming)) throw new Error("比赛记录必须为数组")
    const rows = merge ? mergeRows(current, incoming, (record) => record.id) : incoming
    records.splice(0, records.length, ...rows)
    count = records.length
  } else if (kind === "submissions") {
    if (!Array.isArray(incoming?.submissions)) throw new Error("缺少 submissions 数组")
    const rows = merge ? mergeRows(current.submissions, incoming.submissions, (item) => `${item.poolId}:${item.chartId}`) : incoming.submissions
    submissions.splice(0, submissions.length, ...rows)
    count = submissions.length
  } else if (kind === "points") {
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) throw new Error("积分必须为对象")
    const incomingPlayers = incoming.players || incoming
    const currentPlayers = current.players || current
    const players = merge ? { ...currentPlayers, ...incomingPlayers } : incomingPlayers
    if (!players || typeof players !== "object" || Array.isArray(players)) throw new Error("缺少 players 对象")
    const rows = Object.entries(players).map(([playerId, value]) => ({
      playerId: Number(playerId),
      name: value.name || `玩家 ${playerId}`,
      points: Number(value.points) || 0,
      validRounds: Number(value.valid_rounds) || 0,
      wins: Number(value.wins) || 0,
      lastPlayedAt: Number(value.last_played_at) || 0,
    })).sort((a, b) => b.points - a.points || a.playerId - b.playerId)
    let rank = 0
    let previousPoints = null
    rows.forEach((entry, index) => {
      if (index === 0 || entry.points !== previousPoints) rank = index + 1
      entry.rank = rank
      previousPoints = entry.points
    })
    ranking.splice(0, ranking.length, ...rows)
    count = ranking.length
  } else {
    throw new Error("未知数据类型")
  }
  return { count, backup }
}

async function api(request, response, path) {
  path = path.length > 1 ? path.replace(/\/+$/, "") : path
  const raw = request.method === "GET" || request.method === "DELETE" ? "" : await rawBody(request)
  let data = {}
  try { data = JSON.parse(raw || "{}") } catch { data = {} }
  if (request.method === "POST" && path === "/login") { const token = `mock-${Date.now()}-${Math.random()}`; const isAdmin = String(data.email || "").toLowerCase().includes("admin"); const userId = 2; tokens.set(token, { isAdmin, userId }); return json(response, { ok: true, token, isAdmin, userId }) }
  if (!authorized(request, response, request.method !== "GET")) return
  if (request.method === "GET") {
    if (path === "/room/list") return json(response, { ok: true, rooms })
    if (path === "/pool/list") return json(response, { ok: true, pools })
    if (path === "/admin") return json(response, { ok: true, admins })
    const dataExport = path.match(/^\/data\/([^/]+)\/export$/)
    if (dataExport) {
      try { return rawJson(response, dataDocument(dataExport[1]), `${dataExport[1]}.json`) }
      catch (error) { return fail(response, error.message) }
    }
    const dataBackups = path.match(/^\/data\/([^/]+)\/backups$/)
    if (dataBackups) return json(response, { ok: true, backups: [...backups.keys()].filter((key) => key.startsWith(dataBackups[1] + ":")).map((key) => key.slice(key.indexOf(":") + 1)) })
    if (path === "/point/ranking") {
      const query = new URL(request.url || "", "http://localhost").searchParams
      const requestedLimit = Number(query.get("limit") || 50)
      const requestedOffset = Number(query.get("offset") || 0)
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(100, Math.floor(requestedLimit))) : 50
      const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.floor(requestedOffset)) : 0
      const page = ranking.slice(offset, offset + limit)
      const userId = tokens.get(request.headers.authorization?.replace(/^Bearer\s+/, ""))?.userId
      return json(response, { ok: true, ranking: page, total: ranking.length, self: ranking.find((entry) => entry.playerId === userId) ?? null, updatedAt: Date.now() })
    }
    if (path === "/record/list") {
      const query = new URL(request.url || "", "http://localhost").searchParams
      const roomId = query.get("roomId")
      const playerId = Number(query.get("playerId")) || null
      const limit = Math.max(1, Math.min(200, Number(query.get("limit")) || 50))
      const offset = Math.max(0, Number(query.get("offset")) || 0)
      const matched = records.filter((record) =>
        (!roomId || record.roomId === roomId)
        && (!playerId || record.results.some((result) => result.playerId === playerId)))
      return json(response, { ok: true, result: { total: matched.length, records: matched.slice(offset, offset + limit) } })
    }
    const playerRecords = path.match(/^\/record\/player\/(\d+)$/)
    if (playerRecords) {
      const playerId = Number(playerRecords[1])
      const limit = Math.max(1, Math.min(200, Number(new URL(request.url || "", "http://localhost").searchParams.get("limit")) || 50))
      const rounds = records.flatMap((record) => record.results
        .filter((result) => result.playerId === playerId)
        .map((result) => ({
          recordId: record.id,
          roomId: record.roomId,
          chartId: record.chartId,
          chartName: record.chartName,
          finishedAt: record.finishedAt,
          result,
        }))).slice(0, limit)
      return json(response, { ok: true, result: { playerId, rounds } })
    }
    const recordMatch = path.match(/^\/record\/([^/]+)$/)
    if (recordMatch) {
      const record = records.find((item) => item.id === decodeURIComponent(recordMatch[1]))
      return record ? json(response, { ok: true, record }) : fail(response, "记录不存在", 404)
    }
    if (path.startsWith("/chart/search")) {
      const query = new URL(request.url || "", "http://localhost").searchParams
      const category = (query.get("category") || "REGULAR").toUpperCase()
      const limit = Number(query.get("limit") || 50)
      const matched = screen(category)
      return json(response, {
        ok: true,
        result: {
          indexed: indexedCharts.length,
          remoteTotal: indexedCharts.length,
          refreshing: false,
          matched: matched.length,
          charts: matched.slice(0, limit),
        },
      })
    }
    const roomMatch = path.match(/^\/room\/([^/]+)\/?$/); if (roomMatch) { const item = findRoom(decodeURIComponent(roomMatch[1])); return item ? json(response, { ok: true, info: item }) : fail(response, "房间不存在", 404) }
  }
  const switchPool = path.match(/^\/room\/([^/]+)\/pool\/switch$/)
  if ((request.method === "POST" || request.method === "PUT") && switchPool) {
    const item = findRoom(decodeURIComponent(switchPool[1]))
    const poolId = Number(data.poolId)
    const mode = data.mode || "NEXT_REFRESH"
    const target = item?.pool.pools.find((candidate) => candidate.id === poolId)
    if (!item || !Number.isInteger(poolId) || !target) return fail(response, "目标谱池无效")
    if (!["NEXT_REFRESH", "NEXT_ROUND", "IMMEDIATE"].includes(mode)) return fail(response, "切池模式无效")
    if (mode === "IMMEDIATE" && item.state !== "SelectChart") return fail(response, "只有选谱阶段可以立即切换谱池", 409)
    if (mode === "IMMEDIATE") {
      item.pool.currentPoolId = target.id
      item.pool.pendingPoolId = null
      item.pool.finishedRoundsSinceRefresh = 0
      pendingPoolModes.delete(item.roomId)
    } else {
      // 非立即切换只写 pending，当前池必须等本轮结束或到达轮换配额后才改变。
      item.pool.pendingPoolId = target.id
      pendingPoolModes.set(item.roomId, mode)
    }
    syncRoomPoolStatus(item)
    return json(response, { ok: true, pool: item.pool })
  }
  if (request.method === "POST") {
    const dataImport = path.match(/^\/data\/([^/]+)\/import$/)
    if (dataImport) {
      try {
        const merge = new URL(request.url || "", "http://localhost").searchParams.get("mode") === "merge"
        const result = importData(dataImport[1], raw, merge)
        return json(response, { ok: true, imported: result.count, total: result.count, backup: result.backup })
      } catch (error) { return fail(response, error.message) }
    }
    const dataRestore = path.match(/^\/data\/([^/]+)\/restore$/)
    if (dataRestore) {
      const content = backups.get(`${dataRestore[1]}:${data.backup}`)
      if (!content) return fail(response, "备份不存在")
      try {
        const result = importData(dataRestore[1], content, false, false)
        return json(response, { ok: true, imported: result.count })
      } catch (error) { return fail(response, error.message) }
    }
    const createRoom = path.match(/^\/room\/([^/]+)\/create$/); if (createRoom) { const id = decodeURIComponent(createRoom[1]); const requested = Array.isArray(data.pools) ? data.pools.map(Number) : []; const ids = requested.length ? requested : pools.filter((item) => item.default && item.chartIds.length).map((item) => item.id); if (findRoom(id) || !ids.length || ids.some((poolId) => !pool(poolId))) return fail(response, "房间 ID 或谱池无效"); closedRooms.delete(id); pendingPoolModes.delete(id); rooms.push(room(id, false, 0, 1000, ids[0], ids, "SelectChart")); return json(response, { ok: true }) }
    const end = path.match(/^\/room\/([^/]+)\/end$/); if (end) { const item = findRoom(decodeURIComponent(end[1])); if (!item) return fail(response, "房间不存在", 404); if (item.state !== "Playing") return fail(response, "房间不在游戏中"); advanceRoomPool(item); item.state = "SelectChart"; const finishedAt = Date.now(); records.unshift({ id: `mock-room-${finishedAt}-aborted-${records.length}`, roomId: item.roomId, chartId: 1, chartName: "强制结束轮次", startedAt: finishedAt, finishedAt, aborted: true, results: [] }); return json(response, { ok: true, aborted: true }) }
    const close = path.match(/^\/room\/([^/]+)\/close$/); if (close) {
      const id = decodeURIComponent(close[1])
      const previous = closedRooms.get(id)
      if (previous) return json(response, { ok: true, roomId: id, kickedPlayers: previous.kickedPlayers, kickedMonitors: previous.kickedMonitors, alreadyClosed: true })
      const item = findRoom(id)
      if (!item) return json(response, { ok: true, roomId: id, kickedPlayers: 0, kickedMonitors: 0, alreadyClosed: true })
      const result = { kickedPlayers: item.players.length, kickedMonitors: item.monitors.length, reason: typeof data.reason === "string" ? data.reason : null }
      closedRooms.set(id, result)
      pendingPoolModes.delete(id)
      rooms.splice(rooms.indexOf(item), 1)
      return json(response, { ok: true, roomId: id, kickedPlayers: result.kickedPlayers, kickedMonitors: result.kickedMonitors, alreadyClosed: false })
    }
    if (path === "/pool") { const id = Number(data.id); const chartIds = Array.isArray(data.chartIds) ? data.chartIds.map(Number).filter(Number.isInteger) : []; const favoriteId = data.favoriteId == null ? null : Number(data.favoriteId); if (!Number.isInteger(id) || pool(id) || (favoriteId == null && !chartIds.length)) return fail(response, "谱池参数无效"); pools.push({ id, chartIds, favoriteId, default: false, category: data.category || "MANUAL", sizeLimit: data.sizeLimit ?? null, roundsPerStay: data.roundsPerStay ?? null, order: id * 10 }); return json(response, { ok: true }) }
    if (path === "/pool/batch") {
      const count = Number(data.count)
      if (!Number.isInteger(count) || count < 1 || count > 50) return fail(response, "数量需为 1 到 50")
      const created = []
      for (let i = 0; i < count; i++) {
        pools.push({ id: nextPoolId, chartIds: [], favoriteId: null, default: false, category: data.category || "MANUAL", sizeLimit: data.sizeLimit ?? null, roundsPerStay: data.roundsPerStay ?? null, order: nextPoolId * 10 })
        created.push(nextPoolId++)
      }
      return json(response, { ok: true, poolIds: created })
    }
    const add = path.match(/^\/pool\/(\d+)\/chart$/); if (add) { const item = pool(Number(add[1])); if (!item) return fail(response, "谱池不存在", 404); const id = Number(data.chartId); if (!Number.isInteger(id)) return fail(response, "谱面 ID 无效"); if (!item.chartIds.includes(id)) item.chartIds.push(id); return json(response, { ok: true }) }
    const addBatch = path.match(/^\/pool\/(\d+)\/charts$/); if (addBatch) { const item = pool(Number(addBatch[1])); if (!item) return fail(response, "谱池不存在", 404); const ids = Array.isArray(data.chartIds) ? data.chartIds.map(Number).filter(Number.isInteger) : []; if (!ids.length) return fail(response, "谱面 ID 无效"); let added = 0; for (const id of ids) if (!item.chartIds.includes(id)) { item.chartIds.push(id); added++ } return json(response, { ok: true, added }) }
    if (path === "/admin") { const userId = Number(data.userId); if (!Number.isInteger(userId) || userId <= 0) return fail(response, "用户 ID 无效"); const added = !admins.includes(userId); if (added) admins.push(userId); return json(response, { ok: true, added, admins }) }
    if (path === "/pool/generate") {
      const category = String(data.category || "").toUpperCase()
      if (!RULES[category]) return fail(response, "该类别不支持规则生成")
      const sizeLimit = Number(data.sizeLimit || 15)
      if (!(sizeLimit > 0)) return fail(response, "每池谱面数必须为正")
      const roundsPerStay = data.roundsPerStay == null ? null : Number(data.roundsPerStay)
      const matched = screen(category)
      if (!matched.length) return fail(response, "没有匹配的谱面，先刷新谱面目录")
      const created = []
      for (let start = 0; start < matched.length; start += sizeLimit) {
        const slice = matched.slice(start, start + sizeLimit)
        pools.push({ id: nextPoolId, chartIds: slice.map((chart) => chart.id), favoriteId: null, default: false, category, sizeLimit, roundsPerStay, order: nextPoolId * 10 })
        created.push(nextPoolId++)
      }
      return json(response, { ok: true, poolIds: created })
    }
    if (path === "/chart/duration") {
      const ids = Array.isArray(data.chartIds) ? data.chartIds.map(Number) : []
      const charts = indexedCharts.filter((chart) => ids.includes(chart.id))
      return json(response, { ok: true, probed: charts.length, charts })
    }
  }
  if (request.method === "PUT") {
    const update = path.match(/^\/room\/([^/]+)\/update$/); if (update) {
      const item = findRoom(decodeURIComponent(update[1])); if (!item) return fail(response, "房间不存在", 404)
      if (data.live != null) item.live = Boolean(data.live)
      if (data.lock != null) item.locked = Boolean(data.lock)
      if (data.chatEnable != null) item.config.chatEnable = Boolean(data.chatEnable)
      if (data.adminIds != null) item.config.adminIds = Array.isArray(data.adminIds) ? data.adminIds.map(Number) : []
      for (const key of ["minPlayer", "maxPlayer", "selectCountdown", "readyCountdown", "forceFinish", "interval"]) {
        if (data[key] != null) item.config[key] = Number(data[key])
      }
      if (item.config.minPlayer > item.config.maxPlayer) return fail(response, "minPlayer 不能大于 maxPlayer")
      syncRoomPoolStatus(item)
      return json(response, { ok: true })
    }
    const roomFavorite = path.match(/^\/room\/([^/]+)\/pool\/favorite$/); if (roomFavorite) { const item = findRoom(decodeURIComponent(roomFavorite[1])); if (!item) return fail(response, "房间不存在", 404); item.pool.favoriteId = data.favoriteId == null ? null : Number(data.favoriteId); return json(response, { ok: true }) }
    const favorite = path.match(/^\/pool\/(\d+)\/favorite$/); if (favorite) { const item = pool(Number(favorite[1])); if (!item) return fail(response, "谱池不存在", 404); item.favoriteId = data.favoriteId == null ? null : Number(data.favoriteId); return json(response, { ok: true }) }
    const defaultPool = path.match(/^\/pool\/(\d+)\/default$/); if (defaultPool) { const item = pool(Number(defaultPool[1])); if (!item) return fail(response, "谱池不存在", 404); pools.forEach((candidate) => { candidate.default = false }); item.default = Boolean(data.enabled); return json(response, { ok: true }) }
    const updatePool = path.match(/^\/pool\/(\d+)$/); if (updatePool) {
      const item = pool(Number(updatePool[1]))
      if (!item) return fail(response, "谱池不存在", 404)
      if (data.category != null) item.category = String(data.category).toUpperCase()
      // 负数表示清空该字段，与服务端一致
      if (data.sizeLimit != null) item.sizeLimit = Number(data.sizeLimit) < 0 ? null : Number(data.sizeLimit)
      if (data.roundsPerStay != null) item.roundsPerStay = Number(data.roundsPerStay) < 0 ? null : Number(data.roundsPerStay)
      if (data.order != null) item.order = Math.max(0, Number(data.order))
      rooms.forEach(syncRoomPoolStatus)
      return json(response, { ok: true })
    }
  }
  if (request.method === "DELETE") {
    const chart = path.match(/^\/pool\/(\d+)\/chart\/(\d+)$/); if (chart) { await new Promise((r) => setTimeout(r, 1500)); const item = pool(Number(chart[1])); if (!item) return fail(response, "谱池不存在", 404); if (item.chartIds.length <= 1) return fail(response, "不能删除最后一张谱面"); item.chartIds = item.chartIds.filter((id) => id !== Number(chart[2])); return json(response, { ok: true }) }
    const poolMatch = path.match(/^\/pool\/(\d+)$/); if (poolMatch) { const index = pools.findIndex((item) => item.id === Number(poolMatch[1])); if (index < 0) return fail(response, "谱池不存在", 404); pools.splice(index, 1); return json(response, { ok: true }) }
    const roomMatch = path.match(/^\/room\/([^/]+)$/); if (roomMatch) { const index = rooms.findIndex((item) => item.roomId === decodeURIComponent(roomMatch[1])); if (index < 0) return fail(response, "房间不存在", 404); rooms.splice(index, 1); return json(response, { ok: true }) }
    const adminMatch = path.match(/^\/admin\/(\d+)$/); if (adminMatch) { const userId = Number(adminMatch[1]); if (admins.length <= 1) return fail(response, "至少保留一名管理员"); const index = admins.indexOf(userId); const removed = index >= 0; if (removed) admins.splice(index, 1); return json(response, { ok: true, removed, admins }) }
  }
  fail(response, "接口不存在", 404)
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`)
  if (url.pathname.startsWith("/api/v1/")) return api(request, response, url.pathname.slice("/api/v1".length))
  if (nextPort) return proxyToNext(request, response)
  const requested = normalize(join(output, url.pathname === "/" ? "index.html" : url.pathname))
  const file = requested.startsWith(output) ? requested : join(output, "index.html")
  try { await stat(file); const content = await readFile(file); const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" }[extname(file)] || "application/octet-stream"; response.writeHead(200, { "Content-Type": type }); response.end(content) } catch { const content = await readFile(join(output, "index.html")); response.writeHead(200, { "Content-Type": "text/html" }); response.end(content) }
})
function proxyToNext(request, response) {
  const upstream = proxyRequest({ hostname: "127.0.0.1", port: nextPort, method: request.method, path: request.url, headers: request.headers }, (nextResponse) => { response.writeHead(nextResponse.statusCode || 502, nextResponse.headers); nextResponse.pipe(response) })
  upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end("Next dev is starting") })
  request.pipe(upstream)
}
if (nextPort) server.on("upgrade", (request, socket, head) => { const upstream = connect(nextPort, "127.0.0.1", () => { const headers = Object.entries(request.headers).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : value}`).join("\r\n"); upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n\r\n`); if (head.length) upstream.write(head); socket.pipe(upstream).pipe(socket) }); upstream.on("error", () => socket.destroy()); socket.on("error", () => upstream.destroy()) })
server.listen(port, () => console.log(`Mock static server: http://127.0.0.1:${port}`))
