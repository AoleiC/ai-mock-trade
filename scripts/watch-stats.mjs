#!/usr/bin/env node
// 盯盘运行数据统计：token / 耗时 / 超时降级 / 阶段明细 / 选股漏斗 / 空转归因
// 用法：npm run watch-stats [YYYY-MM-DD] [--all] [--top N]
//   --all    追加逐轮明细
//   --top N  追加最贵的 N 个轮次（默认不显示）
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const dataDir = join(scriptDir, "..", "data");

// ── 参数解析 ──
const argv = process.argv.slice(2);
const flags = { all: false, top: 0, date: undefined };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--all") flags.all = true;
  else if (a === "--top") flags.top = Number(argv[++i] ?? 5);
  else if (/^\d{4}-\d{2}-\d{2}$/.test(a)) flags.date = a;
  else {
    console.error(`参数无法识别: ${a}（用法: watch-stats [YYYY-MM-DD] [--all] [--top N]）`);
    process.exit(1);
  }
}

// 列出可用的 trace 日期（升序）
const traceDates = existsSync(dataDir)
  ? readdirSync(dataDir)
      .map((f) => /^pipeline-trace-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f))
      .filter(Boolean)
      .map((m) => m[1])
      .sort()
  : [];

// 解析日期参数：默认今天，无 trace 则取最近一个
const today = new Date().toLocaleDateString("sv-SE"); // sv-SE 输出 YYYY-MM-DD
const tradeDate = flags.date ?? (traceDates.includes(today) ? today : traceDates[traceDates.length - 1]);
if (!tradeDate) {
  console.error("未找到任何 data/pipeline-trace-YYYY-MM-DD.jsonl");
  process.exit(1);
}

