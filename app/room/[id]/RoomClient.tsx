"use client"

import Link from "next/link"
import { AlertTriangle, ArrowLeft, ExternalLink, HelpCircle, Layers, PowerOff, RefreshCw, Save, Settings, Square, Users } from "lucide-react"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { usePathname } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"
import { api, type Room, type RoomPoolSwitchMode, phiraApi, type PhiraUser } from "@/lib/api"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { AnimatedTabs } from "@/components/ui/animated-tabs"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { toast } from "sonner"

type RoomForm = { minPlayer: string; maxPlayer: string; selectCountdown: string; readyCountdown: string; forceFinish: string; interval: string; chatEnable: boolean; adminIds: string }

const ROOM_STATE_LABEL: Record<Room["state"], string> = {
  Playing: "对局进行中",
  WaitForReady: "等待准备",
  SelectChart: "选谱中",
}
const SWITCH_MODE_OPTIONS: { value: RoomPoolSwitchMode; label: string; description: string }[] = [
  { value: "NEXT_REFRESH", label: "下次轮换时", description: "当前池到达实际停留轮数后切换" },
  { value: "NEXT_ROUND", label: "下一轮结束时", description: "当前轮结算后立即切换" },
  { value: "IMMEDIATE", label: "立即切换", description: "不等待轮换，马上启用目标谱池" },
]

