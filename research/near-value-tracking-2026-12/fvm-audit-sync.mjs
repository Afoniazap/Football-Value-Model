#!/usr/bin/env node
// FVM — автоматический экспорт реальных журналов сигналов/результатов из
// Termux в отдельный закрытый репозиторий (FVM-Audit), без скриншотов.
//
// АУДИТ СУЩЕСТВУЮЩЕЙ РЕАЛИЗАЦИИ (2026-12-25, origin/termux-v0.5/src/app.js):
// Все нужные данные УЖЕ пишутся production-кодом, append-only, в 4 файла:
//   data/statistics/predictions.jsonl    (src/statistics/predictionHistory.js)
//   data/statistics/market-bets.jsonl    (src/statistics/marketBetHistory.js,
//                                         ROI/profit уже посчитаны реальным
//                                         settleMarket/profitForSettlement)
//   data/statistics/dual-shadow.jsonl    (src/shadow/dualShadow.js)
//   data/statistics/v3-shadow.jsonl      (src/shadow/v3History.js)
// Недостающий механизм — только САМ ЭКСПОРТ (копирование новых строк в
// отдельный репозиторий + git push). Этот скрипт пересчитывает/переписывает
// ноль байт из исходных файлов — только дописывает их, построчно, как есть.
// Модель, пороги, settlement-функции НЕ переиспользуются вычислением —
// переиспользуются их УЖЕ ГОТОВЫЕ результаты (сами строки .jsonl).
//
// НЕ встроено в app.js и НЕ меняет production-код: отдельный, независимо
// запускаемый скрипт (cron/Termux:Boot/вручную). Слияние(merge) в какой-
// либо репозиторий — только после отдельного одобрения владельца.
//
// Запуск (на Termux, где лежат реальные данные):
//   node fvm-audit-sync.mjs --source ~/FVM-Android-Termux-v0.5 --target ~/FVM-Audit
//
// Требования: --target уже является git-клоном приватного репозитория
// FVM-Audit (владелец создаёт репозиторий сам — см. README.md этого
// каталога, раздел "Автоматическая синхронизация").

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const SOURCE_LOGS = [
  { name: "predictions.jsonl", rel: ["data", "statistics", "predictions.jsonl"] },
  { name: "market-bets.jsonl", rel: ["data", "statistics", "market-bets.jsonl"] },
  { name: "dual-shadow.jsonl", rel: ["data", "statistics", "dual-shadow.jsonl"] },
  { name: "v3-shadow.jsonl", rel: ["data", "statistics", "v3-shadow.jsonl"] }
];
const CURSOR_FILE = "fvm-audit-cursor.json";
const LOGS_DIR = "logs";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) if (argv[i].startsWith("--")) { out[argv[i].slice(2)] = argv[i + 1]; i += 1; }
  return out;
}

function readLinesSafe(file) {
  try { return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean); }
  catch { return []; }
}

function loadCursor(targetDir) {
  const p = path.join(targetDir, CURSOR_FILE);
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return {}; }
}

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
}

// Та же схема повторных попыток (2с, 4с, 8с, 16с), что уже используется в
// этой сессии для всех git push -- не изобретена заново для этой задачи.
function pushWithRetry(targetDir) {
  const delays = [2000, 4000, 8000, 16000];
  let lastErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try { run("git", ["push"], targetDir); return true; }
    catch (err) { lastErr = err; if (attempt < delays.length) sleepSync(delays[attempt]); }
  }
  console.error("git push failed after retries:", lastErr?.message || lastErr);
  return false;
}

function sleepSync(ms) {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sab, 0, 0, ms);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.source || !args.target) {
    console.error("Использование: node fvm-audit-sync.mjs --source <путь к FVM-Android-Termux-v0.5> --target <путь к клону FVM-Audit>");
    process.exitCode = 1; return;
  }
  const sourceDir = path.resolve(args.source), targetDir = path.resolve(args.target);
  if (!fs.existsSync(path.join(targetDir, ".git"))) {
    console.error(`${targetDir} не похож на git-репозиторий (нет .git). Сначала склонируйте FVM-Audit туда.`);
    process.exitCode = 1; return;
  }

  // Подтягиваем чужие изменения перед экспортом (несколько запусков/устройств).
  try { run("git", ["pull", "--ff-only"], targetDir); } catch (err) { console.error("git pull --ff-only не удался (возможны расхождения):", err.message); }

  const cursor = loadCursor(targetDir);
  fs.mkdirSync(path.join(targetDir, LOGS_DIR), { recursive: true });

  let changed = false;
  const summary = [];
  for (const log of SOURCE_LOGS) {
    const sourcePath = path.join(sourceDir, ...log.rel);
    const lines = readLinesSafe(sourcePath);
    const already = cursor[log.name]?.lines || 0;
    if (lines.length <= already) { summary.push(`${log.name}: без изменений (${lines.length})`); continue; }
    const newLines = lines.slice(already);
    const targetPath = path.join(targetDir, LOGS_DIR, log.name);
    fs.appendFileSync(targetPath, newLines.map(l => l + "\n").join(""));
    cursor[log.name] = { lines: lines.length, updatedAt: new Date().toISOString() };
    summary.push(`${log.name}: +${newLines.length} (всего ${lines.length})`);
    changed = true;
  }

  if (!changed) { console.log("Новых строк нет, экспорт не требуется."); return; }

  fs.writeFileSync(path.join(targetDir, CURSOR_FILE), JSON.stringify(cursor, null, 2));
  run("git", ["add", "-A"], targetDir);
  const message = `sync: ${summary.join("; ")} (${new Date().toISOString()})`;
  run("git", ["commit", "-m", message], targetDir);
  console.log("Коммит создан:", message);

  const pushed = pushWithRetry(targetDir);
  console.log(pushed ? "Запушено успешно." : "ВНИМАНИЕ: push не удался после повторных попыток. Коммит остался локально — следующий запуск повторит попытку push (новых строк при этом не будет, дублирования не возникнет).");
}

main();
