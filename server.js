// Yuba Studio server: без залежностей, потрібен Node 18+
// Запуск: ANTHROPIC_API_KEY=sk-ant-... node server.js
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const KEY = process.env.ANTHROPIC_API_KEY || "";
const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "games.json");
const MAX_BODY = 450 * 1024;     // макс. розмір запиту
const MAX_HTML = 300 * 1024;     // макс. розмір однієї гри
const MAX_GAMES = 500;

const SYS = "Ти — ШІ-розробник ігор у Yuba Studio. Створи ПОВНУ робочу гру як ОДИН самодостатній HTML-файл (HTML+CSS+JS в одному файлі, без зовнішніх бібліотек, зображень та мережі). Гра має працювати і з клавіатури, і з дотику на телефоні, мати рахунок, умову програшу та кнопку перезапуску, красиві кольори, canvas адаптивний. Код має бути компактним (до 250 рядків). Відповідай ЛИШЕ кодом HTML, починаючи з <!DOCTYPE html>, без пояснень і без markdown.";

fs.mkdirSync(DATA_DIR, { recursive: true });
let games = [];
try { games = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch (e) { games = []; }
function save() {
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(games));
  fs.renameSync(tmp, DATA_FILE);
}

// Простий ліміт запитів на IP
const hits = new Map();
function limited(ip, key, max, windowMs) {
  const k = key + ip, now = Date.now();
  const arr = (hits.get(k) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(k, arr);
  return arr.length > max;
}
setInterval(() => hits.clear(), 3600 * 1000).unref();

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", c => { size += c.length; if (size > MAX_BODY) { reject(new Error("Запит завеликий")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(new Error("Некоректний JSON")); } });
    req.on("error", reject);
  });
}
function clean(t) {
  t = String(t).replace(/```html|```/g, "").trim();
  const i = t.search(/<!DOCTYPE|<html/i);
  return i > 0 ? t.slice(i) : t;
}
const str = (v, n) => String(v == null ? "" : v).slice(0, n);

async function generate(prompt) {
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), 170000);
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: ac.signal,
      headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 12000, system: SYS, messages: [{ role: "user", content: prompt }] })
    });
    const j = await r.json();
    if (!r.ok) throw new Error((j.error && j.error.message) || ("API " + r.status));
    if (j.stop_reason === "max_tokens") throw new Error("Гра вийшла задовгою. Спробуй простішу ідею.");
    const text = (j.content || []).map(b => b.text || "").join("");
    return clean(text);
  } finally { clearTimeout(to); }
}

const server = http.createServer(async (req, res) => {
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(fs.readFileSync(path.join(__dirname, "index.html")));
    }
    if (req.method === "GET" && p === "/api/health") return send(res, 200, { ok: true, ai: !!KEY });

    if (req.method === "GET" && p === "/api/games") {
      const list = games.slice().sort((a, b) => b.created - a.created).slice(0, 100)
        .map(({ id, title, idea, author, created }) => ({ id, title, idea, author, created }));
      return send(res, 200, { games: list });
    }
    let m = p.match(/^\/api\/games\/([\w-]+)$/);
    if (req.method === "GET" && m) {
      const g = games.find(x => x.id === m[1]);
      return g ? send(res, 200, { game: g }) : send(res, 404, { error: "Гру не знайдено" });
    }
    if (req.method === "POST" && p === "/api/games") {
      if (limited(ip, "pub", 10, 3600 * 1000)) return send(res, 429, { error: "Забагато публікацій, зачекай" });
      const b = await readBody(req);
      const html = String(b.html || "");
      if (!html || html.length > MAX_HTML) return send(res, 400, { error: "Гра порожня або завелика" });
      if (!/<html|<!doctype|<script|<canvas/i.test(html)) return send(res, 400, { error: "Це не схоже на HTML-гру" });
      const g = {
        id: crypto.randomBytes(6).toString("hex"),
        title: str(b.title, 60) || "Моя гра",
        idea: str(b.idea, 300),
        author: str(b.author, 40) || "anon",
        html, created: Date.now()
      };
      games.push(g);
      if (games.length > MAX_GAMES) games = games.sort((a, c) => c.created - a.created).slice(0, MAX_GAMES);
      save();
      return send(res, 200, { id: g.id });
    }
    if (req.method === "POST" && p === "/api/generate") {
      if (!KEY) return send(res, 503, { error: "На сервері не задано ANTHROPIC_API_KEY" });
      if (limited(ip, "gen", 8, 3600 * 1000)) return send(res, 429, { error: "Ліміт генерацій: 8 на годину" });
      const b = await readBody(req);
      const prompt = str(b.prompt, 200000).trim();
      if (!prompt) return send(res, 400, { error: "Порожній запит" });
      const html = await generate(prompt);
      return send(res, 200, { html });
    }
    send(res, 404, { error: "Не знайдено" });
  } catch (e) {
    send(res, 500, { error: e.message || "Помилка сервера" });
  }
});
server.listen(PORT, () => console.log("Yuba Studio: http://localhost:" + PORT + (KEY ? " (ШІ увімкнено)" : " (без ШІ: задай ANTHROPIC_API_KEY)")));