export default function RoomClient({ id }: { id: string }) {
  const pathname = usePathname()
  const roomId = id || decodeURIComponent(pathname.match(/^\/room\/([^/]+)/)?.[1] || "")
  const [room, setRoom] = useState<Room | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [isAdmin, setIsAdmin] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const [poolOpen, setPoolOpen] = useState(false)
  const [closeOpen, setCloseOpen] = useState(false)
  const [poolTargetId, setPoolTargetId] = useState<number | null>(null)
  const [switchMode, setSwitchMode] = useState<RoomPoolSwitchMode>("NEXT_REFRESH")
  const loadVersion = useRef(0)
  const configOpenRef = useRef(false)
  const [form, setForm] = useState<RoomForm>({ minPlayer: "", maxPlayer: "", selectCountdown: "", readyCountdown: "", forceFinish: "", interval: "", chatEnable: true, adminIds: "" })
  const [profiles, setProfiles] = useState<Record<number, PhiraUser | null>>({})
  const [selected, setSelected] = useState<PhiraUser | null>(null)
  const [profileOpen, setProfileOpen] = useState(false)

  const load = useCallback(async () => {
    const version = ++loadVersion.current
    setRefreshing(true)
    try {
      const result = await api.room(roomId)
      if (version !== loadVersion.current) return
      setRoom(result.info)
      setError("")
      // 自动轮询不能覆盖管理员正在编辑的表单。
      if (!configOpenRef.current) setForm({ minPlayer: String(result.info.config.minPlayer), maxPlayer: String(result.info.config.maxPlayer), selectCountdown: String(result.info.config.selectCountdown), readyCountdown: String(result.info.config.readyCountdown), forceFinish: String(result.info.config.forceFinish), interval: String(result.info.config.interval), chatEnable: true, adminIds: (result.info.config.adminIds ?? []).join(", ") })
      setPoolTargetId((current) => current !== null && result.info.pool.pools.some((pool) => pool.id === current) ? current : null)
    } catch (reason) {
      if (version === loadVersion.current) setError(reason instanceof Error ? reason.message : "无法加载房间")
    } finally {
      if (version === loadVersion.current) setRefreshing(false)
    }
  }, [roomId])

  useEffect(() => {
    setRoom(null)
    setError("")
    setPoolTargetId(null)
    try { setIsAdmin(Boolean((JSON.parse(window.localStorage.getItem("zenith-session") || "null") as { isAdmin?: boolean } | null)?.isAdmin)) } catch { setIsAdmin(false) }
    void load()
    return () => { loadVersion.current += 1 }
  }, [load])

  // 页面可见时每 4 秒刷新一次；隐藏页暂停，恢复可见后立即刷新。
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    const clearTimer = () => { if (timer) clearInterval(timer); timer = undefined }
    const startTimer = () => {
      clearTimer()
      if (document.visibilityState === "visible" && !busy) timer = setInterval(() => { void load() }, 4000)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && !busy) void load()
      startTimer()
    }
    startTimer()
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => { clearTimer(); document.removeEventListener("visibilitychange", onVisibilityChange) }
  }, [load, busy])

  // 动态拉取在线玩家的头像/昵称等资料（phira.5wyxi.com/user/{id}）
  useEffect(() => {
    if (!room) return
    const ids = room.players.map((player) => player.id).filter((pid) => profiles[pid] === undefined)
    if (!ids.length) return
    let cancelled = false
    for (const pid of ids) {
      phiraApi.user(pid).then((user) => {
        if (!cancelled) setProfiles((prev) => ({ ...prev, [pid]: user }))
      })
    }
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room])

  async function action(work: () => Promise<unknown>, success?: string): Promise<boolean> {
    setBusy(true)
    setError("")
    try {
      await work()
      await load()
      if (success) toast.success(success)
      return true
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "操作失败"
      setError(message)
      toast.error(message)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function forceCloseRoom() {
    setBusy(true)
    setError("")
    try {
      const result = await api.closeRoom(room!.roomId, "管理员从房间详情强制关闭房间")
      if (result.alreadyClosed) toast.info("房间此前已关闭")
      else toast.success(`房间已关闭，已移出 ${result.kickedPlayers} 位玩家和 ${result.kickedMonitors} 位监督者`)
      // 关闭后详情接口将不再返回该房间，直接回到列表并重新加载。
      window.location.replace("/")
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "关闭房间失败"
      setError(message)
      toast.error(message)
    } finally {
      setBusy(false)
    }
  }
  function changeConfigOpen(open: boolean) {
    configOpenRef.current = open
    setConfigOpen(open)
  }
  function number(name: keyof Omit<RoomForm, "chatEnable" | "adminIds">) { return Number(form[name]) }
  /** Accepts "1, 2 3" and ignores empties; the server rejects non positive ids. */
  function parseAdminIds(raw: string) {
    return raw.split(/[^0-9]+/).filter(Boolean).map(Number)
  }
  if (error && !room) return <DetailState message={error} />
  if (!room) return <DetailState message="正在加载房间" loading />

  const currentPoolId = room.pool.currentPoolId ?? room.pool.currentPool?.id ?? 0
  const pendingPoolId = room.pool.pendingPoolId ?? null
  const targetPoolId = poolTargetId ?? pendingPoolId ?? currentPoolId
  const actualRoundsPerStay = Math.max(1, room.pool.roundsPerStay ?? room.pool.effectiveRoundsPerStay ?? room.pool.refreshIntervalRounds ?? room.config.interval)
  const finishedRounds = Math.max(0, room.pool.finishedRoundsSinceRefresh)
  const remainingRounds = Math.max(0, room.pool.nextRefreshAfterRounds ?? actualRoundsPerStay - finishedRounds)
  const progress = Math.min(100, Math.round(finishedRounds / actualRoundsPerStay * 100))

  return (
    <main className="p-5 lg:p-8">
      <div className="mx-auto max-w-5xl">
        <Link href="/" className="mb-6 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" />返回控制台</Link>
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-sm text-muted-foreground">房间详情</p>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight">{room.roomId}</h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={room.state === "Playing" ? "default" : "secondary"}>{ROOM_STATE_LABEL[room.state]}</Badge>
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={refreshing || busy}>
              <RefreshCw className={refreshing ? "size-4 animate-spin" : "size-4"} />刷新
            </Button>
            {isAdmin && (
              <>
                <AlertDialog open={configOpen} onOpenChange={changeConfigOpen}>
                  <AlertDialogTrigger asChild><Button variant="outline" size="sm"><Settings className="size-4" />修改配置</Button></AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>修改房间配置</AlertDialogTitle>
                      <AlertDialogDescription>调整房间运行参数，保存后将立即生效。</AlertDialogDescription>
                    </AlertDialogHeader>
                    <TooltipProvider delayDuration={200}>
                      <form className="grid gap-4 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void action(() => api.updateRoom(room.roomId, { minPlayer: number("minPlayer"), maxPlayer: number("maxPlayer"), live: room.live, lock: room.locked, chatEnable: form.chatEnable, selectCountdown: number("selectCountdown"), readyCountdown: number("readyCountdown"), forceFinish: number("forceFinish"), interval: number("interval"), adminIds: parseAdminIds(form.adminIds) })).then((ok) => { if (ok) changeConfigOpen(false) }) }}>
                        <Field label="最低玩家数" value={form.minPlayer} onChange={(value) => setForm({ ...form, minPlayer: value })} min="1" tip="房间自动开始所需最少玩家数" />
                        <Field label="最大玩家数" value={form.maxPlayer} onChange={(value) => setForm({ ...form, maxPlayer: value })} min="1" tip="房间能容纳的玩家数" />
                        <Field label="选谱倒计时（秒）" value={form.selectCountdown} onChange={(value) => setForm({ ...form, selectCountdown: value })} min="10" tip="玩家进行投票所需要的时间" />
                        <Field label="准备倒计时（秒）" value={form.readyCountdown} onChange={(value) => setForm({ ...form, readyCountdown: value })} min="1" tip="给玩家准备（下载谱面）的时间" />
                        <Field label="强制结束倒计时（秒）" value={form.forceFinish} onChange={(value) => setForm({ ...form, forceFinish: value })} min="1" tip="强制切换房间状态的时间，从 Playing 到 SelectChart" />
                        <Field label="谱池刷新间隔（轮）" value={form.interval} onChange={(value) => setForm({ ...form, interval: value })} min="1" tip="经过填写的轮数之后，将进行谱池的轮换" />
                        <div className="flex flex-col gap-1.5 text-sm font-medium sm:col-span-2">
                          <Label htmlFor="room-admins">房间管理员 ID</Label>
                          <Input id="room-admins" value={form.adminIds} onChange={(event) => setForm({ ...form, adminIds: event.target.value })} placeholder="例如 1802, 1903" />
                          <p className="text-xs font-normal text-muted-foreground">
                            逗号分隔的用户 ID。这些人除了房主的操作外还可以开始本轮游戏；其余玩家按房主身份在客户端投票选谱。留空表示只有房主可以控制。
                          </p>
                        </div>
                        <div className="flex items-center gap-3 rounded-md border px-3 py-2.5 sm:col-span-2">
                          <Switch id="chat-enable" checked={form.chatEnable} onCheckedChange={(checked) => setForm({ ...form, chatEnable: checked })} />
                          <label htmlFor="chat-enable" className="flex flex-col text-sm">
                            <span className="font-medium">启用聊天</span>
                            <span className="text-xs font-normal text-muted-foreground">允许玩家在房间内发送消息</span>
                          </label>
                        </div>
                        <AlertDialogFooter className="sm:col-span-2">
                          <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
                          <Button type="submit" disabled={busy}><Save className="size-4" />保存配置</Button>
                        </AlertDialogFooter>
                      </form>
                    </TooltipProvider>
                  </AlertDialogContent>
                </AlertDialog>
                <AlertDialog open={poolOpen} onOpenChange={setPoolOpen}>
                  <AlertDialogTrigger asChild><Button variant="outline" size="sm"><Layers className="size-4" />谱池操作</Button></AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>房间谱池操作</AlertDialogTitle>
                      <AlertDialogDescription>目标池必须属于房间创建时固化的池列表。选择目标和模式后，点击按钮才会执行切换。</AlertDialogDescription>
                    </AlertDialogHeader>
                    <div className="flex flex-col gap-4">
                      <div className="flex flex-col gap-1.5 text-sm font-medium">
                        <Label htmlFor="switch-pool">目标谱池</Label>
                        {room.pool.pools.length < 5 ? (
                          <AnimatedTabs
                            value={String(targetPoolId)}
                            onValueChange={(value) => setPoolTargetId(Number(value))}
                            options={room.pool.pools.map((pool) => ({ value: String(pool.id), label: `谱池 ${pool.id}` }))}
                            disabled={busy}
                            className="w-full"
                          />
                        ) : (
                          <select id="switch-pool" className="h-9 rounded-md border bg-background px-3 text-sm" value={targetPoolId} onChange={(event) => setPoolTargetId(Number(event.target.value))} disabled={busy}>
                            {room.pool.pools.map((pool) => <option key={pool.id} value={pool.id}>谱池 {pool.id}</option>)}
                          </select>
                        )}
                      </div>
                      <div className="flex flex-col gap-1.5 text-sm font-medium">
                        <Label htmlFor="switch-mode">切换模式</Label>
                        <select id="switch-mode" className="h-9 rounded-md border bg-background px-3 text-sm" value={switchMode} onChange={(event) => setSwitchMode(event.target.value as RoomPoolSwitchMode)} disabled={busy}>
                          {SWITCH_MODE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                        <p className="text-xs font-normal text-muted-foreground">{SWITCH_MODE_OPTIONS.find((option) => option.value === switchMode)?.description}</p>
                      </div>
                      <div className="flex flex-col gap-1.5 text-sm font-medium">
                        <Label htmlFor="favorite-id">收藏夹 ID（留空表示清除）</Label>
                        <Input id="favorite-id" type="number" defaultValue={room.pool.favoriteId ?? ""} onBlur={(event) => void action(() => api.setRoomFavorite(room.roomId, event.target.value ? Number(event.target.value) : null))} disabled={busy} />
                      </div>
                    </div>
                    <AlertDialogFooter>
                      <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
                      <Button onClick={() => void action(() => api.switchRoomPool(room.roomId, targetPoolId, switchMode), switchMode === "IMMEDIATE" ? "谱池已立即切换" : "谱池切换已安排").then((ok) => { if (ok) setPoolOpen(false) })} disabled={busy || !room.pool.pools.some((pool) => pool.id === targetPoolId)}>
                        <Layers className="size-4" />确认切换谱池
                      </Button>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
                <TooltipProvider delayDuration={200}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex">
                        <Button variant="destructive" size="sm" onClick={() => void action(() => api.endRoom(room.roomId), "当前轮已结束")} disabled={busy || room.state !== "Playing"}><Square className="size-4" />强制结束当前轮</Button>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>
                      {room.state !== "Playing" ? `仅在对局进行中可用，当前为${ROOM_STATE_LABEL[room.state]}` : "立即结束本轮并回到选谱，不会关闭房间"}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
                <AlertDialog open={closeOpen} onOpenChange={setCloseOpen}>
                  <AlertDialogTrigger asChild>
                    <Button variant="outline" size="sm" className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"><PowerOff className="size-4" />强制关闭房间</Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle className="flex items-center gap-2 text-destructive"><AlertTriangle className="size-5" />确认强制关闭房间？</AlertDialogTitle>
                      <AlertDialogDescription>此操作会立即踢出房间内全部玩家和监督者，并关闭房间 {room.roomId}。它与“强制结束当前轮”不同，关闭后不能继续在本房间游戏。</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
                      <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" disabled={busy} onClick={(event) => { event.preventDefault(); void forceCloseRoom() }}>
                        {busy ? "正在关闭" : "确认关闭房间"}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </>
            )}
          </div>
        </div>

        {error && <p className="mb-4 rounded-md border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</p>}

        <div className="grid gap-4 lg:grid-cols-3">
          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle>运行状态</CardTitle>
              <CardDescription>房间当前状态快照</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-3 sm:grid-cols-2 md:grid-cols-4">
              <Metric label="玩家" value={`${room.players.length} / ${room.config.maxPlayer}`} />
              <Metric label="当前谱池" value={`谱池 ${currentPoolId}`} />
              <Metric label="最低开局人数" value={`${room.config.minPlayer}`} />
              <Metric label="房间默认轮换间隔" value={`${room.config.interval} 轮`} />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>房间配置</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
              <Row label="类型" value={room.type === "local" ? "本地房间" : room.type} />
              <Row label="锁定" value={room.locked ? "是" : "否"} />
              <Row label="循环模式" value={room.cycle ? "是" : "否"} />
              <Row label="选谱倒计时" value={`${room.config.selectCountdown} 秒`} />
              <Row label="准备倒计时" value={`${room.config.readyCountdown} 秒`} />
              <Row label="强制结束" value={`${room.config.forceFinish} 秒`} />
            </CardContent>
          </Card>
        </div>

        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Layers className="size-4" />谱池轮换状态</CardTitle>
            <CardDescription>页面可见时每 4 秒自动刷新，隐藏页暂停刷新。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Metric label="当前谱池" value={`谱池 ${currentPoolId}`} />
            <Metric label="待切换谱池" value={pendingPoolId === null ? "无" : `谱池 ${pendingPoolId}`} />
            <Metric label="实际停留配额" value={`${actualRoundsPerStay} 轮`} />
            <Metric label="距下次轮换" value={`${remainingRounds} 轮`} />
            <div className="sm:col-span-2 lg:col-span-4">
              <div className="mb-2 flex items-center justify-between text-sm">
                <span className="text-muted-foreground">本轮换进度</span>
                <span className="font-medium">{finishedRounds} / {actualRoundsPerStay} 轮</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="谱池轮换进度" aria-valuemin={0} aria-valuemax={actualRoundsPerStay} aria-valuenow={Math.min(finishedRounds, actualRoundsPerStay)}>
                <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progress}%` }} />
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                {room.pool.rotationEnabled === false
                  ? "当前房间只有一个可用谱池，不会发生自动轮换。"
                  : pendingPoolId === null
                    ? `当前谱池完成 ${actualRoundsPerStay} 轮后自动进入轮换。`
                    : room.pool.pendingMode === "NEXT_ROUND"
                      ? `已安排下一轮选谱前切换到谱池 ${pendingPoolId}。`
                      : `已安排下次刷新时切换到谱池 ${pendingPoolId}，当前谱池不会提前改变。`}
              </p>
            </div>
          </CardContent>
        </Card>

        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Users className="size-4" />玩家列表</CardTitle>
            <CardDescription>{room.players.length} 位玩家在线</CardDescription>
          </CardHeader>
          <CardContent>
            {room.players.length ? (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {room.players.map((player) => {
                  const profile = profiles[player.id]
                  const loading = profiles[player.id] === undefined
                  return (
                    <button
                      key={player.id}
                      type="button"
                      onClick={() => { if (profile) { setSelected(profile); setProfileOpen(true) } }}
                      className="flex items-center gap-2.5 rounded-md border px-3 py-2 text-sm transition-colors hover:bg-accent"
                    >
                      <Avatar className="size-7 shrink-0">
                        {profile?.avatar && <AvatarImage src={profile.avatar} alt={profile.name} />}
                        <AvatarFallback className="size-7 text-[11px]">{loading ? <RefreshCw className="size-3.5 animate-spin text-muted-foreground" /> : (profile?.name?.slice(0, 1) ?? String(player.id).slice(0, 1))}</AvatarFallback>
                      </Avatar>
                      <span className="min-w-0 flex-1 truncate text-left">{profile?.name ?? (loading ? "加载中" : `玩家 ${player.id}`)}</span>
                      {profile && <ExternalLink className="size-3.5 shrink-0 text-muted-foreground/60" />}
                    </button>
                  )
                })}
              </div>
            ) : <p className="text-sm text-muted-foreground">暂无玩家</p>}
          </CardContent>
        </Card>

        <Dialog open={profileOpen} onOpenChange={setProfileOpen}>
          <DialogContent className="sm:max-w-md">
            {selected && (
              <>
                <DialogHeader>
                  <div className="flex items-center gap-4">
                    <Avatar className="size-16">
                      {selected.avatar && <AvatarImage src={selected.avatar} alt={selected.name} />}
                      <AvatarFallback className="size-16 text-xl">{selected.name?.slice(0, 1)}</AvatarFallback>
                    </Avatar>
                    <div>
                      <DialogTitle>{selected.name}</DialogTitle>
                      <DialogDescription>Phira 用户 #{selected.id}</DialogDescription>
                    </div>
                  </div>
                </DialogHeader>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <DetailRow label="RKS" value={Number(selected.rks.toFixed(2))} />
                  <DetailRow label="粉丝" value={selected.follower_count} />
                  <DetailRow label="关注" value={selected.following_count} />
                  <DetailRow label="语言" value={selected.language} />
                </div>
                {selected.bio && (
                  <div className="rounded-md bg-muted p-3 text-sm">
                    <p className="mb-1 text-xs text-muted-foreground">简介</p>
                    <p className="whitespace-pre-wrap">{selected.bio}</p>
                  </div>
                )}
                <div className="flex justify-end">
                  <Button asChild variant="outline" size="sm">
                    <Link href={`https://phira.moe/user/${selected.id}`} target="_blank" rel="noopener noreferrer">
                      <ExternalLink className="size-4" />打开官方主页
                    </Link>
                  </Button>
                </div>
              </>
            )}
          </DialogContent>
        </Dialog>
      </div>
    </main>
  )
}