const tracePath = join(dataDir, `pipeline-trace-${tradeDate}.jsonl`);
const rounds = readFileSync(tracePath, "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const sum = (arr, f) => arr.reduce((a, b) => a + (f ? f(b) : b), 0);
const wan = (n) => (n / 10000).toFixed(1);
const pct = (n, t) => (t ? ((n / t) * 100).toFixed(1) + "%" : "-");
// 中日韩字符按 2 列宽计算，保证表格对齐
const dispW = (s) => [...String(s)].reduce((a, ch) => a + (ch.codePointAt(0) > 0x2e80 ? 2 : 1), 0);
const padL = (s, n) => " ".repeat(Math.max(0, n - dispW(s))) + String(s);
const padR = (s, n) => String(s) + " ".repeat(Math.max(0, n - dispW(s)));

// ── 耗时统计 ──
const walls = rounds.map((r) => r.wall_ms).sort((a, b) => a - b);
const q = (p) => Math.round((walls[Math.min(Math.floor(walls.length * p), walls.length - 1)] ?? 0) / 1000);

// ── token 统计（轮级 usage：tokens_uncached / tokens_cached 为两个口径）──
const uncached = sum(rounds, (r) => r.usage?.tokens_uncached ?? 0);
const cached = sum(rounds, (r) => r.usage?.tokens_cached ?? 0);
const totalTokens = uncached + cached;
const sessions = sum(rounds, (r) => r.usage?.sessions ?? 0);

// ── 超时/降级异常 ──
const degraded = rounds.flatMap((r) =>
  (r.stages ?? [])
    .filter((s) => s.status === "degraded")
    .map((s) => `${r.round} ${s.id}: ${s.reason ?? "未知原因"}`),
);

// ── 会话执行痕迹（源头已入 trace：旧 trace 行缺字段按 0 计）──
const stages = rounds.flatMap((r) => r.stages ?? []);
const retried = stages.filter((s) => s.retried).length;
const jsonRepaired = stages.filter((s) => s.json_repaired).length;
const toolCalls = stages.reduce((a, s) => a + Number(s.tool_calls ?? 0), 0);
const s1 = stages.filter((s) => s.id === "s1_verdict");
const s1Inputs = s1.map((s) => Number(s.input_chars ?? 0)).filter((n) => n > 0);

// ── 成交统计 ──
const orders = rounds.flatMap((r) => r.orders ?? []);
const filled = orders.filter((o) => o.status === "submitted" || o.deal_volume > 0);
const skipped = orders.filter((o) => o.status === "skipped");

// ═══ 阶段明细（按阶段 id 归组：s3a_batch_1..8 → s3a_batch_*）═══
// 注意：stage.tokens 已是「未命中+命中」的总量，cached_tokens 是其中的命中部分
const groupKey = (id) => id.replace(/\d+$/, "*");
const groups = new Map();
for (const s of stages) {
  const key = groupKey(s.id);
  if (!groups.has(key)) {
    groups.set(key, { key, ids: new Set(), n: 0, status: {}, wall: 0, tok: 0, cached: 0, chars: 0, tc: 0 });
  }
  const g = groups.get(key);
  g.ids.add(s.id);
  g.n++;
  g.status[s.status] = (g.status[s.status] ?? 0) + 1;
  g.wall += Number(s.wall_ms ?? 0);
  g.tok += Number(s.tokens ?? 0);
  g.cached += Number(s.cached_tokens ?? 0);
  g.chars += Number(s.input_chars ?? 0);
  g.tc += Number(s.tool_calls ?? 0);
}
const groupList = [...groups.values()].sort((a, b) => b.tok - a.tok);

// ═══ 选股漏斗 ═══
const stageOf = (r, id) => (r.stages ?? []).find((s) => s.id === id);
const openAllowed = rounds.filter((r) => stageOf(r, "s1_verdict")?.output_brief?.open_allowed === true);
const openBlocked = rounds.filter((r) => stageOf(r, "s1_verdict")?.output_brief?.open_allowed === false);
const openUnknown = rounds.filter((r) => stageOf(r, "s1_verdict")?.output_brief?.open_allowed === undefined);
const poolRuns = rounds.filter((r) => stageOf(r, "s3_pool")?.status === "ok");

const chainCnt = {};
let candTotal = 0;
for (const r of rounds) {
  for (const c of r.candidates ?? []) {
    candTotal++;
    for (const ch of c.chain ?? []) chainCnt[ch] = (chainCnt[ch] ?? 0) + 1;
  }
}
const vCount = (k) => chainCnt[k] ?? 0;
const finalPicked = ["final:1", "final:2", "final:3", "final:4", "final:5"].reduce((a, k) => a + vCount(k), 0);
const verdictKinds = {};
for (const r of rounds) {
  const v = stageOf(r, "s4_verify");
  for (const x of v?.verdicts ?? []) {
    const kind = String(x).split(":")[1] ?? "unknown";
    verdictKinds[kind] = (verdictKinds[kind] ?? 0) + 1;
  }
}

// ═══ 空转归因素材 ═══
const nodeDist = {};
for (const r of rounds) {
  const n = stageOf(r, "s1_verdict")?.output_brief?.market_node ?? "（判定缺位/降级）";
  nodeDist[n] = (nodeDist[n] ?? 0) + 1;
}
const poolRoundTok = sum(
  rounds.filter((r) => stageOf(r, "s3_pool")?.status === "ok"),
  (r) => (r.usage?.tokens_uncached ?? 0) + (r.usage?.tokens_cached ?? 0),
);

// 阶段中文名（报表给人看，原始 id 保留在 trace 里供 grep）
const STAGE_LABEL = {
  s1_verdict: "判断",
  s2_sell: "持仓卖出",
  s3_pool: "拉池",
  s3a_batch_: "批量初筛",
  s3b_final: "最终定名单",
  s4_verify: "候选核验",
  s5_execute: "下单",
  s6_summary: "盘面总结",
  r0_facts: "复盘取数",
  r1_review: "复盘会话",
};
const stageLabel = (key) => STAGE_LABEL[key.replace(/\*$/, "")] ?? key;

const lines = [];
const push = (s = "") => lines.push(String(s).trimEnd());

// ── 头部一行概况 ──
push(`盯盘统计 · ${tradeDate}`);
const reviewCnt = rounds.filter((r) => r.mode === "review").length;
push(`共 ${rounds.length} 轮${reviewCnt ? `（盯盘 ${rounds.length - reviewCnt} / 复盘 ${reviewCnt}）` : ""}`);
push(`总耗时 ${(+sum(walls) / 60000).toFixed(1)} 分钟（中位 ${q(0.5)}s 峰值 ${q(1)}s）`);
push(`消耗 ${wan(totalTokens)} 万 token（未命中 ${wan(uncached)} / 命中 ${wan(cached)}）`);
push(`发起 ${sessions} 次会话`);
// 失败轮 = 链上任一阶段 degraded/error（判定中断、买链中途失败跳到总结都算）；休市整轮跳过不算
const failedRounds = rounds.filter((r) => (r.stages ?? []).some((s) => s.status === "degraded" || s.status === "error"));
const failReasons = {};
for (const r of failedRounds) {
  for (const s of r.stages ?? []) {
    if (s.status !== "degraded" && s.status !== "error") continue;
    const text = String(s.reason ?? "未注明原因").slice(0, 30);
    failReasons[text] = (failReasons[text] ?? 0) + 1;
  }
}
const reasonText = Object.entries(failReasons)
  .sort((a, b) => b[1] - a[1])
  .map(([k, v]) => (v > 1 ? `${k}×${v}` : k))
  .join("，");
push(`失败 ${failedRounds.length} 次${reasonText ? `（${reasonText}）` : ""}`);

// ── 花费（各环节，0 消耗不列）──
push();
push("花费 token");
for (const g of groupList.filter((g) => g.tok > 0)) {
  push(
    "  " + padR(stageLabel(g.key) + (g.ids.size > 1 ? `×${g.ids.size}` : ""), 12)
      + padL(`${g.n} 次`, 8) + padL(`${wan(g.tok)} 万`, 11) + padL(pct(g.tok, totalTokens), 8)
      + ` ${Math.round(g.wall / 1000)}s`,
  );
}

// ── 选股 ──
if (poolRuns.length || openAllowed.length || candTotal) {
  push();
  push("选股");
  push(
    `  放行 ${openAllowed.length} 轮 · 挡住 ${openBlocked.length} 轮`
      + (poolRuns.length ? `｜拉池 ${poolRuns.length} 次 ${candTotal} 只` : ""),
  );
  if (candTotal) {
    push(
      `  过初筛 ${vCount("elim:pass")} → 批量评估 ${vCount("emerged")} → 进核验 ${finalPicked}`
        + ` → 否 ${Object.entries(verdictKinds).filter(([k]) => k === "veto").reduce((a, [, v]) => a + v, 0)}`
        + ` → 成交 ${filled.length}`,
    );
    const verdictTexts = rounds.flatMap((r) => (stageOf(r, "s4_verify")?.verdicts ?? []).map(String));
    const buckets = [
      ["趋势", /趋势/],
      ["分时", /分时/],
      ["衰竭", /衰竭/],
      ["位置", /位置|拉升/],
    ];
    const main = buckets
      .map(([label, re]) => [label, verdictTexts.filter((t) => re.test(t)).length])
      .filter(([, n]) => n > 0)
      .map(([label, n]) => `${label} ${n}`)
      .join(" · ");
    if (main) push(`  否决主因：${main}`);
  }
}

// ── 空转 ──
if (openBlocked.length || (openAllowed.length && !filled.length)) {
  push();
  push("空转");
  if (openBlocked.length) {
    push(
      `  ${openBlocked.length} 轮：条件不达标没选股（不花钱）`
        + `｜节点 ${Object.entries(nodeDist).map(([k, v]) => `${k}×${v}`).join(" ")}`,
    );
  }
  if (openAllowed.length && !filled.length) {
    push(
      `  ${openAllowed.length} 轮：${candTotal} 只 → 进核验 ${finalPicked} 只全否 → 白花 ${Math.round(poolRoundTok / 10000)} 万（${pct(poolRoundTok, totalTokens)}）`,
    );
  }
}

// ── 异常（一行）──
const anomaly = [];
if (degraded.length) anomaly.push(`降级 ${degraded.length} 次：${degraded.map((d) => d.split(" ")[0]).join("、")}`);
if (retried) anomaly.push(`重试 ${retried} 次`);
if (jsonRepaired) anomaly.push(`JSON 修复 ${jsonRepaired} 次`);
if (toolCalls) anomaly.push(`工具调用 ${toolCalls} 次`);
if (s1Inputs.length > 1) anomaly.push(`判断输入 ${s1Inputs[0]}→${s1Inputs[s1Inputs.length - 1]} 字`);
if (anomaly.length) {
  push();
  push(`异常 ${anomaly.join("｜")}`);
}

// ── 可选：最贵轮次（--top N）──
if (flags.top > 0) {
  push();
  push(`最贵 ${flags.top} 轮`);
  const topRounds = [...rounds]
    .map((r) => ({
      r,
      s: r.usage?.sessions ?? 0,
      tot: (r.usage?.tokens_uncached ?? 0) + (r.usage?.tokens_cached ?? 0),
    }))
    .sort((a, b) => b.tot - a.tot)
    .slice(0, flags.top);
  for (const x of topRounds) {
    const pool = stageOf(x.r, "s3_pool")?.status === "ok" ? "拉池" : "没选股";
    push(
      `  ${x.r.round}  ${wan(x.tot)} 万｜${x.s} 会话｜${Math.round(x.r.wall_ms / 1000)}s｜${pool}`,
    );
  }
}

// ── 逐轮情况（按时间顺序）──
push();
push("逐轮");
for (const r of [...rounds].sort((a, b) => String(a.round).localeCompare(String(b.round)))) {
  const u = r.usage?.tokens_uncached ?? 0;
  const c = r.usage?.tokens_cached ?? 0;
  const oa = stageOf(r, "s1_verdict")?.output_brief?.open_allowed;
  const pooled = stageOf(r, "s3_pool")?.status === "ok";
  const verdicts = stageOf(r, "s4_verify")?.verdicts ?? [];
  const vetoed = verdicts.filter((v) => String(v).includes(":veto")).length;
  const allVetoed = verdicts.length > 0 && vetoed === verdicts.length;
  const note = pooled
    ? `${(r.candidates ?? []).length} 只 → 核验 ${verdicts.length} 只${allVetoed ? " 全否" : ""}`
    : oa === undefined
      ? "判定失败"
      : "";
  push(
    "  " + padR(r.round, 9)
      + padL(`${Math.round(r.wall_ms / 1000)}s`, 7)
      + padL(`${wan(u + c)} 万`, 9)
      + padL(stageOf(r, "s1_verdict")?.output_brief?.market_node ?? "缺位", 10)
      + padL(oa === true ? "放行" : oa === false ? "挡住" : "缺位", 8)
      + padL(note, 24)
      + (flags.all ? (r.stages ?? []).map((s) => `${s.id}:${s.status}`).join(" ") : ""),
  );
}

console.log(lines.join("\n"));
