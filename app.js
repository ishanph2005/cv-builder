const MODEL_FALLBACK_CHAIN = [
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.1-flash-lite",
];

const KEYWORD_ONLY_HEADERS = new Set(["skills and expertise", "coursework information"]);
const API_KEY_STORAGE = "iitkgp_cdc_gemini_api_key";

let systemPromptCache = null;
let lastResultObj = null;

const $ = (id) => document.getElementById(id);

function setStatus(msg, isError = false) {
  const el = $("status");
  el.textContent = msg;
  el.classList.toggle("error", isError);
}

async function loadSystemPrompt() {
  if (systemPromptCache !== null) return systemPromptCache;
  try {
    const res = await fetch("./prompt_prepend.md");
    if (res.ok) {
      systemPromptCache = (await res.text()).trim();
      return systemPromptCache;
    }
  } catch (_) {}
  systemPromptCache = "Parse and format CV entries strictly from provided input without adding external facts.";
  return systemPromptCache;
}

function getApiKey() {
  return $("apiKey").value.trim() || localStorage.getItem(API_KEY_STORAGE) || "";
}

function dedupeJsonOutput(data, isKeywordHeader) {
  if (!data || typeof data !== "object") return data;
  if (data.mode === "keyword_list" || isKeywordHeader) {
    const seen = new Set();
    const newLines = [];
    for (const item of data.keyword_lines || []) {
      const text = (item.plain_text || item.formatted_html || "").trim();
      const parts = text.split(/\s*\|\s*/).map((p) => p.trim()).filter(Boolean);
      const uniqueParts = [];
      for (const p of parts) {
        const key = p.replace(/\s+/g, " ").toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          uniqueParts.push(p);
        }
      }
      if (uniqueParts.length) {
        const joined = uniqueParts.join(" | ");
        newLines.push({ formatted_html: joined, plain_text: joined });
      }
    }
    data.keyword_lines = newLines;
  } else {
    for (const entry of data.entries || []) {
      const seen = new Set();
      const uniqueBullets = [];
      for (const b of entry.bullets || []) {
        const plain = (b.plain_text || "").trim();
        const norm = plain.replace(/^[•\-*]\s*/, "").replace(/\s+/g, " ").toLowerCase();
        if (norm && !seen.has(norm)) {
          seen.add(norm);
          uniqueBullets.push(b);
        }
      }
      entry.bullets = uniqueBullets;
    }
  }
  return data;
}

async function generateWithFallback(prompt, systemInstruction, apiKey) {
  let lastError = null;
  for (const modelId of MODEL_FALLBACK_CHAIN) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemInstruction }] },
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.0,
              responseMimeType: "application/json",
            },
          }),
        });
        if (!res.ok) {
          const errBody = await res.text();
          if ([429, 500, 502, 503, 504].includes(res.status)) {
            lastError = new Error(`${modelId} HTTP ${res.status}: ${errBody}`);
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 900));
              continue;
            }
            break;
          }
          if (res.status === 404) {
            lastError = new Error(`${modelId} HTTP 404`);
            break;
          }
          throw new Error(`HTTP ${res.status}: ${errBody}`);
        }
        const json = await res.json();
        const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) throw new Error(`Empty response from ${modelId}`);
        return { text, modelUsed: modelId };
      } catch (e) {
        lastError = e;
        if (attempt === 0 && /429|503|UNAVAILABLE|RESOURCE_EXHAUSTED/i.test(String(e))) {
          await new Promise((r) => setTimeout(r, 900));
          continue;
        }
        if (/404|NOT_FOUND/i.test(String(e))) break;
      }
    }
  }
  throw new Error(`All fallback models unavailable. Last error: ${lastError?.message || lastError}`);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderOutput(data) {
  const preview = $("preview");
  preview.innerHTML = "";
  $("rawJson").textContent = JSON.stringify(data, null, 2);
  $("outputSection").classList.remove("hidden");

  if (data.mode === "keyword_list" || Array.isArray(data.keyword_lines)) {
    for (const line of data.keyword_lines || []) {
      const div = document.createElement("div");
      div.className = "bullet-line";
      div.textContent = line.plain_text || line.formatted_html || "";
      preview.appendChild(div);
    }
    return;
  }

  for (const entry of data.entries || []) {
    const header = document.createElement("div");
    header.className = "entry-header";
    const titleSpan = document.createElement("span");
    titleSpan.textContent = entry.title || "";
    const dateSpan = document.createElement("span");
    dateSpan.style.fontWeight = "400";
    dateSpan.style.fontStyle = "italic";
    dateSpan.textContent = entry.date || "";
    header.append(titleSpan, dateSpan);
    preview.appendChild(header);

    if (entry.subtitle) {
      const sub = document.createElement("div");
      sub.className = "entry-subtitle";
      sub.textContent = entry.subtitle;
      preview.appendChild(sub);
    }

    for (const b of entry.bullets || []) {
      const div = document.createElement("div");
      div.className = "bullet-line";
      const html = b.formatted_html || escapeHtml(b.plain_text || "");
      div.innerHTML = html.startsWith("•") ? html : `• ${html}`;
      preview.appendChild(div);
    }
  }
}

