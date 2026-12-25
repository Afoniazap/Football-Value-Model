#!/usr/bin/env node
// FVM — автономно получает реальные результаты матчей с flashscore.ua
// (рендерит JS через предустановленный в этом облачном окружении
// Playwright/Chromium) — не требует скриншотов результатов от
// пользователя. Скриншоты сигналов бота (Telegram) по-прежнему нужны —
// доступа к боту у этой сессии нет и не будет.
//
// Требует: flashscore.ua и его бэкенды (global.flashscore.ninja,
// content.livesportmedia.eu, static.flashscore.com, p1tt2..p10tt2
// .fsdatacentre.com) добавлены в allowlist сетевого доступа окружения
// (сделано вручную через update_environment 13.12.2026 — сохраняется в
// конфигурации окружения, а не в этом контейнере, поэтому обычно
// переживает пересоздание контейнера). Если понадобится повторить —
// см. README.md этого каталога за точным списком хостов.
//
// Запуск: node fetch-results.mjs [url] [--out file.json]
// По умолчанию url = https://www.flashscore.ua/yesterday/

import pkg from "/opt/node-tools/node_modules/playwright/index.js";
const { chromium } = pkg;
import fs from "node:fs";

function parseArgs(argv) {
  const out = { url: "https://www.flashscore.ua/yesterday/" };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") { out.out = argv[i + 1]; i += 1; }
    else if (!argv[i].startsWith("--")) out.url = argv[i];
  }
  return out;
}

async function extract(url) {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: "networkidle", timeout: 30000 });
  await page.waitForTimeout(2000);
  // Leagues further down the page are lazy-loaded on scroll -- without
  // this, later sections (e.g. England Championship, France Ligue 1) come
  // back with team names but no score.
  for (let i = 0; i < 25; i += 1) { await page.mouse.wheel(0, 1600); await page.waitForTimeout(450); }
  await page.waitForTimeout(2500);

  const results = await page.evaluate(() => {
    const container = document.querySelector(".sportName.soccer") || document.body;
    const nodes = container.querySelectorAll(".headerLeague, .event__match");
    const out = [];
    let league = null, country = null, leagueHref = null;
    nodes.forEach(node => {
      if (node.classList.contains("headerLeague")) {
        const titleA = node.querySelector(".headerLeague__title");
        const catText = node.querySelector(".headerLeague__category-text");
        league = titleA ? titleA.getAttribute("title") || titleA.textContent.trim() : league;
        leagueHref = titleA ? titleA.getAttribute("href") : leagueHref;
        country = catText ? catText.textContent.trim() : country;
      } else {
        const home = node.querySelector(".event__homeParticipant")?.textContent.trim();
        const away = node.querySelector(".event__awayParticipant")?.textContent.trim();
        const scoreHome = node.querySelector(".event__score--home")?.textContent.trim();
        const scoreAway = node.querySelector(".event__score--away")?.textContent.trim();
        const stage = node.querySelector(".event__stage--block")?.textContent.trim();
        if (home && away) out.push({ country, league, leagueHref, home, away, scoreHome: scoreHome ?? null, scoreAway: scoreAway ?? null, stage: stage ?? null });
      }
    });
    return out;
  });
  await browser.close();
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const results = await extract(args.url);
  const withScore = results.filter(r => r.scoreHome !== null).length;
  console.log(`Источник: ${args.url}`);
  console.log(`Матчей извлечено: ${results.length}, со счётом: ${withScore}, без счёта (ещё не завершены/нет данных): ${results.length - withScore}`);
  if (args.out) {
    fs.writeFileSync(args.out, JSON.stringify(results, null, 2));
    console.log(`Записано: ${args.out}`);
  } else {
    console.log(JSON.stringify(results, null, 2));
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
