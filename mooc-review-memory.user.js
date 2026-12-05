// ==UserScript==
// @name         中国大学MOOC-AI答题助手
// @namespace    https://www.icourse163.org/
// @version      1.0.1
// @description  参考 zhihuishu-review-memory 前端面板；支持中国大学MOOC 测验/作业/考试提取题干与选项，调用自定义免费 AI API 自动标注并勾选答案，支持本地缓存复用。
// @match        https://www.icourse163.org/learn/*
// @match        http://www.icourse163.org/learn/*
// @match        https://www.icourse163.org/spoc/learn/*
// @match        http://www.icourse163.org/spoc/learn/*
// @match        https://www.icourse163.org/mooc/*
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";
  if (window.top !== window.self) return;

  const KEYS = {
    API_BASE: "mooc_api_baseurl",
    API_KEY: "mooc_api_apikey",
    API_MODEL: "mooc_api_model",
    API_MAX_TOKENS: "mooc_api_maxtokens",
    API_TIMEOUT: "mooc_api_timeout",
    AUTO_CHECK: "mooc_auto_check",
    COLLAPSED: "mooc_panel_collapsed",
    CACHE: "mooc_ai_cache_v1",
  };

  const SCREENS = {
    UNKNOWN: "UNKNOWN",
    LIST: "LIST",
    QUIZ: "QUIZ",
    EXAM: "EXAM",
  };

  const SCREEN_LABELS = {
    [SCREENS.UNKNOWN]: "课程页",
    [SCREENS.LIST]: "测验/考试列表",
    [SCREENS.QUIZ]: "测验/作业作答",
    [SCREENS.EXAM]: "考试作答",
  };

  const PIPELINE_STEPS = [
    { id: "CAPTURE", label: "提取题目" },
    { id: "CACHE", label: "匹配缓存" },
    { id: "AI", label: "AI 求解" },
    { id: "APPLY", label: "标注/勾选" },
  ];

  const STATE = {
    running: false,
    stopFlag: false,
    currentStep: "",
    stats: { hits: 0, ai: 0 },
  };

  // 1. 解除非认证成绩隐藏 & 解除复制限制
  try {
    Object.defineProperty(unsafeWindow, "shouldHiddenScore", {
      configurable: false,
      enumerable: true,
      get: () => false,
      set: () => false,
    });
  } catch {
    try { unsafeWindow.shouldHiddenScore = false; } catch {}
  }

  ["copy", "cut", "contextmenu", "selectstart"].forEach((evt) => {
    document.addEventListener(evt, (e) => {
      if (e.target && e.target.id === "mooc-panel-host") return;
      e.stopPropagation();
    }, { capture: true });
  });

  // 2. 文本归一化 & 本地缓存存取
  const norm = (s) => String(s || "").replace(/\s+/g, " ").replace(/[．。、.,:：()（）\[\]]/g, "").trim().toLowerCase();
  const loadCache = () => {
    const data = GM_getValue(KEYS.CACHE, {});
    return data && typeof data === "object" ? data : {};
  };
  const saveCache = (cache) => GM_setValue(KEYS.CACHE, cache);
  const getCacheCount = () => Object.keys(loadCache()).length;
  const makeQuestionKey = (stemText) => norm(stemText).slice(0, 160);

  // 3. DOM 提取与选项匹配
  function detectScreen() {
    const h = location.href;
    if (h.includes("newExam") || document.querySelector("[class*='moocQuestionContainer']")) return SCREENS.EXAM;
    if (h.includes("quiz") || h.includes("homework") || document.querySelector(".m-choiceQuestion, .u-questionItem")) return SCREENS.QUIZ;
    if (h.includes("testlist") || h.includes("examlist")) return SCREENS.LIST;
    return SCREENS.UNKNOWN;
  }

  function getQuestionRows() {
    let rows = Array.from(document.querySelectorAll("[class*='moocQuestionContainer']"));
    if (!rows.length) rows = Array.from(document.querySelectorAll(".m-choiceQuestion, .u-questionItem"));
    if (!rows.length) {
      const list = document.querySelector(".m-data-lists.j-data-list, .m-homeworkQuestionList");
      if (list) rows = Array.from(list.children);
    }
    return rows;
  }

  function getOptionNodes(row) {
    let opts = row.querySelectorAll("[class*='optionBody']");
    if (opts.length) return Array.from(opts);
    return Array.from(row.querySelectorAll(".choices li, .u-select-item, .ant-radio-wrapper, .ant-checkbox-wrapper"));
  }

  function extractOptionText(optNode) {
    const html = optNode.innerHTML || "";
    if (optNode.querySelector(".u-icon-correct, [class*='correct'], [class*='right']") || /[✔✓√]/.test(html)) {
      return "正确 (✔)";
    }
    if (optNode.querySelector(".u-icon-wrong, [class*='wrong'], [class*='error']") || /[✘✗×✕]/.test(html)) {
      return "错误 (✘)";
    }
    const cnt = optNode.querySelector("[class*='optionContent'], .optionCnt, .f-richEditorText");
    if (cnt && cnt.innerText.trim()) return cnt.innerText.trim();
    return optNode.innerText.replace(/^[A-Z][.、\s]+/, "").trim();
  }

  function extractStemText(row) {
    const stemEl = row.querySelector(".j-title .f-richEditorText, .j-qtitle, .f-richEditorText.j-richTxt, [class*='questionInfo']");
    const txt = stemEl ? stemEl.innerText.trim() : "";
    return txt || (row.innerText.split("\n")[0] || "").trim();
  }

  function extractQuestionImages(row) {
    return Array.from(row.querySelectorAll("img"))
      .map((img) => img.src)
      .filter((src) => src && !src.startsWith("data:image/gif"));
  }

  // 4. AI 请求
  function getApiCfg() {
    return {
      baseUrl: (GM_getValue(KEYS.API_BASE, "https://api.siliconflow.cn") || "").replace(/\/+$/, ""),
      apiKey: GM_getValue(KEYS.API_KEY, ""),
      model: GM_getValue(KEYS.API_MODEL, "Qwen/Qwen2.5-7B-Instruct"),
      maxTokens: Number(GM_getValue(KEYS.API_MAX_TOKENS, 4096)) || 4096,
      timeout: Number(GM_getValue(KEYS.API_TIMEOUT, 60000)) || 60000,
    };
  }

  function postAI(endpoint, cfg, messages) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "POST",
        url: endpoint,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        data: JSON.stringify({
          model: cfg.model,
          temperature: 0.1,
          max_tokens: cfg.maxTokens,
          messages,
        }),
        timeout: cfg.timeout,
        onload: (r) => {
          try {
            const json = JSON.parse(r.responseText);
            if (json?.error) return reject(new Error(json.error.message || `HTTP ${r.status}`));
            const msg = json?.choices?.[0]?.message;
            const content = (msg?.content || "").trim();
            if (content) return resolve(content);
            const reasoning = (msg?.reasoning_content || "").trim();
            if (reasoning) {
              const m = reasoning.match(/(?:答案|选|选择)[:：\s]*([A-H]+)/gi);
              const lastHit = m ? m[m.length - 1].replace(/[^A-H]/gi, "") : "";
              return resolve(lastHit ? `${lastHit}\n${reasoning.slice(-200)}` : reasoning);
            }
            reject(new Error(`AI 返回为空 (HTTP ${r.status}, finish=${json?.choices?.[0]?.finish_reason || "?"})`));
          } catch {
            reject(new Error(`响应解析失败 (HTTP ${r.status}): ${r.responseText.slice(0, 120)}`));
          }
        },
        onerror: () => reject(new Error("网络请求失败")),
        ontimeout: () => reject(new Error("AI 请求超时")),
      });
    });
  }

  async function askAI(prompt, imageUrls = []) {
    const cfg = getApiCfg();
    if (!cfg.apiKey) throw new Error("请先在设置中填写 API Key");
    const endpoint = cfg.baseUrl.endsWith("/chat/completions")
      ? cfg.baseUrl
      : cfg.baseUrl.endsWith("/v1")
      ? `${cfg.baseUrl}/chat/completions`
      : `${cfg.baseUrl}/v1/chat/completions`;

    if (imageUrls.length > 0) {
      try {
        const content = [{ type: "text", text: prompt }, ...imageUrls.map((url) => ({ type: "image_url", image_url: { url } }))];
        return await postAI(endpoint, cfg, [{ role: "user", content }]);
      } catch {
        // 若当前模型不支持识图，自动降级为纯文本重试
      }
    }
    return await postAI(endpoint, cfg, [{ role: "user", content: prompt }]);
  }

  function renderInlineBadge(row, tagText, bodyText, isCached) {
    const old = row.querySelector(".mooc-ai-ans");
    if (old) old.remove();
    const box = document.createElement("div");
    box.className = "mooc-ai-ans";
    box.style.cssText = `margin:8px 0;padding:8px 12px;border-radius:10px;font-size:12px;line-height:1.5;white-space:pre-wrap;border:1px solid ${
      isCached ? "rgba(103,182,122,.45)" : "rgba(121,159,135,.3)"
    };background:${isCached ? "#e4f4e8" : "#f4f9f5"};color:#295040;`;
    const badge = document.createElement("span");
    badge.textContent = tagText;
    badge.style.cssText = `display:inline-block;padding:1px 6px;margin-right:8px;border-radius:4px;font-weight:700;font-size:11px;background:${
      isCached ? "#67b67a" : "#7fbb93"
    };color:#fff;`;
    const content = document.createElement("span");
    content.textContent = bodyText;
    box.appendChild(badge);
    box.appendChild(content);
    row.appendChild(box);
  }

  function applyChoiceNodes(optNodes, matchedIndexes, autoCheck, isSingleChoice) {
    const finalIndexes = isSingleChoice ? matchedIndexes.slice(0, 1) : matchedIndexes;
    let clicked = false;
    optNodes.forEach((opt, idx) => {
      const hit = finalIndexes.includes(idx);
      opt.style.background = hit ? "rgba(149, 202, 164, 0.25)" : "";
      opt.style.borderRadius = hit ? "8px" : "";
      if (hit && autoCheck) {
        const input = opt.querySelector("input[type='radio'], input[type='checkbox']");
        if (input && !input.checked) { input.click(); clicked = true; }
        else if (!input) { opt.click(); clicked = true; }
      }
    });
    return clicked;
  }

  // 5. 主作答流程
  async function runQuizSolver() {
    if (STATE.running) return;
    STATE.running = true;
    STATE.stopFlag = false;
    STATE.stats.hits = 0;
    STATE.stats.ai = 0;
    panelNotify("start");

    try {
      STATE.currentStep = "CAPTURE";
      panelNotify("step");
      const rows = getQuestionRows();
      if (!rows.length) {
        throw new Error("未检测到测验或考试题目，请先进入作答页面");
      }

      const cache = loadCache();
      const autoCheck = GM_getValue(KEYS.AUTO_CHECK, true);
      panelNotify("log", `共识别 ${rows.length} 道题，开始逐题求解…`);

      for (let i = 0; i < rows.length; i++) {
        if (STATE.stopFlag) throw new Error("已手动停止");
        const row = rows[i];
        const stem = extractStemText(row);
        const key = makeQuestionKey(stem);
        const optNodes = getOptionNodes(row);
        const optTexts = optNodes.map(extractOptionText);
        const isSingleChoice = !!row.querySelector("input[type='radio']") || row.innerText.includes("单选");

        // 先查本地缓存（按选项文本内容匹配，防止乱序）
        STATE.currentStep = "CACHE";
        panelNotify("step");
        const saved = cache[key];
        if (saved && saved.type === "choice" && Array.isArray(saved.choices) && optNodes.length) {
          const matchedIndexes = [];
          optTexts.forEach((t, idx) => {
            if (saved.choices.includes(norm(t))) matchedIndexes.push(idx);
          });
          if (matchedIndexes.length > 0) {
            STATE.currentStep = "APPLY";
            panelNotify("step");
            const finalIndexes = isSingleChoice ? matchedIndexes.slice(0, 1) : matchedIndexes;
            const letters = finalIndexes.map((idx) => String.fromCharCode(65 + idx)).join("");
            const clicked = applyChoiceNodes(optNodes, finalIndexes, autoCheck, isSingleChoice);
            renderInlineBadge(row, "缓存命中", `建议选 ${letters}${saved.raw ? `\n${saved.raw}` : ""}`, true);
            STATE.stats.hits++;
            panelNotify("log", `第 ${i + 1} 题命中缓存：${letters}`);
            if (clicked) await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
        } else if (saved && saved.type === "text" && saved.raw) {
          renderInlineBadge(row, "缓存命中", saved.raw, true);
          STATE.stats.hits++;
          panelNotify("log", `第 ${i + 1} 题命中缓存（填空/主观）`);
          continue;
        }

        // 未命中则调用 AI
        STATE.currentStep = "AI";
        panelNotify("step");
        const optBlock = optTexts.length
          ? optTexts.map((t, idx) => `${String.fromCharCode(65 + idx)}. ${t}`).join("\n")
          : "（无选项，为填空或简答题）";
        const prompt = `请解答下面这道中国大学MOOC题目。\n如果是选择题，第一行只输出选项字母（如 A 或 ABD），第二行一句话说明依据；如果是填空/简答题，直接给出准确答案。\n\n题目：${stem}\n${optBlock}`;
        const raw = await askAI(prompt, extractQuestionImages(row));
        if (STATE.stopFlag) throw new Error("已手动停止");

        STATE.currentStep = "APPLY";
        panelNotify("step");
        if (optNodes.length) {
          const firstLine = raw.split(/\r?\n/)[0] || "";
          const rawLetters = Array.from(new Set((firstLine.toUpperCase().match(/[A-H]/g) || [])));
          const idxs = rawLetters.map((l) => l.charCodeAt(0) - 65).filter((idx) => idx >= 0 && idx < optNodes.length);
          const finalIndexes = isSingleChoice ? idxs.slice(0, 1) : idxs;
          const finalLetters = finalIndexes.map((idx) => String.fromCharCode(65 + idx)).join("");
          const clicked = applyChoiceNodes(optNodes, finalIndexes, autoCheck, isSingleChoice);
          renderInlineBadge(row, "AI 求解", raw, false);
          if (finalIndexes.length) {
            cache[key] = { type: "choice", choices: finalIndexes.map((idx) => norm(optTexts[idx])), raw, updatedAt: Date.now() };
            saveCache(cache);
          }
          panelNotify("log", `第 ${i + 1} 题 (${stem.slice(0, 10)}…) AI 求解完成：${finalLetters || "请看解析"}`);
          await new Promise((r) => setTimeout(r, clicked ? 1500 : 450));
        } else {
          renderInlineBadge(row, "AI 求解", raw, false);
          cache[key] = { type: "text", raw, updatedAt: Date.now() };
          saveCache(cache);
          panelNotify("log", `第 ${i + 1} 题 AI 已给出文本参考`);
          await new Promise((r) => setTimeout(r, 450));
        }
        STATE.stats.ai++;
      }
      panelNotify("log", `本轮完成：缓存命中 ${STATE.stats.hits} 题，AI 求解 ${STATE.stats.ai} 题`);
    } catch (err) {
      panelNotify("error", err?.message || String(err));
    } finally {
      STATE.running = false;
      panelNotify("stop");
    }
  }

  // 6. Shadow DOM 侧边控制面板（参考 zhihuishu-review-memory）
  let panelCtx = null;
  function panelNotify(event, detail) {
    if (panelCtx) panelCtx.handle(event, detail);
  }

  function mountPanel() {
    if (document.getElementById("mooc-panel-host")) return;
    const host = document.createElement("div");
    host.id = "mooc-panel-host";
    host.style.cssText = "all:initial;position:fixed;z-index:2147483646;";
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "closed" });

    shadow.innerHTML = `
      <style>
        *{box-sizing:border-box;margin:0;padding:0;font-family:"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
        .wrap{position:fixed;top:0;right:0;width:28vw;min-width:310px;max-width:420px;height:100vh;color:#355148;font-size:12px;overflow:hidden;user-select:none;border-left:1px solid rgba(102,152,129,.16);background:linear-gradient(180deg,#f9fcf9 0%,#f3f8f3 56%,#edf4ee 100%);box-shadow:-12px 0 32px rgba(62,86,66,.06)}
        .wrap.collapsed{width:auto;min-width:0;height:auto;top:24px;right:20px;background:transparent;border:none;box-shadow:none}
        .wrap.error{color:#6b2525;border-left:1px solid rgba(180,110,110,.25);background:linear-gradient(180deg,#fff5f5 0%,#ffebeb 56%,#ffd6d6 100%)}
        .wrap.error .header{background:linear-gradient(180deg,#ffe3e3 0%,#ffd6d6 100%);border-bottom:1px solid rgba(180,121,121,.22)}
        .wrap.error .title{color:#6b2525}
        .fab{display:none;width:58px;height:58px;border-radius:18px;background:linear-gradient(180deg,#dcefe0,#cfe8d5);border:1px solid rgba(125,164,138,.3);color:#456556;font-weight:800;font-size:12px;letter-spacing:.08em;cursor:pointer;align-items:center;justify-content:center;box-shadow:0 14px 32px rgba(87,118,96,.15)}
        .wrap.collapsed .fab{display:flex}
        .wrap.collapsed .panel-shell{display:none}
        .panel-shell{display:flex;flex-direction:column;height:100%}
        .header{display:flex;align-items:center;gap:10px;padding:18px 18px 14px;background:linear-gradient(180deg,#e4f2e7 0%,#dceee1 100%);border-bottom:1px solid rgba(121,159,135,.16)}
        .dot{width:10px;height:10px;border-radius:999px;background:#8ea69b;flex-shrink:0;box-shadow:0 0 0 5px rgba(255,255,255,.42)}
        .dot.running{background:#67b67a;box-shadow:0 0 0 5px rgba(255,255,255,.52),0 0 18px rgba(103,182,122,.34);animation:pulse 1.4s ease infinite}
        @keyframes pulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(.92);opacity:.72}}
        .title-wrap{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}
        .title{font-family:"Georgia","Times New Roman",serif;font-weight:700;font-size:18px;color:#2d4a3d}
        .subtitle{font-size:10px;color:#6e8d7a;letter-spacing:.14em;text-transform:uppercase}
        .icon-btn{border:none;color:#5f7d6b;cursor:pointer;width:32px;height:32px;border-radius:10px;font-size:14px;background:rgba(255,255,255,.54);border:1px solid rgba(121,159,135,.16)}
        .icon-btn:hover{background:#eef8f0}
        .panel-body{display:flex;flex-direction:column;flex:1;min-height:0;padding:14px 16px 16px;overflow-y:auto}
        .section-label{display:flex;align-items:center;margin:0 0 8px 0;font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#7a9888}
        .section-label::after{content:"";flex:1;height:1px;margin-left:10px;background:linear-gradient(90deg,rgba(120,159,136,.26),rgba(120,159,136,0))}
        .settings{display:none;background:rgba(255,255,255,.88);border:1px solid rgba(131,170,146,.16);border-radius:18px;padding:12px;margin-bottom:12px}
        .settings.open{display:block}
        .form-grid{display:grid;gap:8px}
        .form-group{display:flex;flex-direction:column;gap:4px}
        .form-group label{color:#789686;font-size:10px;letter-spacing:.06em;text-transform:uppercase}
        .form-group input{background:#fff;border:1px solid rgba(131,170,146,.22);color:#365044;border-radius:12px;padding:9px 10px;font-size:11px;outline:none;width:100%}
        .steps{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-bottom:12px}
        .step{text-align:center;padding:8px 3px;border-radius:12px;font-size:10px;color:#88a093;background:rgba(255,255,255,.54);border:1px solid rgba(125,164,138,.12)}
        .step.active{color:#295040;border-color:rgba(111,165,127,.28);background:linear-gradient(180deg,#dff1e3,#d5ebdb);font-weight:700}
        .meta{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
        .tag{padding:6px 10px;border-radius:999px;background:rgba(255,255,255,.68);border:1px solid rgba(125,164,138,.14);color:#768d80;font-size:10px}
        .tag.on{color:#2f6a45;border-color:rgba(103,182,122,.22);background:#e4f4e8}
        .btns{display:flex;gap:8px;margin-bottom:12px}
        .btn{flex:1;padding:10px 0;border:none;border-radius:14px;font-size:12px;font-weight:700;cursor:pointer}
        .btn-start{background:linear-gradient(180deg,#95caa4,#7fbb93);color:#fff}
        .btn-stop{background:rgba(255,255,255,.72);color:#90706e;border:1px solid rgba(180,141,141,.18)}
        .log-wrap{display:flex;flex-direction:column;min-height:180px;flex:1}
        .log{flex:1;min-height:160px;overflow-y:auto;background:rgba(255,255,255,.9);border-radius:16px;padding:10px;border:1px solid rgba(125,164,138,.12);font-size:10px;line-height:1.6;color:#5b7568}
        .log-item{display:flex;gap:6px;margin-bottom:4px;padding:5px 7px;border-radius:10px;background:rgba(233,242,235,.65)}
        .log-item.err{color:#a45d5d;background:rgba(255,235,235,.88)}
        .log-time{color:#90a497;min-width:50px;flex-shrink:0}
      </style>
      <div class="wrap" id="wrap">
        <button class="fab" id="fab" type="button" title="展开面板">MOOC</button>
        <div class="panel-shell">
          <div class="header">
            <span class="dot" id="run-dot"></span>
            <div class="title-wrap">
              <span class="title">慕课 AI 答题</span>
              <span class="subtitle">MOOC AI Control Panel</span>
            </div>
            <button class="icon-btn" id="btn-settings" type="button" title="设置">⚙</button>
            <button class="icon-btn" id="btn-collapse" type="button" title="折叠">−</button>
          </div>
          <div class="panel-body">
            <div class="settings" id="settings-panel">
              <div class="section-label">AI 配置</div>
              <div class="form-grid">
                <div class="form-group"><label>API Base URL</label><input id="inp-baseurl" type="text" placeholder="https://api.siliconflow.cn"></div>
                <div class="form-group"><label>API Key</label><input id="inp-apikey" type="password" placeholder="输入免费 API Key"></div>
                <div class="form-group"><label>Model Name</label><input id="inp-model" type="text" placeholder="Qwen/Qwen2.5-7B-Instruct"></div>
                <div class="form-group">
                  <label style="display:flex;align-items:center;gap:6px;cursor:pointer;text-transform:none;">
                    <input id="inp-autocheck" type="checkbox" style="width:auto;"> 自动勾选匹配的选项
                  </label>
                </div>
              </div>
              <div class="btns" style="margin:8px 0 0 0">
                <button class="btn btn-start" id="btn-save-settings" type="button">保存配置</button>
                <button class="btn btn-stop" id="btn-clear-cache" type="button">清空缓存</button>
              </div>
            </div>
            <div class="section-label">运行状态</div>
            <div class="steps" id="steps">${PIPELINE_STEPS.map((s) => `<div class="step" data-id="${s.id}">${s.label}</div>`).join("")}</div>
            <div class="meta">
              <span class="tag" id="tag-run">已停止</span>
              <span class="tag" id="tag-screen">当前：—</span>
              <span class="tag" id="tag-api">API：—</span>
              <span class="tag" id="tag-cache">缓存 0 | AI 0 | 库 0</span>
            </div>
            <div class="btns">
              <button class="btn btn-start" id="btn-start" type="button">开始答题</button>
              <button class="btn btn-stop" id="btn-stop" type="button">停止</button>
            </div>
            <div class="log-wrap">
              <div class="section-label">运行日志</div>
              <div class="log" id="log"></div>
            </div>
          </div>
        </div>
      </div>
    `;

    const wrap = shadow.getElementById("wrap");
    const settingsPanel = shadow.getElementById("settings-panel");
    const logEl = shadow.getElementById("log");
    const inpBaseUrl = shadow.getElementById("inp-baseurl");
    const inpApiKey = shadow.getElementById("inp-apikey");
    const inpModel = shadow.getElementById("inp-model");
    const inpAutoCheck = shadow.getElementById("inp-autocheck");
    const logs = [];

    const loadInputs = () => {
      const cfg = getApiCfg();
      inpBaseUrl.value = cfg.baseUrl;
      inpApiKey.value = cfg.apiKey;
      inpModel.value = cfg.model;
      inpAutoCheck.checked = GM_getValue(KEYS.AUTO_CHECK, true);
      if (!cfg.apiKey) settingsPanel.classList.add("open");
    };

    const addLog = (msg, err = false) => {
      const d = new Date();
      const t = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
      logs.push({ t, m: msg, err });
      if (logs.length > 40) logs.shift();
      logEl.innerHTML = logs.map((l) => `<div class="log-item${l.err ? " err" : ""}"><span class="log-time">${l.t}</span><span>${String(l.m).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</span></div>`).join("");
      logEl.scrollTop = logEl.scrollHeight;
    };

    const refreshStatus = () => {
      const cfg = getApiCfg();
      shadow.getElementById("run-dot").classList.toggle("running", STATE.running);
      const tagRun = shadow.getElementById("tag-run");
      tagRun.textContent = STATE.running ? "运行中" : "已停止";
      tagRun.className = `tag ${STATE.running ? "on" : ""}`;
      shadow.getElementById("tag-screen").textContent = `当前：${SCREEN_LABELS[detectScreen()] || "未知"}`;
      shadow.getElementById("tag-api").textContent = `API：${cfg.apiKey ? cfg.model.split("/").pop() : "未配置"}`;
      shadow.getElementById("tag-cache").textContent = `缓存 ${STATE.stats.hits} | AI ${STATE.stats.ai} | 库 ${getCacheCount()}`;
      shadow.querySelectorAll(".step").forEach((el) => {
        el.classList.toggle("active", el.dataset.id === STATE.currentStep);
      });
    };

    shadow.getElementById("btn-settings").onclick = () => settingsPanel.classList.toggle("open");
    shadow.getElementById("btn-collapse").onclick = () => {
      wrap.classList.add("collapsed");
      GM_setValue(KEYS.COLLAPSED, true);
    };
    shadow.getElementById("fab").onclick = () => {
      wrap.classList.remove("collapsed");
      GM_setValue(KEYS.COLLAPSED, false);
    };
    shadow.getElementById("btn-save-settings").onclick = () => {
      GM_setValue(KEYS.API_BASE, inpBaseUrl.value.trim());
      GM_setValue(KEYS.API_KEY, inpApiKey.value.trim());
      GM_setValue(KEYS.API_MODEL, inpModel.value.trim());
      GM_setValue(KEYS.AUTO_CHECK, inpAutoCheck.checked);
      settingsPanel.classList.remove("open");
      addLog("配置已保存");
      refreshStatus();
    };
    shadow.getElementById("btn-clear-cache").onclick = () => {
      GM_setValue(KEYS.CACHE, {});
      addLog("已清空本地 AI 缓存");
      refreshStatus();
    };
    shadow.getElementById("btn-start").onclick = () => runQuizSolver();
    shadow.getElementById("btn-stop").onclick = () => {
      STATE.stopFlag = true;
      addLog("正在停止…");
    };

    panelCtx = {
      handle(event, detail) {
        if (event === "start") { wrap.classList.remove("error"); addLog("开始执行…"); }
        else if (event === "stop") { addLog("已停止"); }
        else if (event === "log") { addLog(detail); }
        else if (event === "error") { wrap.classList.add("error"); addLog(detail, true); }
        refreshStatus();
      },
    };

    if (GM_getValue(KEYS.COLLAPSED, false)) wrap.classList.add("collapsed");
    loadInputs();
    addLog("面板就绪；进入测验或考试页点击「开始答题」");
    refreshStatus();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountPanel);
  } else {
    mountPanel();
  }
  setTimeout(mountPanel, 800);
  window.addEventListener("hashchange", () => setTimeout(() => panelNotify("step"), 200));
})();