function getPlainText(data) {
  if (!data) return "";
  if (data.mode === "keyword_list" || Array.isArray(data.keyword_lines)) {
    return (data.keyword_lines || []).map((l) => l.plain_text || l.formatted_html || "").join("\n");
  }
  const lines = [];
  for (const entry of data.entries || []) {
    lines.push([entry.title, entry.date].filter(Boolean).join("  —  "));
    if (entry.subtitle) lines.push(entry.subtitle);
    for (const b of entry.bullets || []) {
      lines.push(b.plain_text || "");
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

function getHtmlText(data) {
  if (!data) return "";
  if (data.mode === "keyword_list" || Array.isArray(data.keyword_lines)) {
    return (data.keyword_lines || []).map((l) => l.formatted_html || l.plain_text || "").join("<br>");
  }
  const blocks = [];
  for (const entry of data.entries || []) {
    blocks.push(`<div><strong>${escapeHtml(entry.title || "")}</strong> <em>${escapeHtml(entry.date || "")}</em></div>`);
    if (entry.subtitle) blocks.push(`<div>${escapeHtml(entry.subtitle)}</div>`);
    for (const b of entry.bullets || []) {
      const html = b.formatted_html || escapeHtml(b.plain_text || "");
      blocks.push(`<div>${html.startsWith("•") ? html : `• ${html}`}</div>`);
    }
  }
  return blocks.join("\n");
}

async function handleFormat() {
  const apiKey = getApiKey();
  if (!apiKey) return setStatus("Enter and save your Gemini API key first.", true);
  const rawText = $("rawText").value.trim();
  if (!rawText) return setStatus("Paste some raw CV text first.", true);

  const section = $("section").value;
  const target = Number($("targetChars").value) || 92;
  const min = Number($("minChars").value) || 86;
  const max = Number($("maxChars").value) || 98;
  const isKeyword = KEYWORD_ONLY_HEADERS.has(section.trim().toLowerCase());

  const modeHint = isKeyword
    ? `MODE: KEYWORD LIST (${section}) — Return mode='keyword_list'. No bullets, no sentences, no <b> or <i> tags. Separate ONLY provided keywords/courses cleanly with ' | '.`
    : `MODE: STRUCTURED ENTRY (${section}) — Return mode='structured_entry'. Preserve spatial location (e.g., keep 'Self Project' inline in title if it is in the heading), extract subtitle (only if on a separate line/context, no brackets), and date strictly in Mon'YY format (leave '' if absent; no bold on date). Convert every description point into a bulleted, complete, humanised single-line sentence using ONLY <strong> for emphasis (no italics).`;

  const prompt = [
    `CV Section Header: ${section}`,
    modeHint,
    isKeyword
      ? `Line Packing Rule: Pack each UNIQUE keyword/course sequentially with ' | ' up to ~${max} visible characters per line. Leave the final line shorter if fewer items remain. Do NOT repeat any keyword/course to fill width.`
      : `Target Visible Character Length per Bullet Line: ${target} characters (strict window: ${min} to ${max} visible chars excluding HTML tags).`,
    "Typography: Default text 10.0pt, bold text 9.0pt.",
    "CRITICAL: ZERO invented facts or extra technical jargon. Use ONLY technical terms, acronyms, metrics, tools, dates, labs, professors, and claims explicitly present below (applies to all CV sections).",
    "Raw User Input Block:",
    rawText,
  ].join("\n");

  $("formatBtn").disabled = true;
  setStatus("Formatting...");
  try {
    const sysPrompt = await loadSystemPrompt();
    const { text, modelUsed } = await generateWithFallback(prompt, sysPrompt, apiKey);
    lastResultObj = dedupeJsonOutput(JSON.parse(text), isKeyword);
    renderOutput(lastResultObj);
    setStatus(`Done (${modelUsed})`);
  } catch (e) {
    setStatus(e.message || String(e), true);
  } finally {
    $("formatBtn").disabled = false;
  }
}

async function handleFollowup() {
  if (!lastResultObj) return;
  const apiKey = getApiKey();
  if (!apiKey) return setStatus("Enter and save your Gemini API key first.", true);
  const instruction = $("followupInput").value.trim();
  if (!instruction) return;

  const section = $("section").value;
  const target = Number($("targetChars").value) || 92;
  const min = Number($("minChars").value) || 86;
  const max = Number($("maxChars").value) || 98;
  const isKeyword = KEYWORD_ONLY_HEADERS.has(section.trim().toLowerCase());
  const rawText = $("rawText").value.trim();

  const promptParts = [
    `CV Section Header: ${section}`,
    isKeyword
      ? `Line Packing Rule: Pack each UNIQUE keyword/course sequentially with ' | ' up to ~${max} visible characters per line. Leave the final line shorter if fewer items remain. Do NOT repeat any keyword/course to fill width.`
      : `Target Visible Character Length per Bullet Line: ${target} characters (strict window: ${min} to ${max} visible chars excluding HTML tags).`,
    "Typography: Default text 10.0pt, bold text 9.0pt.",
  ];
  if (rawText) {
    promptParts.push("Original Raw User Input (Ground Truth — ZERO invention beyond this):", rawText);
  }
  promptParts.push(
    "Previous Formatted JSON Output:",
    JSON.stringify(lastResultObj),
    "User Revision Instruction (apply ONLY the requested changes; ZERO invented technical jargon, skills, work, contributions, or metrics; do NOT omit any heading/title/subtitle/date; keep all other constraints, anti-AI-signature rules, numbers, bold-only emphasis, Mon'YY italic dates, spatial location, and JSON schema intact):",
    instruction
  );

  $("followupBtn").disabled = true;
  setStatus("Applying edit...");
  try {
    const sysPrompt = await loadSystemPrompt();
    const { text, modelUsed } = await generateWithFallback(promptParts.join("\n"), sysPrompt, apiKey);
    lastResultObj = dedupeJsonOutput(JSON.parse(text), isKeyword);
    renderOutput(lastResultObj);
    $("followupInput").value = "";
    setStatus(`Updated (${modelUsed})`);
  } catch (e) {
    setStatus(e.message || String(e), true);
  } finally {
    $("followupBtn").disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const saved = localStorage.getItem(API_KEY_STORAGE);
  if (saved) $("apiKey").value = saved;

  $("toggleKeyBtn").addEventListener("click", () => {
    const input = $("apiKey");
    const isHidden = input.type === "password";
    input.type = isHidden ? "text" : "password";
    $("toggleKeyBtn").textContent = isHidden ? "Hide" : "Show";
  });

  $("saveKeyBtn").addEventListener("click", () => {
    const val = $("apiKey").value.trim();
    if (!val) return setStatus("API key cannot be empty.", true);
    localStorage.setItem(API_KEY_STORAGE, val);
    setStatus("API key saved locally in browser.");
  });

  $("formatBtn").addEventListener("click", handleFormat);
  $("followupBtn").addEventListener("click", handleFollowup);

  $("copyPlainBtn").addEventListener("click", async () => {
    await navigator.clipboard.writeText(getPlainText(lastResultObj));
    setStatus("Copied plain text.");
  });
  $("copyHtmlBtn").addEventListener("click", async () => {
    await navigator.clipboard.writeText(getHtmlText(lastResultObj));
    setStatus("Copied HTML.");
  });
  $("copyJsonBtn").addEventListener("click", async () => {
    await navigator.clipboard.writeText(JSON.stringify(lastResultObj, null, 2));
    setStatus("Copied JSON.");
  });
});