function DetailRow({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex items-center justify-between rounded-md border px-3 py-2">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  )
}

function DetailState({ message, loading = false }: { message: string; loading?: boolean }) {
  return (
    <main className="flex min-h-screen items-center justify-center p-5">
      <div className="text-center">
        <p className="text-sm text-muted-foreground">{message}</p>
        {loading ? <RefreshCw className="mx-auto mt-3 size-4 animate-spin text-muted-foreground" /> : <Button asChild className="mt-4"><Link href="/">返回控制台</Link></Button>}
      </div>
    </main>
  )
}
function Metric({ label, value }: { label: string; value: string }) {
  return <div className="rounded-md bg-muted p-3"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-0.5 text-lg font-semibold">{value}</p></div>
}
function Row({ label, value }: { label: string; value: string }) {
  return <div className="flex items-center justify-between border-b pb-2"><span className="text-muted-foreground">{label}</span><span className="font-medium">{value}</span></div>
}
function Field({ label, value, onChange, min, tip }: { label: string; value: string; onChange: (value: string) => void; min: string; tip?: string }) {
  return (
    <label className="flex flex-col gap-1.5 text-sm font-medium">
      <span className="inline-flex items-center gap-1">
        {label}
        {tip && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" className="inline-flex items-center text-muted-foreground/70 transition-colors hover:text-foreground">
                <HelpCircle className="size-3.5" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{tip}</TooltipContent>
          </Tooltip>
        )}
      </span>
      <Input required type="number" min={min} value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  )
}
