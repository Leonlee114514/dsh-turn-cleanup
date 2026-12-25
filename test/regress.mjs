// 回归测试：AUDIT-logic.md 里那批缺陷的「反例」现场。
//
// 每个用例都对着一条具体的判定，且都能在最老的实现上复现失败 —— 这是它们的价值。
// 已有四个套件（sim / web / client / report / tool-agnostic）全绿而缺陷仍存在，
// 原因是它们从没同时造出「上一轮拦了 + 本轮自己清干净」这种组合。
//
//   A  同一 turn 的两条待复核事件必须都复核（auto 不能抢走 gate 的复核权）
//   B  同一 (sid, turn) 的 gate 与 auto，recent 里必须留 gate 那条
//   C/L turnRecord 只累加本轮自己的事件，上一轮的清单不许串进本轮徽章
//   K  kind='auto' 不算一次拦截
//   E  带引号的含空格路径不许被切碎
//   M  多链接文件删掉一个名字不释放字节，体积记 0
import { mkdtemp, writeFile, mkdir, rm, link, realpath, utimes, stat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { StatsStore } from '../lib/stats.js'

const results = []
function check(label, pass, detail) {
  results.push({ label, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? '  — ' + detail : ''}`)
}

const rootRaw = await mkdtemp(join(tmpdir(), 'tc-regress-'))
// macOS 的 tmpdir() 是 /var/folders/…（指向 /private/var/… 的符号链接）。
// 插件对 cwd 做 canonicalCwd（realpath），未归一的 root 会让 insideCwd 判否。
const root = await realpath(rootRaw)
const cwd = join(root, 'ws')
await mkdir(cwd, { recursive: true })

/** 与宿主 cordis 4.1.0 同形：inject 返回 then-only thenable，没有 catch/finally。 */
function makeCtx() {
  const listeners = new Map()
  const registered = []
  const services = { tools: { register: (definition) => { registered.push(definition); return () => {} } } }
  const ctx = {
    logger: { info() {}, warn() {} },
    get() {
      return undefined
    },
    on(evt, cb) {
      if (!listeners.has(evt)) listeners.set(evt, [])
      listeners.get(evt).push(cb)
    },
    effect(fn) {
      const dispose = fn()
      return () => dispose?.()
    },
    inject(_wanted, callback) {
      const sub = {
        tools: services.tools,
        effect(fn) {
          const dispose = fn()
          return () => dispose?.()
        }
      }
      const out = callback(sub)
      return Object.assign(Object.create({ ok: true, value: out }), {
        then(onFulfilled, onRejected) {
          return Promise.resolve(out).then(onFulfilled, onRejected)
        }
      })
    },
    async emitSerial(evt, payload) {
      let out
      for (const cb of listeners.get(evt) ?? []) out = await cb(payload)
      return out
    },
    async emitWaterfall(evt, ...args) {
      const cbs = listeners.get(evt) ?? []
      const next = args.pop()
      const step = async (i) => (i >= cbs.length ? next() : cbs[i](...args, () => step(i + 1)))
      return step(0)
    },
    async emitPlain(evt, ...args) {
      for (const cb of listeners.get(evt) ?? []) await cb(...args)
    }
  }
  ctx.registered = registered
  return ctx
}

function makeAgent(id, dir = cwd) {
  const steered = []
  return {
    session: { id, header: { cwd: dir, origin: 'user', delegationDepth: 0 } },
    status: 'running',
    steer(m) {
      steered.push(m)
    },
    followup(m) {
      steered.push(m)
    },
    steered
  }
}

async function startTurn(ctx, agent, turn) {
  await ctx.emitPlain('session/event', agent.session, { type: 'turn/start', data: { turn } })
}

async function endTurn(ctx, agent, turn) {
  await ctx.emitPlain('session/event', agent.session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
}

async function stop(ctx, agent, turn) {
  await ctx.emitSerial('agent/turn-stopping', { agent, turn, signal: new AbortController().signal })
}

/** 文件还在不在。 */
async function exists(p) {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

/** 走完整链路写一个文件：intent → 落盘 → observed（宿主真实顺序）。 */
async function writeThrough(ctx, agent, abs, body = 'x') {
  await mkdir(join(abs, '..'), { recursive: true })
  await ctx.emitWaterfall('fs/write-intent', { targetKey: abs }, { agent }, () => undefined)
  await writeFile(abs, body)
  await ctx.emitPlain('fs/observed', { targetKey: abs }, { kind: 'present' }, { agent })
}

/** 只发 tool/call + tool/result（不发 intent），实参里带命令串。 */
async function callTool(ctx, agent, turn, name, args, during) {
  const callId = `call-${name}-${Math.random().toString(36).slice(2, 8)}`
  await ctx.emitPlain('session/event', agent.session, {
    type: 'tool/call',
    data: { turn, step: 1, callId, name, arguments: JSON.stringify(args) }
  })
  if (during) await during()
  await ctx.emitPlain('session/event', agent.session, {
    type: 'tool/result',
    data: {
      turn,
      step: 1,
      message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: 'ok' }] }
    }
  })
}

/**
 * 记账是 `void stats.recordGate(...)` / `void stats.verify(...)` 起的后台链，
 * turn/end 返回时落盘还没完成。轮询到判定成立为止，而不是只等「有事件」——
 * 只等事件数的话会读到「第一个事件刚写进去、还没复核」的中间态。
 */
async function waitSummary(file, scope, sid, done) {
  const read = () => new StatsStore(file, { info() {}, warn() {} }).summary(scope, sid)
  let sum = await read()
  for (let i = 0; i < 60; i += 1) {
    if (done(sum)) return sum
    await new Promise((r) => setTimeout(r, 50))
    sum = await read()
  }
  return sum
}

async function waitTurnRecord(file, sid, turn, done) {
  const read = () => new StatsStore(file, { info() {}, warn() {} }).turnRecord(sid, turn)
  let rec = await read()
  for (let i = 0; i < 60; i += 1) {
    if (done(rec)) return rec
    await new Promise((r) => setTimeout(r, 50))
    rec = await read()
  }
  return rec
}

// ── A + K：gate(turn 7) 与 auto(turn 8) 撞在同一复核点 ────────────────────────
// 旧实现：verify(8) 只取最后一条匹配事件（auto），gate 永远停在待复核
//         → verifiedEvents=1、依从率分母偏小、reportedBytes 那一份体积永远缺。
{
  const statsFile = join(root, 'a', 'stats.json')
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: true, statsFile, logFile: '' })
  const agent = makeAgent('sess-a')
  const leftover = join(cwd, 'probe-a7.mjs')

  await startTurn(ctx, agent, 7)
  await writeThrough(ctx, agent, leftover, 'x')
  await stop(ctx, agent, 7)
  check('A · turn 7 拦了', agent.steered.length === 1, `steers=${agent.steered.length}`)
  await endTurn(ctx, agent, 7) // verify(7)：这一刻还没有轮到复核

  await startTurn(ctx, agent, 8)
  const selfCleaned = join(cwd, 'tmp-a8.mjs')
  await writeThrough(ctx, agent, selfCleaned, 'y')
  await rm(selfCleaned, { force: true })
  await stop(ctx, agent, 8) // 自己清干净了 → 写一条 kind='auto'，verifyAtTurn=8
  check('A · turn 8 没有可拦的', agent.steered.length === 1, `steers=${agent.steered.length}`)
  await endTurn(ctx, agent, 8) // verify(8)：gate(7) 与 auto(8) 都在这里等着

  const sum = await waitSummary(statsFile, 'all', '', (s) => s.events === 2 && s.unverifiedEvents === 0)
  check('A · 两条待复核事件都复核了', sum.verifiedEvents === 2,
    `verified=${sum.verifiedEvents} events=${sum.events}`)
  check('A · 没有事件停在待复核', sum.unverifiedEvents === 0, `unverified=${sum.unverifiedEvents}`)
  check('A · gate 那条的残留被算成仍在', sum.remaining === 1 && sum.cleaned === 0,
    `cleaned=${sum.cleaned} remaining=${sum.remaining}`)
  check('K · auto 不算拦截', sum.gates === 1, `gates=${sum.gates}`)
  check('K · auto 轮单独计数', sum.autoRounds === 1, `autoRounds=${sum.autoRounds}`)
  check('K · events 保留总条数', sum.events === 2, `events=${sum.events}`)
  check('B · recent 两条都在而且都已复核',
    (sum.recent ?? []).length === 2 && sum.recent.every((r) => r.verify !== null),
    JSON.stringify((sum.recent ?? []).map((r) => `${r.turn}:${r.kind}:${r.verify === null ? 'pending' : 'done'}`)))

  const ownTurn = await waitTurnRecord(statsFile, 'sess-a', 7, (r) => r?.own === true)
  check('L · turn 7 的徽章是自己的清单', ownTurn?.own === true && ownTurn?.temps === 1,
    JSON.stringify({ own: ownTurn?.own, temps: ownTurn?.temps }))
  const quietTurn = await waitTurnRecord(statsFile, 'sess-a', 8, (r) => r?.own === false)
  check('L · turn 8 徽章不串上一轮的清单',
    quietTurn?.own === false && quietTurn?.temps === 0 && quietTurn?.backups === 0,
    JSON.stringify({ own: quietTurn?.own, temps: quietTurn?.temps, backups: quietTurn?.backups }))
  check('C · turn 8 的 kind 由自己决定（auto，不是 gate）', quietTurn?.kind === 'auto', String(quietTurn?.kind))
  check('C · turn 8 知道自己带了上一轮的复核', quietTurn?.carried === true, String(quietTurn?.carried))
  await rm(join(root, 'a'), { recursive: true, force: true })
}

// ── B：同一 (sid, turn) 同时有 gate 与 auto（resume/fork 复用轮次时的真实形状）──
{
  const file = join(root, 'b', 'stats.json')
  const store = new StatsStore(file, { info() {}, warn() {} })
  const base = { cwd, sid: 'sess-b', steerMode: 'followup', keep: 3, mode: 'steer', sizes: {}, preCleaned: [] }
  await store.recordGate({ ...base, turn: 5, kind: 'gate', verifyAtTurn: 5, temps: ['probe-b5.mjs'], backups: ['probe-b5.mjs.bak-1'], pruned: [] })
  await store.recordGate({ ...base, turn: 5, kind: 'auto', verifyAtTurn: 5, temps: [], backups: [], pruned: [] })
  const sum = await new StatsStore(file, { info() {}, warn() {} }).summary('all', 'sess-b')
  check('B · 同轮只出一条 recent', (sum.recent ?? []).length === 1, `recent=${(sum.recent ?? []).length}`)
  check('B · 留下的是 gate 那条（auto 不许挤掉它）', sum.recent?.[0]?.kind === 'gate', String(sum.recent?.[0]?.kind))
  check('B · 留下的那条带着清单', sum.recent?.[0]?.temps === 1, String(sum.recent?.[0]?.temps))
  await rm(join(root, 'b'), { recursive: true, force: true, maxRetries: 5 })
}

// ── K：一整本账里只有 auto 事件时，gates 必须是 0 ────────────────────────────
// 旧实现 gates = 事件总数 → 面板「拦截次数」长期虚高，且 noData 提示永不出现。
{
  const file = join(root, 'k', 'stats.json')
  const store = new StatsStore(file, { info() {}, warn() {} })
  await store.recordGate({
    cwd, sid: 'sess-k', turn: 1, kind: 'auto', verifyAtTurn: 1, temps: [], backups: [],
    pruned: [], sizes: {}, keep: 3, mode: 'steer', steerMode: 'followup',
    preCleaned: [{ rel: 'tmp-k.mjs', size: 100 }]
  })
  const sum = await new StatsStore(file, { info() {}, warn() {} }).summary('all', 'sess-k')
  check('K · 纯 auto 账本 gates=0', sum.gates === 0, `gates=${sum.gates}`)
  check('K · 纯 auto 账本 autoRounds=1', sum.autoRounds === 1, `autoRounds=${sum.autoRounds}`)
  check('K · 但 preCleaned 有数（面板据此判断「有记录」）', sum.preCleaned === 1, `preCleaned=${sum.preCleaned}`)
  check('K · bySession 行的 gates 也不含 auto', sum.bySession?.[0]?.gates === 0,
    String(sum.bySession?.[0]?.gates))
  await rm(join(root, 'k'), { recursive: true, force: true, maxRetries: 5 })
}

// ── E：带引号的含空格路径 ───────────────────────────────────────────────────
// 旧实现先 split(/[\s;&|()<>]+/) 再 unquote，引号在切分前就丢了：
//   `rm -f "…/my dir/junk-e.dat"`  → 切成 `…/my` 与 `dir\junk-e.dat`
//       第一段是目录（不是文件）、第二段相对 cwd 解析到错处 → 两个都 stat 不到
//   `cd "…/my dir" && rm -f junk-f.dat` → cd 的 base 被切成 `…/my`，相对名解析到错处
// 后果：这两个文件明明被删了，却一条都记不进来 ——「已释放空间」少报。
// Windows 用户目录带空格是常态（`C:\Users\John Doe\`）。
//
// 这两个文件刻意不叫 probe-*/tmp-*/…，也不发 fs/write-intent：
// 只有这样它们才只能靠 tool/call 实参抽取（touched 通道）被发现，
// 也就是唯一会走 shellTokens 的那条路。
{
  const statsFile = join(root, 'e', 'stats.json')
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: true, statsFile, logFile: '' })
  const agent = makeAgent('sess-e')
  const spaced = join(cwd, 'my dir')
  await mkdir(spaced, { recursive: true })

  await startTurn(ctx, agent, 1)
  const absoluteTarget = join(spaced, 'junk-e.dat')
  await writeFile(absoluteTarget, 'zzz')
  await callTool(ctx, agent, 1, 'ops_bash', { command: `rm -f "${absoluteTarget}"` }, async () => {
    await rm(absoluteTarget, { force: true })
  })
  const relativeTarget = join(spaced, 'junk-f.dat')
  await writeFile(relativeTarget, 'yy')
  await callTool(ctx, agent, 1, 'ops_bash', { command: `cd "${spaced}" && rm -f junk-f.dat` }, async () => {
    await rm(relativeTarget, { force: true })
  })
  await stop(ctx, agent, 1)
  check('E · 两个都清掉了 → 不打扰模型', agent.steered.length === 0, `steers=${agent.steered.length}`)
  await endTurn(ctx, agent, 1)

  const rec = await waitTurnRecord(statsFile, 'sess-e', 1, (r) => (r?.preCleaned ?? 0) > 0)
  check('E · 引号内的空格路径被完整认出（两个，不是一个碎片）',
    rec?.preCleaned === 2, `preCleaned=${rec?.preCleaned}`)
  check('E · 体积按真实字节记（3 + 2）', rec?.preCleanedBytes === 5, `bytes=${rec?.preCleanedBytes}`)
  await rm(join(root, 'e'), { recursive: true, force: true, maxRetries: 5 })
}

// ── M：多链接文件删掉一个名字，不释放任何字节 ────────────────────────────────
// 旧实现用 stat：链接目标的体积被记成「清掉它能腾出的空间」。
// 硬链接不需要管理员权限，所以这里用它（符号链接在 Windows 非开发者模式下 EPERM）。
{
  const statsFile = join(root, 'm', 'stats.json')
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: true, statsFile, logFile: '' })
  const agent = makeAgent('sess-m')
  const original = join(cwd, 'payload-big.bin')
  const hardCopy = join(cwd, 'probe-m.mjs')

  await startTurn(ctx, agent, 1)
  await writeFile(original, 'z'.repeat(5 * 1024 * 1024))
  await ctx.emitWaterfall('fs/write-intent', { targetKey: hardCopy }, { agent }, () => undefined)
  await link(original, hardCopy)
  await ctx.emitPlain('fs/observed', { targetKey: hardCopy }, { kind: 'present' }, { agent })
  await stop(ctx, agent, 1)
  check('M · 多链接的临时件照样被报出来', agent.steered.length === 1, `steers=${agent.steered.length}`)
  await endTurn(ctx, agent, 1)

  const sum = await waitSummary(statsFile, 'all', '', (s) => s.events > 0 && s.reportedTemps > 0)
  check('M · 清单条数照常', sum.reportedTemps === 1, `reportedTemps=${sum.reportedTemps}`)
  check('M · 但体积记 0（inode 还挂在原名下）', sum.reportedBytes === 0, `reportedBytes=${sum.reportedBytes}`)
  await rm(join(root, 'm'), { recursive: true, force: true, maxRetries: 5 })
}

// ── O：归属判据 —— 只提醒「本会话里模型自己动过手」的临时件 ──────────────────
// 旧实现按目录整批报：.agent-tmp/ 里任何文件都进 steer 清单，包括别的会话留下的、
// 用户手工拷进来的。模型被指挥去删一批它从没创建过的东西。
{
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: false, logFile: '' })
  const agent = makeAgent('sess-o1')
  const tmpDir = join(cwd, '.agent-tmp')

  // 来源未知：本轮一个字都没写过，只是躺在约定目录里。
  await mkdir(tmpDir, { recursive: true })
  const ancient = join(tmpDir, 'ancient.log')
  await writeFile(ancient, 'old')
  await utimes(ancient, 1600000000, 1600000000)

  await startTurn(ctx, agent, 1)
  // 本会话真的写过的那一个。
  const mine = join(tmpDir, 'mine.log')
  await writeThrough(ctx, agent, mine, 'x')
  await stop(ctx, agent, 1)

  check('O · 本轮写过的临时件被拦下', agent.steered.length === 1, `steers=${agent.steered.length}`)
  const text = agent.steered[0]?.content?.[0]?.text ?? ''
  check('O · 清单里只有自己写的', text.includes('mine.log'), text.slice(0, 80))
  check('O · 来源未知的不出现', !text.includes('ancient.log'), text.slice(0, 80))
  await endTurn(ctx, agent, 1)

  // 跨轮累积：下一轮什么都没写，但第 1 轮写的那份还在 → 仍然算「本会话的」。
  await startTurn(ctx, agent, 2)
  await stop(ctx, agent, 2)
  check('O · 跨轮仍认得出本会话写过的', agent.steered.length === 2, `steers=${agent.steered.length}`)
  const text2 = agent.steered[1]?.content?.[0]?.text ?? ''
  check('O · 第 2 轮清单含第 1 轮那份', text2.includes('mine.log'), text2.slice(0, 80))
  check('O · 第 2 轮仍不碰来源未知的', !text2.includes('ancient.log'), text2.slice(0, 80))
  await endTurn(ctx, agent, 2)

  // 另一个会话看到的是同一个目录：它没写过 mine.log，就不该被叫去删。
  const other = makeAgent('sess-o2')
  await startTurn(ctx, other, 1)
  await stop(ctx, other, 1)
  check('O · 别的会话不动本会话的产物', other.steered.length === 0, `steers=${other.steered.length}`)
  await endTurn(ctx, other, 1)

  await rm(join(cwd, '.agent-tmp'), { recursive: true, force: true, maxRetries: 5 })
}

// ── O2：备份家族的种子也不许用来源不明的文件 ───────────────────────────────
// 旧实现把目录扫描结果一起塞进 seeds：.agent-tmp/ 里一份来历不明的 x.bak-1 会把 x
// 拉进家族，凑够 keep 之外的份数后 prune 模式真的会去删它。
{
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: false, logFile: '', backupRetention: { keep: 1, mode: 'prune' } })
  const agent = makeAgent('sess-o3')
  const tmpDir = join(cwd, '.agent-tmp')
  await mkdir(tmpDir, { recursive: true })

  // 两份「别人留下的」备份，本轮一个字没写。
  const stray0 = join(tmpDir, 'stray.txt.bak-0')
  const stray1 = join(tmpDir, 'stray.txt.bak-1')
  await writeFile(stray0, 'a')
  await writeFile(stray1, 'b')
  await utimes(stray0, 1600000000, 1600000000)
  await utimes(stray1, 1600000001, 1600000001)

  await startTurn(ctx, agent, 1)
  await stop(ctx, agent, 1)
  await endTurn(ctx, agent, 1)

  check('O2 · 来源未知的备份一份都不删', (await exists(stray0)) && (await exists(stray1)),
    `alive=${[await exists(stray0), await exists(stray1)].join(',')}`)
  check('O2 · 没有东西可报时也不打扰模型', agent.steered.length === 0, `steers=${agent.steered.length}`)
  await rm(join(cwd, '.agent-tmp'), { recursive: true, force: true, maxRetries: 5 })
}

// ── R1/R2：备份家族由备份通道独占，保留份不能被临时段再催删 ────────────────────
// 旧实现：*.bak-* 同时命中临时模式，本轮写出的 5 份会被整体列进临时段。steer 下与
// 「不要动最近 3 份」直接矛盾；prune 删掉超量 2 份后，又把留下的 3 份叫「临时件」。
for (const mode of ['steer', 'prune']) {
  const dir = join(root, `r1-${mode}`)
  await mkdir(dir, { recursive: true })
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: false, logFile: '', messageLocale: 'zh', backupRetention: { keep: 3, mode } })
  const agent = makeAgent(`sess-r1-${mode}`, dir)
  const t0 = Date.now() - 120000
  await startTurn(ctx, agent, 1)
  await writeThrough(ctx, agent, join(dir, 'data.yml'), 'original')
  for (let i = 1; i <= 5; i += 1) {
    const p = join(dir, `data.yml.bak-${i}`)
    await writeThrough(ctx, agent, p, `body-${i}`)
    await utimes(p, new Date(t0 + i * 1000), new Date(t0 + i * 1000))
  }
  await stop(ctx, agent, 1)
  const text = agent.steered[0]?.content?.[0]?.text ?? ''
  const names = (await readdir(dir)).filter((n) => n !== 'data.yml').sort()
  if (mode === 'steer') {
    check('R1 steer · 保留备份不再出现在临时段', !text.includes('收尾前清场'), text.split('\n')[0] || '(no message)')
    check('R1 steer · 仍只把最旧两份列为超量',
      text.includes('备份超量') && text.includes('data.yml.bak-1') && text.includes('data.yml.bak-2') &&
      !text.includes('data.yml.bak-3') && !text.includes('data.yml.bak-4') && !text.includes('data.yml.bak-5'),
      text.replaceAll('\n', ' | ').slice(0, 160))
    check('R1 steer · 一份都没删', names.length === 5, names.join(','))
  } else {
    check('R2 prune · 自动删最旧两份、留最新三份',
      names.join(',') === 'data.yml.bak-3,data.yml.bak-4,data.yml.bak-5', names.join(',') || '-')
    check('R2 prune · 删完即无残留，不再 steer', agent.steered.length === 0,
      `steers=${agent.steered.length} ${text.replaceAll('\n', ' | ').slice(0, 100)}`)
  }
}

// ── R3：mtime 全部相等且横跨 keep 边界 → 无法证明谁更旧，整族一份都不 prune ──────
{
  const dir = join(root, 'r3')
  await mkdir(dir, { recursive: true })
  const same = new Date(1700000300000)
  await writeFile(join(dir, 'cfg.txt'), 'original')
  for (let i = 1; i <= 5; i += 1) {
    const p = join(dir, `cfg.txt.bak-${i}`)
    await writeFile(p, `generation-${i}`)
    await utimes(p, same, same)
  }
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: false, logFile: '', backupRetention: { keep: 2, mode: 'prune' } })
  const agent = makeAgent('sess-r3', dir)
  await startTurn(ctx, agent, 1)
  await writeThrough(ctx, agent, join(dir, 'cfg.txt'), 'original')
  await stop(ctx, agent, 1)
  const names = (await readdir(dir)).filter((n) => n.includes('.bak-')).sort()
  check('R3 等 mtime 横跨保留边界 · 一份都不删（不能借字典序留旧删新）', names.length === 5, names.join(',') || '-')
  check('R3 等 mtime 横跨保留边界 · 不把无法判断的备份推给模型', agent.steered.length === 0,
    `steers=${agent.steered.length}`)
}

// ── R4：mtime 相等只发生在保留区内，边界之外严格更旧的仍可安全删除 ─────────────
{
  const dir = join(root, 'r4')
  await mkdir(dir, { recursive: true })
  const t0 = 1700000400
  await writeFile(join(dir, 'mix.txt'), 'original')
  const mtimes = { 1: t0 - 100, 2: t0, 3: t0, 4: t0, 5: t0 + 100 }
  for (let i = 1; i <= 5; i += 1) {
    const p = join(dir, `mix.txt.bak-${i}`)
    await writeFile(p, `generation-${i}`)
    await utimes(p, mtimes[i], mtimes[i])
  }
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: false, logFile: '', backupRetention: { keep: 2, mode: 'prune' } })
  const agent = makeAgent('sess-r4', dir)
  await startTurn(ctx, agent, 1)
  await writeThrough(ctx, agent, join(dir, 'mix.txt'), 'original')
  await stop(ctx, agent, 1)
  const names = (await readdir(dir)).filter((n) => n.includes('.bak-')).sort()
  check('R4 只在保留区打平 · 严格更旧的 bak-1 仍被清理', !names.includes('mix.txt.bak-1'), names.join(',') || '-')
  check('R4 只在保留区打平 · 边界同时间的 bak-2/3/4 与最新 bak-5 全留',
    names.join(',') === 'mix.txt.bak-2,mix.txt.bak-3,mix.txt.bak-4,mix.txt.bak-5', names.join(',') || '-')
  check('R4 清理完成后不 steer', agent.steered.length === 0, `steers=${agent.steered.length}`)
}

// ── R5：README 真实命名 .bak-autodetect-YYYYMMDD-HHMMSS 经 shell 创建也要入家族 ──
{
  const dir = join(root, 'r5')
  await mkdir(dir, { recursive: true })
  const t0 = Date.now() - 120000
  await writeFile(join(dir, 'cordis.patch.yml'), 'original')
  await utimes(join(dir, 'cordis.patch.yml'), new Date(t0), new Date(t0))
  for (let i = 1; i <= 3; i += 1) {
    const p = join(dir, `cordis.patch.yml.bak-${i}`)
    await writeFile(p, `old-${i}`)
    await utimes(p, new Date(t0 + i * 1000), new Date(t0 + i * 1000))
  }
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: false, logFile: '', messageLocale: 'zh' })
  const agent = makeAgent('sess-r5', dir)
  await startTurn(ctx, agent, 1)
  const freshName = 'cordis.patch.yml.bak-autodetect-20261102-080912'
  await callTool(ctx, agent, 1, 'bash', { command: `cp cordis.patch.yml ${freshName}` }, async () => {
    await writeFile(join(dir, freshName), 'new-snapshot')
    await utimes(join(dir, freshName), new Date(), new Date())
  })
  await stop(ctx, agent, 1)
  const text = agent.steered[0]?.content?.[0]?.text ?? ''
  check('R5 长后缀新备份经 shell 创建后家族被看见', text.includes('备份超量') && text.includes('cordis.patch.yml.bak-1'),
    text.replaceAll('\n', ' | ').slice(0, 140) || '(no message)')
  check('R5 新备份算保留份，不进临时段也不进超量段',
    !text.includes('收尾前清场') && !text.includes('autodetect'), text.replaceAll('\n', ' | ').slice(0, 140))
}

// ── R6：无扩展名的约定前缀临时件（shell 重定向创建）同样不能漏 ─────────────────
{
  const dir = join(root, 'r6')
  await mkdir(dir, { recursive: true })
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: false, logFile: '', messageLocale: 'zh' })
  const agent = makeAgent('sess-r6', dir)
  await startTurn(ctx, agent, 1)
  await callTool(ctx, agent, 1, 'bash', { command: 'printf hi > tmp-note' }, async () => {
    await writeFile(join(dir, 'tmp-note'), 'hi')
  })
  await stop(ctx, agent, 1)
  const text = agent.steered[0]?.content?.[0]?.text ?? ''
  check('R6 扩展名为空但命中 tmp-* 的 shell 产物被报出', text.includes('tmp-note'), text.replaceAll('\n', ' | ').slice(0, 100) || '(no message)')
}

// ── R7：cd 到单段相对目录后写入 .agent-tmp，归属必须成立 ───────────────────────
{
  const dir = join(root, 'r7')
  await mkdir(join(dir, '.agent-tmp'), { recursive: true })
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: false, logFile: '', messageLocale: 'zh' })
  const agent = makeAgent('sess-r7', dir)
  await startTurn(ctx, agent, 1)
  await callTool(ctx, agent, 1, 'bash', { command: 'cd .agent-tmp && printf hi > probe-out.txt' }, async () => {
    await writeFile(join(dir, '.agent-tmp', 'probe-out.txt'), 'hi')
  })
  await stop(ctx, agent, 1)
  const text = agent.steered[0]?.content?.[0]?.text ?? ''
  check('R7 cd 单段相对目录后写入的约定目录文件被认领', text.includes('.agent-tmp/probe-out.txt'),
    text.replaceAll('\n', ' | ').slice(0, 120) || '(no message)')
}

// ── R8：Windows 大小写不敏感的文件系统上，同一家族不能因拼写分裂 ───────────────
if (process.platform === 'win32') {
  const dir = join(root, 'r8')
  await mkdir(dir, { recursive: true })
  const t0 = Date.now() - 120000
  await writeFile(join(dir, 'Config.yml'), 'original')
  await utimes(join(dir, 'Config.yml'), new Date(t0), new Date(t0))
  for (let i = 1; i <= 3; i += 1) {
    const p = join(dir, `Config.yml.bak-${i}`)
    await writeFile(p, `old-${i}`)
    await utimes(p, new Date(t0 + i * 1000), new Date(t0 + i * 1000))
  }
  const ctx = makeCtx()
  apply(ctx, { enabled: true, stats: false, logFile: '', messageLocale: 'zh' })
  const agent = makeAgent('sess-r8', dir)
  await startTurn(ctx, agent, 1)
  // fs 服务给的是盘上规范大小写（Config.yml），且本轮确实改过原件 → 一个 seed。
  await writeThrough(ctx, agent, join(dir, 'Config.yml'), 'original-edited')
  // shell 以全小写绝对路径访问同一目录、写出第 4 份 → 另一组拼写的 seed。
  // 两个 seed 指向同一目录／同一家族，planBackups 必须按 fold 后只处理一次。
  const aliasOriginal = join(dir, 'Config.yml').toLowerCase()
  const aliasBackup = join(dir, 'config.yml.bak-4').toLowerCase()
  await callTool(ctx, agent, 1, 'bash', { command: `cp "${aliasOriginal}" "${aliasBackup}"` }, async () => {
    await writeFile(join(dir, 'config.yml.bak-4'), 'new-snapshot')
    await utimes(join(dir, 'config.yml.bak-4'), new Date(), new Date())
  })
  await stop(ctx, agent, 1)
  const text = agent.steered[0]?.content?.[0]?.text ?? ''
  check('R8 Windows 混合大小写 · 同族 4 份被合并计数并报出真正的旧份',
    text.includes('备份超量') && text.includes('Config.yml.bak-1'),
    text.replaceAll('\n', ' | ').slice(0, 140) || '(no message)')
  check('R8 Windows 混合大小写 · 新备份与保留份不进临时段',
    !text.includes('收尾前清场') && !text.includes('config.yml.bak-4'), text.replaceAll('\n', ' | ').slice(0, 140))
  check('R8 Windows 目录别名 · 同一家族只出一个 plan，超量条目不重复',
    text.split('Config.yml.bak-1').length - 1 === 1, `occurrences=${text.split('Config.yml.bak-1').length - 1}`)
} else {
  check('R8 Windows 大小写折叠 · 非 win32 跳过', true, 'SKIP: win32-only case folding')
}

await rm(root, { recursive: true, force: true, maxRetries: 5 })

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  for (const f of failed) console.log(`  FAILED: ${f.label}`)
  process.exit(1)
}
