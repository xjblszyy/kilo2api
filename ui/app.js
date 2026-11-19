const app = document.querySelector("#app");
const dialog = document.querySelector("#dialog");
const toastBox = document.querySelector("#toast");
const storageKey = "relay.adminKey";
const views = {
  overview: "总览",
  accounts: "账号",
  models: "模型列表",
  proxies: "代理",
  usage: "调用记录",
  settings: "设置",
};
const paths = {
  overview: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  accounts:
    "M20 21v-2a6 6 0 0 0-6-6H8a6 6 0 0 0-6 6v2 M16 5a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M20 8h3 M21.5 6.5v3",
  proxies: "M8 8h8v8H8z M12 2v6 M12 16v6 M2 12h6 M16 12h6",
  models: "M12 3l9 5-9 5-9-5 9-5 M3 12l9 5 9-5 M3 16l9 5 9-5",
  usage: "M5 3h14v18H5z M9 8h6 M9 12h6 M9 16h4",
  settings:
    "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M12 2v3 M12 19v3 M2 12h3 M19 12h3 M5 5l2 2 M17 17l2 2 M5 19l2-2 M17 7l2-2",
  relay: "M4 17 11 4h9l-7 13H4 M4 21h9l7-13",
  plus: "M12 5v14 M5 12h14",
  refresh:
    "M20 7v5h-5 M4 17v-5h5 M6 7a7 7 0 0 1 12-2l2 3 M18 17a7 7 0 0 1-12 2l-2-3",
  search: "M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
  upload: "M12 16V3 M7 8l5-5 5 5 M4 15v6h16v-6",
  close: "M6 6l12 12 M6 18 18 6",
  menu: "M4 6h16 M4 12h16 M4 18h16",
  arrow: "M5 12h14 M14 7l5 5-5 5",
  lock: "M6 10h12v11H6z M8 10V6a4 4 0 0 1 8 0v4",
};
const icon = (name) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name] || paths.overview}"/></svg>`;
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const text = (value) =>
  value == null || value === ""
    ? "未知"
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);
const num = (value) =>
  typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString("zh-CN")
    : "—";
const date = (value) => {
  if (value == null || value === "") return "未知";
  const d = new Date(typeof value === "number" && value < 1e11 ? value * 1000 : value);
  return Number.isNaN(d.getTime())
    ? "未知"
    : d.toLocaleString("zh-CN", { hour12: false });
};
const badge = (value, kind = "") =>
  `<span class="badge ${kind}">${esc(text(value))}</span>`;
const button = (label, action, id = "", kind = "", glyph = "") =>
  `<button type="button" class="${kind}" data-action="${action}" data-id="${esc(id)}">${glyph ? icon(glyph) : ""}${esc(label)}</button>`;
let key = "";
try {
  key = sessionStorage.getItem(storageKey) || "";
} catch {
  /* Login explains unavailable session storage. */
}
const USAGE_PAGE_SIZES = [10, 20, 50, 100];
const state = {
  view: "overview",
  data: {},
  usagePage: 1,
  // A display preference only (not a secret), so it survives reloads.
  usagePageSize: USAGE_PAGE_SIZES.includes(Number(localStorage.getItem("relay.usagePageSize"))) ? Number(localStorage.getItem("relay.usagePageSize")) : 20,
  search: "",
  loading: false,
  error: "",
  updated: null,
};
let epoch = 0,
  controller,
  toastTimer,
  modalCleanup,
  returnFocus;

function toast(message) {
  clearTimeout(toastTimer);
  toastBox.textContent = message;
  toastBox.hidden = false;
  toastTimer = setTimeout(() => {
    toastBox.hidden = true;
  }, 5500);
}
function closeModal() {
  if (dialog.open) dialog.close();
  cleanupModal();
}
function cleanupModal() {
  modalCleanup?.();
  modalCleanup = null;
  dialog.replaceChildren();
  if (returnFocus?.isConnected) returnFocus.focus();
}
dialog.addEventListener("close", () => {
  if (!dialog.open) cleanupModal();
});
function modal(title, content, footer = "") {
  closeModal();
  returnFocus = document.activeElement;
  dialog.innerHTML = `<div class="modal-head"><h2 id="dialog-title">${esc(title)}</h2>${button("关闭", "close", "", "ghost small", "close")}</div><div class="modal-body">${content}</div>${footer ? `<div class="modal-foot">${footer}</div>` : ""}`;
  dialog.showModal();
}
function logout(message = "") {
  epoch++;
  controller?.abort();
  closeModal();
  key = "";
  try {
    sessionStorage.removeItem(storageKey);
  } catch {
    /* Memory is still cleared. */
  }
  state.data = {};
  state.search = "";
  state.updated = null;
  state.error = "";
  state.loading = false;
  clearTimeout(toastTimer);
  toastBox.hidden = true;
  login(message);
}
async function api(path, { method = "GET", body, signal, auth = key } = {}) {
  const authenticated = Boolean(key) && auth === key;
  const res = await fetch(`/admin/control/${path}`, {
    method,
    signal,
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${auth}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.text();
  if (authenticated && auth !== key)
    throw new DOMException("会话已结束", "AbortError");
  let data;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`管理 API 返回了非 JSON 响应（HTTP ${res.status}）`);
  }
  if (!res.ok) {
    if (res.status === 401 && auth === key && key)
      logout("会话已失效，请重新输入 Admin Key。");
    const error = new Error(
      typeof data.error?.message === "string"
        ? data.error.message
        : typeof data.message === "string"
          ? data.message
          : `请求失败（HTTP ${res.status}）`,
    );
    error.details = data;
    throw error;
  }
  return data;
}
function login(message = "") {
  app.innerHTML = `<div class="login"><aside class="login-aside"><div class="brand"><div class="brand-mark">${icon("relay")}</div><div><div class="brand-name">RELAY</div><div class="brand-sub">Kilo control</div></div></div><div class="login-copy"><div class="login-number">ONE WORKSPACE. EVERY ACCOUNT.</div><h1>连接有序。<br>调用自如。</h1><p>在一处管理 Kilo 账号（ChatGPT BYOK）、代理与运行状态。让每一次调用，都有迹可循。</p></div><div class="login-number">PRIVATE CONTROL PLANE / 管理控制台</div></aside><main id="main" class="login-main"><div class="login-form"><div class="eyebrow">WORKSPACE ACCESS</div><h2>登录控制台</h2><p>使用独立的管理密钥连接你的 Kilo 网关。</p><form id="login-form" class="form"><label>Admin Key<input name="key" type="password" required autocomplete="off" spellcheck="false" placeholder="输入管理密钥"></label><p class="inline-error" id="login-error" role="alert">${esc(message)}</p><button class="primary" type="submit">连接工作空间 ${icon("arrow")}</button></form><div class="login-foot">${icon("lock")} 密钥仅保存在当前标签页的 sessionStorage 中。<br>不会写入 URL 或本地长期存储。</div></div></main></div>`;
  const keyHint = document.createElement("p");
  keyHint.className = "hint";
  keyHint.textContent = "管理密钥保存在服务器 control-data/admin-key 文件中。";
  app.querySelector(".login-form").append(keyHint);
  document
    .querySelector("#login-form")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const submit = form.querySelector("button");
      const candidate = form.elements.key.value.trim();
      if (!candidate) return;
      submit.disabled = true;
      document.querySelector("#login-error").textContent = "";
      try {
        const overview = await api("overview", { auth: candidate });
        sessionStorage.setItem(storageKey, candidate);
        key = candidate;
        form.reset();
        state.view = "overview";
        state.data = { overview };
        shell();
        await load();
      } catch (error) {
        const target = document.querySelector("#login-error");
        if (target)
          target.textContent =
            error.name === "SecurityError"
              ? "浏览器禁止会话存储，无法安全保存登录状态。"
              : error.message;
      } finally {
        submit.disabled = false;
      }
    });
}
function shell() {
  app.innerHTML = `<div class="shell"><aside class="sidebar" id="sidebar" aria-label="工作空间导航"><div class="brand"><div class="brand-mark">${icon("relay")}</div><div><div class="brand-name">RELAY</div><div class="brand-sub">Kilo control</div></div></div><div class="workspace">WORKSPACE / 控制中心</div><nav>${Object.entries(
    views,
  )
    .map(
      ([id, name], i) =>
        `<button data-view="${id}" ${state.view === id ? 'class="active" aria-current="page"' : ""}>${icon(id)}${name}<span class="nav-index">0${i + 1}</span></button>`,
    )
    .join(
      "",
    )}</nav><div class="side-foot"><span class="dot green"></span>管理会话已连接<br><span class="muted">RELAY / Private infrastructure</span></div></aside><div class="workarea"><header class="topbar"><div class="crumb"><button class="ghost menu-toggle" data-action="menu" aria-label="切换导航" aria-controls="sidebar" aria-expanded="false">${icon("menu")}</button><span>工作空间</span><span>/</span><b id="crumb-title">${views[state.view]}</b></div><div class="top-actions"><span class="secure">${icon("lock")} 私有管理会话</span><div class="avatar" aria-hidden="true">AD</div>${button("退出登录", "logout", "", "ghost small")}</div></header><main class="main" id="main" tabindex="-1"></main></div></div>`;
  render();
  setSidebar(false);
}
function setSidebar(open) {
  const sidebar = document.querySelector("#sidebar");
  if (!sidebar) return;
  sidebar.classList.toggle("open", open);
  sidebar.inert = matchMedia("(max-width: 760px)").matches && !open;
  document
    .querySelector(".menu-toggle")
    ?.setAttribute("aria-expanded", String(open));
}
matchMedia("(max-width: 760px)").addEventListener("change", () =>
  setSidebar(false),
);
async function load() {
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  const version = ++epoch;
  state.loading = true;
  state.error = "";
  render();
  const required = {
    overview: ["overview", "accounts", "usage", "proxies"],
    accounts: ["accounts", "proxies"],
    models: ["models"],
    proxies: ["proxies"],
    usage: ["usage", "audit", "actions"],
    settings: ["settings"],
  }[state.view];
  // Each entry is a data key; usage is fetched paginated (overview needs only 5).
  const paths = {
    usage: state.view === "usage" ? `usage?page=${state.usagePage}&pageSize=${state.usagePageSize}` : "usage?pageSize=5",
  };
  const results = await Promise.allSettled(
    required.map((name) => api(paths[name] ?? name, { signal })),
  );
  if (version !== epoch || !key) return;
  state.data = {};
  const errors = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") state.data[required[i]] = result.value;
    else if (result.reason.name !== "AbortError")
      errors.push(`${required[i]}：${result.reason.message}`);
  });
  state.loading = false;
  state.error = errors.join("；");
  state.updated = new Date().toISOString();
  if (state.view === "usage" && Number.isSafeInteger(state.data.usage?.page)) state.usagePage = state.data.usage.page;
  if (state.view === "models") state.modelSelection = new Set((state.data.models?.models ?? []).filter((model) => model.enabled !== false).map((model) => model.id));
  render();
}
const accounts = () => state.data.accounts?.accounts;
const proxies = () => state.data.proxies?.proxies;
function empty(title, detail, action = "") {
  return `<div class="empty">${icon("relay")}<h3>${esc(title)}</h3><p>${esc(detail)}</p>${action ? `<div class="actions">${action}</div>` : ""}</div>`;
}
function table(heads, rows) {
  return `<div class="table-wrap"><table><thead><tr>${heads.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`;
}
function section(title, content, actions = "", count) {
  return `<section class="section"><div class="section-head"><h2>${esc(title)}${count != null ? `<span class="count numeric">${esc(count)}</span>` : ""}</h2>${actions}</div>${content}</section>`;
}
function until(value) {
  if (value == null || value === "") return "未知";
  const timestamp = new Date(typeof value === "number" && value < 1e11 ? value * 1000 : value).getTime();
  if (!Number.isFinite(timestamp)) return "未知";
  const seconds = Math.ceil((timestamp - Date.now()) / 1000);
  if (seconds <= 0) return "已到期，请重新查询";
  const days = Math.floor(seconds / 86400), hours = Math.floor(seconds / 3600) % 24, minutes = Math.floor(seconds / 60) % 60;
  return days ? `${days}天 ${hours}小时` : hours ? `${hours}小时 ${minutes}分` : minutes ? `${minutes}分 ${seconds % 60}秒` : `${seconds}秒`;
}
// Kilo accounts: inference is BYOK through the linked ChatGPT subscription; the
// Kilo balance only matters because ineligible requests silently bill it.
function byokState(q) {
  if (!q || q.provider !== "kilo") return { label: "未检查", tone: "", hint: "点击“查询状态”检测 BYOK 绑定" };
  if (q.authInvalid) return { label: "Key 无效", tone: "bad", hint: "Kilo token 无效或已撤销，请重新授权" };
  if (!q.byok) return { label: "未知", tone: "", hint: "BYOK 状态查询失败，调度不受限制" };
  return q.byok.connected
    ? { label: "BYOK 已绑定", tone: "good", hint: `可用模型 ${q.byok.models.length} 个` }
    : { label: "未绑定 BYOK", tone: "bad", hint: "请在 app.kilo.ai/byok 绑定 ChatGPT；未绑定前不参与调度" };
}
// Kilo only knows whether OpenAI has answered "plan limit reached"; the remaining
// allowance itself is shown solely on chatgpt.com/settings/usage.
function chatgptLimit(q) {
  const limit = q?.chatgpt?.usageLimit;
  if (!limit) return null;
  const until = limit.resetsAt ? Date.parse(limit.resetsAt) : Date.parse(limit.reachedAt) + 5 * 3600 * 1000;
  return Number.isFinite(until) && until > Date.now() ? { until, exact: Boolean(limit.resetsAt) } : null;
}
function chatgptQuotaLine(q) {
  const c = q?.chatgpt;
  if (!c) return `${badge("未知")}<div class="quota-meta">未查询到 ChatGPT 绑定状态</div>`;
  if (c.state !== "connected") return `${badge(c.state === "error" ? "需重新绑定" : "未绑定", "bad")}<div class="quota-meta">${esc(c.errorMessage || "请在 app.kilo.ai/byok 绑定 ChatGPT")}</div>`;
  const limited = chatgptLimit(q);
  return limited
    ? `${badge("额度已用尽", "bad")}<div class="quota-meta" title="${esc(date(limited.until))}">${limited.exact ? "预计" : "约"} ${esc(until(limited.until))} 后恢复 · 暂停调度</div>`
    : "";
}
// One remaining-quota bar for a ChatGPT usage window (5h / 7d).
function windowBar(label, w) {
  const known = typeof w?.remainingPercent === "number";
  const left = known ? Math.max(0, Math.min(100, w.remainingPercent)) : 0;
  return `<div class="quota-line" title="${esc(`${label}窗口；重置：${date(w?.resetAt)}`)}"><span>${label}</span><div class="track" ${known ? `role="progressbar" aria-label="${label}剩余额度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${left}"` : 'aria-label="额度未知"'}><div class="${known ? `fill${left <= 15 ? " high" : ""}` : "unknown"}" ${known ? `style="width:${left}%"` : ""}></div></div><span class="numeric">${known ? `剩 ${Math.round(left)}%` : "未知"}</span></div>${known && w.resetAt ? `<div class="quota-meta" title="${esc(date(w.resetAt))}">${label}重置剩余：${esc(until(w.resetAt))}</div>` : ""}`;
}
const usd = (value) => typeof value === "number" ? `$${value < 1 ? value.toFixed(4) : value.toFixed(2)}` : "未知";
// The ChatGPT subscription quota cell: read from the account's imported
// ChatGPT credential; without one, offer the import.
function chatgptUsageView(account) {
  const q = account.quota, cred = account.chatgptCredential, u = q?.chatgptUsage;
  const cost = account.cost ?? {};
  const mismatch = cred?.mismatch ? `<div class="quota-meta">${badge("凭证账号不一致", "bad")} 凭证为 ${esc(cred.email || "未知")}，Kilo 绑定 ${esc(cred.linkedEmail || "未知")}；额度仅供参考，不参与调度判断</div>` : "";
  const costLine = `${mismatch}<div class="quota-meta">已用（按 API 价折算）5h ${esc(usd(cost.last5h?.usd))} · 7d ${esc(usd(cost.last7d?.usd))}</div>`;
  if (!cred?.imported) return `<div class="actions">${button("导入 ChatGPT 凭证", "chatgpt-import", account.id, "small primary")}</div><div class="quota-meta">导入后显示 5h / 7d 剩余额度与积分</div>${costLine}`;
  if (cred.expired || u?.error === "credential_rejected")
    return `${badge(cred.expired ? "凭证已过期" : "凭证被拒绝", "bad")}<div class="actions">${button("重新导入", "chatgpt-import", account.id, "small")}</div>${costLine}`;
  if (!u || u.error) return `${badge(cred.plan ? `ChatGPT ${cred.plan}` : "ChatGPT")}<div class="quota-meta">${u?.error ? "额度查询失败，稍后重试" : "点击“查询状态”读取额度"}</div>${costLine}`;
  const credits = u.credits?.unlimited ? "不限" : typeof u.credits?.balance === "number" ? num(u.credits.balance) : "未知";
  const r = u.resetCredits;
  const resets = Number.isSafeInteger(r?.availableCount) ? `${r.availableCount} 次${r.availableCount > 0 && r.expiresAt ? `（最近 ${until(r.expiresAt)} 后到期）` : ""}` : "未知";
  return `<div class="quota">${windowBar("5h", u.primary)}${windowBar("7d", u.secondary)}</div><div class="quota-meta">${esc(u.plan ? `ChatGPT ${u.plan}` : "ChatGPT")} · 积分 ${esc(credits)}${u.limitReached ? " · 已触发上限" : ""}</div><div class="quota-meta">重置次数：${esc(resets)}</div><div class="actions">${button("查询重置次数", "chatgpt-resets", account.id, "small")}${r?.availableCount === 0 ? "" : button("重置额度", "reset", account.id, "small danger")}</div>${costLine}`;
}
function modelLimitLines(q) {
  return Object.entries(q?.modelLimits ?? {})
    .filter(([, limit]) => limit > Date.now())
    .map(([model, limit]) => `<div class="quota-meta" title="${esc(date(limit))}">${badge("模型额度用尽", "bad")} ${esc(model)} · 约 ${esc(until(limit))} 后恢复</div>`)
    .join("");
}
const PAUSE_REASONS = {
  account_rate_limited: "上游限流",
  chatgpt_usage_limit: "ChatGPT 额度用尽",
  byok_unavailable: "未绑定 BYOK",
  unauthorized: "未授权",
};
// Whether the gateway would actually route traffic to this account right now.
function schedulingView(account) {
  const s = account.scheduling;
  if (account.enabled === false || s?.state === "disabled") return { badge: badge("已禁用"), meta: "" };
  if (s?.state === "paused") {
    const reason = PAUSE_REASONS[s.reason] || s.reason || "受限";
    const back = s.until ? `约 ${until(s.until)} 后自动恢复` : s.reason === "account_rate_limited" ? "查询状态后恢复" : "";
    return { badge: badge("暂停调度", "bad"), meta: `<div class="quota-meta" title="${esc(s.until ? date(s.until) : "")}">${esc(reason)}${back ? ` · ${esc(back)}` : ""}</div>` };
  }
  const parked = Object.values(account.quota?.modelLimits ?? {}).filter((limit) => limit > Date.now()).length;
  return { badge: badge("调度中", "good"), meta: parked ? `<div class="quota-meta">${num(parked)} 个模型暂停</div>` : "" };
}
function quotaBalance(account) {
  const q = account.quota;
  const balance = typeof q?.balance === "number" ? `$${num(q.balance)}` : "未知";
  return `${chatgptUsageView(account)}${chatgptQuotaLine(q)}${modelLimitLines(q)}<div class="quota-meta">Kilo 余额 ${esc(balance)}（BYOK 不扣）</div>`;
}
function quotaBars(q) {
  const s = byokState(q);
  return `<div>${badge(s.label, s.tone)}</div><div class="quota-meta">${esc(s.hint)}</div>`;
}
function runtime(account) {
  const value = account.runtime?.state;
  const labels = {
    running: "运行中",
    stopped: "已停止",
    starting: "启动中",
    stopping: "停止中",
    error: "运行异常",
    ready: "就绪",
    pending: "待授权",
    idle: "空闲",
  };
  return `${badge(labels[value] || value, ["running", "ready"].includes(value) ? "good" : value === "error" ? "bad" : "")}<div class="quota-meta">${esc(text(account.authState))} · 活跃 ${num(account.runtime?.active)}</div>`;
}
function accountRows(list) {
  return list
    .map(
      (a) =>
        `<tr><td><div class="identity"><div class="account-icon">${icon("accounts")}</div><div><button class="link-button" data-action="detail" data-id="${esc(a.id)}"><strong>${esc(a.name || a.id)}</strong></button><small>${esc(a.email || "邮箱未提供")}</small></div></div></td><td>${badge(a.quota?.email || a.email ? "Kilo" : "Kilo · 未查询")} ${schedulingView(a).badge}${schedulingView(a).meta}</td><td>${runtime(a)}</td><td>${quotaBars(a.quota)}<div class="quota-meta">更新 ${esc(date(a.quotaCheckedAt || a.quota?.checkedAt))}</div></td><td>${quotaBalance(a)}</td><td>${esc(a.proxyId ? proxies()?.find((p) => p.id === a.proxyId)?.name || a.proxyId : "直连")}</td><td><div class="actions">${button("查询状态", "quota-inline", a.id, "small")}${button("管理", "detail", a.id, "small")}</div></td></tr>`,
    )
    .join("");
}
function accountSection(list, compact = false) {
  if (!Array.isArray(list))
    return section(
      "账号运行状态",
      empty("账号数据不可用", "请检查接口连接后重试。"),
    );
  const filtered = compact
    ? list.slice(0, 6)
    : list.filter((a) =>
        `${a.name || ""} ${a.email || ""} ${a.id}`
          .toLowerCase()
          .includes(state.search.toLowerCase()),
      );
  return section(
    compact ? "账号运行状态" : "全部账号",
    filtered.length
      ? table(
          ["账号", "类型 / 调度", "运行状态", "ChatGPT BYOK", "ChatGPT 额度 / Kilo 余额", "代理", "操作"],
          accountRows(filtered),
        )
      : empty(
          list.length ? "没有匹配的账号" : "连接你的第一个账号",
          list.length
            ? "尝试其他名称、邮箱或账号 ID。"
            : "通过 Kilo 设备授权连接，或导入 Kilo API Key。",
          list.length
            ? ""
            : button("添加账号", "create", "", "primary small", "plus"),
        ),
    compact
      ? button("查看全部", "all-accounts", "", "ghost small", "arrow")
      : `<label class="search"><span class="sr-only" hidden>搜索账号名称、邮箱或 ID</span>${icon("search")}<input id="search" aria-label="搜索账号名称、邮箱或 ID" placeholder="搜索名称、邮箱或 ID" value="${esc(state.search)}"></label>`,
    list.length,
  );
}
function usagePager(data) {
  const page = data.page ?? 1, pages = data.pages ?? 1, size = data.pageSize ?? state.usagePageSize;
  const nav = (label, target, disabled) => `<button type="button" class="small" data-action="usage-page" data-id="${target}" ${disabled ? "disabled" : ""}>${label}</button>`;
  return `<div class="pager"><span class="hint">共 ${num(data.total)} 条 · 第 ${num(page)} / ${num(pages)} 页</span><div class="actions">${nav("首页", 1, page <= 1)}${nav("上一页", page - 1, page <= 1)}${nav("下一页", page + 1, page >= pages)}${nav("末页", pages, page >= pages)}<label class="page-size">每页<select id="usage-page-size" aria-label="每页条数">${USAGE_PAGE_SIZES.map((n) => `<option value="${n}" ${n === size ? "selected" : ""}>${n}</option>`).join("")}</select>条</label></div></div>`;
}
function usageSection(list, compact = false, data = {}) {
  if (!Array.isArray(list))
    return section(
      "调用记录",
      empty("调用数据不可用", "接口尚未返回有效的 usage 数组。"),
    );
  const rows = (compact ? list.slice(0, 5) : list)
    .map(
      (u) =>
        `<tr><td class="mono">${esc(u.model || "未知")}</td><td>${esc(u.accountName || "未知账号")}${u.accountDeleted ? '<div class="quota-meta">已删除</div>' : ""}</td><td>${badge(u.protocol)}</td><td>${badge(u.status, ["success", "completed", 200, "200"].includes(u.status) ? "good" : u.errorCode ? "bad" : "")}${u.errorCode ? `<div class="quota-meta">${esc(u.errorCode)}</div>` : ""}</td><td class="numeric">${num(u.inputTokens)} / ${num(u.outputTokens)}${u.cachedTokens ? `<div class="quota-meta">缓存命中 ${num(u.cachedTokens)}</div>` : ""}</td><td class="numeric">${num(u.durationMs)} ms</td><td>${esc(date(u.createdAt))}</td></tr>`,
    )
    .join("");
  return section(
    compact ? "最近调用" : "调用明细",
    rows
      ? table(
          ["模型", "账号", "协议", "状态", "输入 / 输出 Token", "耗时", "时间"],
          rows,
        )
      : empty("暂无调用记录", "网关产生真实调用后，记录会显示在这里。"),
    "",
    compact ? list.length : data.total ?? list.length,
  ) + (compact || !Number.isSafeInteger(data.total) ? "" : usagePager(data));
}
function overview() {
  const o = state.data.overview?.overview || state.data.overview;
  const metrics = [
    [
      "管理账号",
      o?.accountCount,
      `已启用 ${num(o?.enabledAccountCount)} 个账号`,
    ],
    ["代理节点", o?.proxyCount, "独立管理 · 按账号绑定"],
    ["累计请求", o?.requestCount, "来自真实网关调用"],
    [
      "Token 总用量",
      typeof o?.inputTokens === "number" && typeof o?.outputTokens === "number"
        ? o.inputTokens + o.outputTokens
        : undefined,
      `输入 ${num(o?.inputTokens)} / 输出 ${num(o?.outputTokens)}`,
    ],
  ];
  return `<div class="stats">${metrics.map(([label, value, sub]) => `<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${num(value)}</div><div class="stat-sub">${sub}</div></div>`).join("")}</div>${accountSection(accounts(), true)}${usageSection(state.data.usage?.usage, true)}`;
}
function proxyView() {
  const list = proxies();
  return `<div class="note">账号独立绑定出口代理。支持 HTTP、HTTPS、SOCKS5 与 SOCKS5H；代理凭据不会在列表中展开。</div>${section("出口代理", !Array.isArray(list) ? empty("代理数据不可用", "请检查接口连接。") : !list.length ? empty("暂无代理节点", "批量导入代理，再前往账号管理中绑定。", button("导入代理", "proxy-import", "", "primary small", "upload")) : table(["节点", "代理地址（已脱敏）", "凭据", "最近检测", "操作"], list.map((p) => `<tr><td><strong>${esc(p.name || p.id)}</strong></td><td class="mono">${esc(p.url)}</td><td>${badge(p.hasCredentials === true ? "已配置" : p.hasCredentials === false ? "无凭据" : "未知")}</td><td>${checkView(p.lastCheck)}</td><td><div class="actions">${button("检测", "proxy-test", p.id, "small")}${button("删除", "proxy-delete", p.id, "small danger")}</div></td></tr>`).join("")), "", list?.length)}`;
}
function checkView(check) {
  return check
    ? `${badge(check.ok === true ? "连接正常" : check.ok === false ? "连接失败" : "未知", check.ok === true ? "good" : check.ok === false ? "bad" : "")}<div class="quota-meta">${num(check.latencyMs)} ms${check.error ? ` · ${esc(text(check.error))}` : ""}</div>`
    : badge("未检测");
}
function kv(label, value) {
  return `<div class="kv"><dt>${esc(label)}</dt><dd>${esc(text(value))}</dd></div>`;
}
function settingsView() {
  const s = state.data.settings;
  if (!s)
    return section("网关配置", empty("设置不可用", "管理 API 尚未返回配置。"));
  const settings = s.settings || s;
  const numberField = (name, label, min, max) => `<label>${esc(label)}<input type="number" name="${name}" value="${esc(settings[name] ?? "")}" min="${min}" max="${max}" step="1" required></label>`;
  const editor = settings.editable ? `<form id="settings-form" class="description form"><div class="note">默认读取环境配置。保存后仅回写 .env 中对应的运行参数，并立即用于新请求；已有请求不中断。密钥和账号凭据不在此处修改。</div><label>默认模型<input name="defaultModel" value="${esc(settings.defaultModel || "")}" maxlength="200" required autocomplete="off"></label><div class="settings-grid">${numberField("maxConcurrent", "全局最大并发请求数", 1, 256)}${numberField("timeoutMs", "请求超时（毫秒）", 1000, 1800000)}${numberField("autoCompactionThreshold", "网关自动摘要阈值（默认 800000，0 关闭）", 0, 2000000)}${numberField("retainMessages", "压缩后保留消息数", 1, 1000)}${numberField("maxRunningRuntimes", "最多运行账号容器数", 1, 64)}${numberField("accountImportLimit", "单次账号导入上限", 1, 500)}</div><div class="note"><strong>并发范围：所有账号共享</strong><p>对外对话、压缩摘要和管理页模型验证共同受限，不是每个账号各有一份；额度查询不计入模型并发。</p><strong>这是网关摘要策略，不是 Kilo 原生压缩参数</strong><p>0 表示关闭网关自动摘要，显式 compact 接口仍可使用。阈值采用序列化 UTF-8 字节加固定开销的保守估算，不是精确 tokenizer；默认 800000 约相当于 20 万～40 万真实 tokens。</p><p>当前桥接按请求建立隔离会话，外部完整历史由插件注入，Kilo 原生自动压缩与 prune 均关闭，避免双重摘要或额外续写。长历史未主动压缩时仍可能达到上游上下文上限。</p></div><p class="hint">降低并发或容器上限不会终止已运行任务。默认模型必须属于“模型列表”中已启用的模型。</p><p id="settings-error" class="inline-error" role="alert"></p><button type="submit" class="primary">保存并应用</button>${state.settingsSavedAt ? `<p class="hint" role="status">已回写 .env · ${esc(date(state.settingsSavedAt))}</p>` : ""}</form>` : '<div class="description hint">当前服务端尚未提供设置写入能力。</div>';
  const keyDisplay = `<div class="kv"><dt>业务 API Key</dt><dd><code id="business-api-key" class="api-key-value">${esc(settings.apiKeyMasked || "未配置")}</code><div class="actions">${button("显示", "reveal-api-key", "", "small")}${button("复制", "copy-api-key", "", "small")}</div></dd></div>`;
  return `<div class="split"><div>${section("客户端接入", `<div class="description"><p>在支持 OpenAI 协议的客户端中填入下方 Base URL，选择默认模型，并使用业务 API Key。</p><dl>${kv("Base URL", settings.baseURL)}${kv("默认模型", settings.defaultModel)}${keyDisplay}${kv("API Key 来源", ".env → KILO2API_API_KEY")}</dl><p class="hint">默认掩码回显，显示或复制需管理权限并记录审计；完整密钥不写入浏览器存储。此页面不更改监听端口或密钥。</p></div>`)}${section("请求示例", `<div class="description"><pre class="mono">${esc(`POST ${settings.baseURL || "<Base URL>"}/chat/completions\nAuthorization: Bearer <KILO2API_API_KEY>\nContent-Type: application/json\n\n${JSON.stringify({ model: settings.defaultModel || "<defaultModel>", messages: [{ role: "user", content: "你好" }] }, null, 2)}`)}</pre></div>`)}</div><div>${section("运行配置", editor)}</div></div>`;
}
function modelsView() {
  const catalog = state.data.models;
  if (!catalog?.models) return section("全局模型列表", empty("模型目录不可用", "请刷新后重试。"));
  const selected = state.modelSelection ?? new Set();
  const status = (model) => model.available === false ? badge("目录外配置") : model.usable === false ? badge("账号不可用", "bad") : model.usable ? badge("账号可用", "good") : badge("目录可用", "good");
  const row = (model) => `<tr><td><input type="checkbox" data-action="toggle-model" data-id="${esc(model.id)}" aria-label="启用 ${esc(model.name || model.id)}" ${selected.has(model.id) ? "checked" : ""}></td><td><strong>${esc(model.name || model.id)}</strong>${model.id === catalog.defaultModel ? ` ${badge("默认", "good")}` : ""}</td><td class="mono">${esc(model.id)}</td><td>${status(model)}</td></tr>`;
  const heads = ["启用", "模型名称", "模型 ID", "状态"];
  const folded = catalog.models.filter((model) => model.usable === false && !model.enabled);
  const shown = catalog.models.filter((model) => !folded.includes(model));
  const rest = folded.length ? `<details class="model-fold"><summary>其余 ${num(folded.length)} 个模型：所有账号都不可用</summary>${table(heads, folded.map(row).join(""))}</details>` : "";
  const content = catalog.models.length ? `${shown.length ? table(heads, shown.map(row).join("")) : ""}${rest}` : empty("当前目录为空", "请检查 Kilo provider 连接状态。");
  return `<div class="note"><strong>全局模型白名单 · 对所有账号生效</strong><p>保存后，仅勾选的模型能用于 Chat、Responses、压缩及模型验证；清空后将阻止全部模型调用。禁用当前默认模型时，会自动选择第一个已启用模型作为默认值。</p><p>${catalog.selectionConfigured ? "当前已启用白名单，未勾选模型会由后端拒绝。" : "当前尚未设置白名单，默认放行目录模型；保存后开始严格限制。"}</p></div>${section("模型目录", content, `<div class="actions"><span id="model-selection-count" class="hint">已选 ${selected.size} / ${catalog.models.length}</span>${button("全选可用", "select-all-models", "", "small")}${button("清空", "clear-models", "", "small")}${button("保存启用模型", "save-models", "", "primary small")}</div>`)}<p class="hint">“账号可用”依据各账号最近一次状态查询中 ChatGPT BYOK 可用的模型；具体是否可用仍以真实验证结果为准。勾选不会发起模型请求或消耗额度。</p>`;
}
async function saveSettings(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const body = { defaultModel: form.elements.defaultModel.value };
  for (const name of ["maxConcurrent", "timeoutMs", "autoCompactionThreshold", "retainMessages", "maxRunningRuntimes", "accountImportLimit"]) body[name] = form.elements[name].valueAsNumber;
  const controls = [...form.querySelectorAll("input,button")], button = form.querySelector("[type=submit]");
  controls.forEach((control) => { control.disabled = true; });
  button.textContent = "正在保存…";
  form.querySelector("#settings-error").textContent = "";
  try {
    await api("settings", { method: "PATCH", body });
    state.settingsSavedAt = Date.now();
    await load();
    toast("设置已回写 .env，并已生效");
  } catch (error) {
    if (form.isConnected) form.querySelector("#settings-error").textContent = error.message;
  } finally {
    controls.forEach((control) => { control.disabled = false; });
    button.textContent = "保存并应用";
  }
}
function auditView() {
  const audit = state.data.audit?.audit;
  const actions = state.data.actions?.actions ?? [];
  const operations = section("积分与重置操作", actions.length ? table(["操作", "状态", "请求标识", "时间", "核实"], actions.map((item) => `<tr><td>${esc(item.action)}</td><td>${badge(item.status, item.status === "unknown" ? "bad" : "")}</td><td class="mono">${esc(item.requestId)}</td><td>${esc(date(item.createdAt))}</td><td>${["pending", "unknown"].includes(item.status) ? button("已人工核实", "acknowledge", item.requestId, "small") : "—"}</td></tr>`).join("")) : empty("暂无付费操作", "未执行积分开关或重置卡消耗。"));
  return operations + section(
    "管理审计",
    audit == null
      ? empty("审计数据不可用", "请检查 audit 接口。")
      : Array.isArray(audit) && !audit.length
        ? empty("暂无审计记录", "管理操作记录由服务端提供。")
        : `<div class="description"><pre>${esc(JSON.stringify(audit, null, 2))}</pre></div>`,
  );
}
function render() {
  const main = document.querySelector("#main");
  if (!main || !key) return;
  const descriptions = {
    overview: "工作空间的运行脉络，一目了然。",
    accounts: "管理账号授权、运行状态与真实额度。",
    models: "统一管理所有账号可使用的模型，勾选并保存后由后端强制执行。",
    proxies: "为每一个账号，配置合适的网络出口。",
    usage: "追踪模型调用、Token 用量与管理操作。",
    settings: "连接你的客户端，了解网关运行配置。",
  };
  const extra =
    state.view === "accounts"
      ? button("导入 Kilo Key", "account-import", "", "", "upload") +
        button("添加账号", "create", "", "primary", "plus")
      : state.view === "proxies"
        ? button("导入代理", "proxy-import", "", "primary", "plus")
        : state.view === "overview"
          ? button("添加账号", "create", "", "primary", "plus")
          : "";
  main.innerHTML = `<div class="page-head"><div><div class="eyebrow" style="margin-bottom:10px">CONTROL PLANE / ${state.view.toUpperCase()}</div><h1>${views[state.view]}</h1><p>${descriptions[state.view]}</p></div><div class="actions">${button("刷新", "refresh", "", "", "refresh")}${extra}</div></div>${state.error ? `<div class="error-panel" role="alert"><span>${esc(state.error)}</span>${button("重试", "refresh", "", "small")}</div>` : ""}${state.loading ? '<div class="loading" role="status"><span class="spinner"></span>正在读取工作空间数据…</div>' : state.view === "overview" ? overview() : state.view === "accounts" ? accountSection(accounts()) : state.view === "models" ? modelsView() : state.view === "proxies" ? proxyView() : state.view === "usage" ? usageSection(state.data.usage?.usage, false, state.data.usage ?? {}) + auditView() : settingsView()}<footer class="footer"><span>RELAY / Kilo control · 私有工作空间</span><span>${state.loading ? "正在同步" : `最近读取 ${esc(date(state.updated))}`} · 仅显示 API 实际返回数据</span></footer>`;
  main.querySelector("#settings-form")?.addEventListener("submit", saveSettings);
}
function proxySelector(selected) {
  const list = proxies();
  return `<label>绑定代理<select name="proxyId" aria-label="绑定代理" ${!Array.isArray(list) ? "disabled" : ""}><option value="">不使用代理（直连）</option>${Array.isArray(list) ? list.map((p) => `<option value="${esc(p.id)}" ${p.id === selected ? "selected" : ""}>${esc(p.name || p.id)} · ${esc(p.url)}</option>`).join("") : ""}${selected && !list?.some((p) => p.id === selected) ? `<option selected value="${esc(selected)}">${esc(selected)}（当前绑定）</option>` : ""}</select></label>${!Array.isArray(list) ? '<p class="hint">代理列表未加载，保存时保留现有绑定。请前往账号页刷新后配置。</p>' : ""}`;
}
function formModal(title, fields, submitText, handler) {
  modal(
    title,
    `<form id="modal-form" class="form">${fields}<p class="inline-error" id="modal-error" role="alert"></p><button class="primary" type="submit">${esc(submitText)}</button></form>`,
  );
  const form = dialog.querySelector("form");
  const abort = new AbortController();
  modalCleanup = () => abort.abort();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = form.querySelector("[type=submit]");
    submit.disabled = true;
    form.querySelector("#modal-error").textContent = "";
    try {
      await handler(form, abort.signal);
    } catch (error) {
      if (!abort.signal.aborted && form.isConnected)
        form.querySelector("#modal-error").textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
}
function confirmAction(title, description, run, danger = false) {
  formModal(
    title,
    `<div class="note ${danger ? "risk" : ""}">${esc(description)}</div><label class="check-label"><input type="checkbox" required>我已理解并确认执行此操作</label>`,
    "确认执行",
    async (form, signal) => {
      const result = await run(signal);
      if (!signal.aborted) {
        const outcome = result?.status ?? result?.action?.status;
        if (["unknown", "pending", "failed"].includes(outcome)) {
          closeModal();
          modal("操作结果未确认", `<div class="note risk">服务端状态：${esc(outcome)}。不要再次发起消耗操作；请先在官方页面核实，并到调用记录处理未确认记录。</div><p class="mono">请求标识：${esc(result?.action?.requestId || "未知")}</p>`, button("查看操作记录", "open-operations"));
          await load();
          return;
        }
        closeModal();
        toast("操作已完成");
        await load();
      }
    },
  );
}
const accountPath = (id) => `accounts/${encodeURIComponent(id)}`;
async function mutate(path, body = {}, method = "POST") {
  const result = await api(path, { method, body });
  toast("操作已完成");
  await load();
  return result;
}
const VERIFY_PRESETS = [
  { label: "鹈鹕测试", prompt: "创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试", hint: "生成完整 HTML 可能耗时较长；受“请求超时”设置限制，返回后将自动渲染预览。" },
  { label: "糖果测试", prompt: `袋子里有三种口味的糖——苹果、桃子、西瓜。每种口味又有两种形状，圆形和五角星。摸糖的时候，形状靠手感就能分辨。

不同口味和形状的数量如下。

        苹果    桃子    西瓜
圆形      7      9      8
五角星    7      6      4

问题是：最少取多少颗，能保证手里同时有一组「圆形苹果 + 五角星桃子」或者「五角星苹果 + 圆形桃子」？` },
  { label: "hi 测试", prompt: "hi" },
];
// Pull a renderable HTML document out of model output: prefer a fenced ```html/```svg block, else a bare document/svg.
function extractHTML(text) {
  if (typeof text !== "string" || !text) return "";
  const fenced = [...text.matchAll(/```(html|svg|xml)?[^\n]*\n([\s\S]*?)```/gi)].map((m) => m[2]).find((code) => /<(!doctype html|html|svg|body)[\s>]/i.test(code));
  if (fenced) return fenced.trim();
  const bare = text.match(/<!doctype html[\s\S]*<\/html>|<html[\s>][\s\S]*<\/html>|<svg[\s>][\s\S]*<\/svg>/i);
  return bare ? bare[0] : "";
}
// srcdoc would inherit the console's strict CSP and block the page's inline
// scripts, so load a dedicated preview page (own CSP, sandboxed, opaque origin)
// and hand it the HTML once it reports ready.
function renderPreview(form, html) {
  const old = form.querySelector("#verify-preview iframe");
  if (!old) return;
  const frame = document.createElement("iframe");
  frame.title = "HTML 渲染预览";
  frame.setAttribute("sandbox", "allow-scripts");
  old.replaceWith(frame);
  if (!html) return;
  const onReady = (event) => {
    if (event.source !== frame.contentWindow || event.data?.kilo2apiPreviewReady !== true) return;
    removeEventListener("message", onReady);
    frame.contentWindow.postMessage({ kilo2apiPreview: html }, "*");
  };
  addEventListener("message", onReady);
  frame.src = "/console/preview.html";
}
function verificationPanel(account) {
  const ms = (value) => typeof value === "number" && Number.isFinite(value) ? value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s` : "未上报";
  const chosenModel = (form) => form.elements.model.value === "__custom__" ? form.elements.customModel.value.trim() : form.elements.model.value;
  let ticker;
  const catalogAbort = new AbortController();
  formModal(
    `模型验证 · ${account.name || "所选账号"}`,
    `<div class="note">仅通过此账号发送请求，不会自动切换账号。模型目录不代表当前账号拥有全部模型权限。</div><label>模型<input name="model" list="verify-model-list" required maxlength="200" autocomplete="off" placeholder="选择或输入模型 ID"><datalist id="verify-model-list"></datalist></label><p id="verify-model-hint" class="hint" role="status">正在读取模型目录…</p><div class="verify-presets" role="group" aria-label="预设测试">${VERIFY_PRESETS.map((p, i) => `<button type="button" class="small" data-preset="${i}">${esc(p.label)}</button>`).join("")}</div><label>测试内容<textarea name="prompt" required maxlength="16000" rows="6" spellcheck="false">hi</textarea></label><p id="verify-preset-hint" class="hint" hidden></p><label class="check-label"><input type="checkbox" required>确认发送真实请求，将消耗账号模型额度</label><section id="verify-result" class="verification-result" aria-live="polite" hidden><div class="section-head"><strong id="verify-result-title">等待响应</strong><span id="verify-elapsed" class="numeric"></span></div><div id="verify-metrics" class="verification-metrics"></div><pre id="verify-output" class="verification-output"></pre><div id="verify-preview" class="verification-preview" hidden><div class="section-head"><strong>HTML 渲染预览</strong><span class="hint">沙箱 iframe，仅允许脚本运行</span></div><iframe title="HTML 渲染预览" sandbox="allow-scripts"></iframe></div></section>`,
    "发送测试",
    async (form, signal) => {
      const result = form.querySelector("#verify-result"), title = form.querySelector("#verify-result-title"), output = form.querySelector("#verify-output"), metrics = form.querySelector("#verify-metrics"), elapsed = form.querySelector("#verify-elapsed");
      const started = performance.now();
      result.hidden = false;
      title.textContent = "请求中";
      output.textContent = "等待模型响应…";
      metrics.replaceChildren();
      form.querySelector("#verify-preview").hidden = true;
      renderPreview(form, "");
      elapsed.textContent = "0 ms";
      clearInterval(ticker);
      ticker = setInterval(() => { elapsed.textContent = `已等待 ${ms(performance.now() - started)}`; }, 200);
      const show = (data, failed = false) => {
        title.textContent = failed ? "请求失败" : data.status === "completed" ? "验证成功" : "输出未完整";
        elapsed.textContent = `往返 ${ms(performance.now() - started)}`;
        metrics.innerHTML = `<dl>${kv("实际模型", data.model || chosenModel(form))}${kv("总耗时（服务端）", ms(data.durationMs))}${kv("首个文本片段", ms(data.firstTokenMs))}${kv("输入 / 输出 Tokens", `${num(data.usage?.inputTokens)} / ${num(data.usage?.outputTokens)}`)}${kv("总 Tokens / 推理 Tokens", `${num(data.usage?.totalTokens)} / ${num(data.usage?.reasoningTokens)}`)}${kv("缓存读取 / 写入 Tokens", `${num(data.usage?.cacheReadTokens)} / ${num(data.usage?.cacheWriteTokens)}`)}${kv("结束原因", data.finishReason ?? (failed ? "请求失败" : "未上报"))}</dl>`;
        output.textContent = data.outputText || (failed ? data.error?.message || "请求失败，未收到文本响应。" : "模型未返回文本内容。");
        const html = extractHTML(data.outputText);
        form.querySelector("#verify-preview").hidden = !html;
        renderPreview(form, html);
      };
      try {
        const data = await api(`${accountPath(account.id)}/verify`, { method: "POST", body: { confirm: true, model: chosenModel(form), prompt: form.elements.prompt.value }, signal });
        if (!signal.aborted && form.isConnected) { show(data); await load(); }
      } catch (error) {
        if (!signal.aborted && form.isConnected) show(error.details || { error: { message: error.message } }, true);
        throw error;
      } finally { clearInterval(ticker); }
    },
  );
  const form = dialog.querySelector("form"), cleanup = modalCleanup;
  form.querySelector(".verify-presets").addEventListener("click", (event) => {
    const preset = VERIFY_PRESETS[event.target.closest("[data-preset]")?.dataset.preset];
    if (!preset) return;
    form.elements.prompt.value = preset.prompt;
    const hint = form.querySelector("#verify-preset-hint");
    hint.hidden = !preset.hint;
    hint.textContent = preset.hint || "";
  });
  const select = document.createElement("select");
  select.name = "model";
  select.required = true;
  select.disabled = true;
  select.setAttribute("aria-label", "模型");
  select.append(new Option("正在读取模型列表…", ""));
  form.elements.model.replaceWith(select);
  form.querySelector("#verify-model-list").remove();
  const customLabel = document.createElement("label");
  customLabel.hidden = true;
  customLabel.innerHTML = '自定义模型 ID<input name="customModel" aria-label="自定义模型 ID" maxlength="200" autocomplete="off" placeholder="输入模型 ID">';
  select.closest("label").after(customLabel);
  select.addEventListener("change", () => {
    customLabel.hidden = select.value !== "__custom__";
    form.elements.customModel.required = select.value === "__custom__";
  });
  modalCleanup = () => { clearInterval(ticker); catalogAbort.abort(); cleanup?.(); };
  api("models", { signal: catalogAbort.signal }).then((catalog) => {
    if (catalogAbort.signal.aborted || !form.isConnected) return;
    const models = (Array.isArray(catalog.models) ? catalog.models : []).filter((model) => model.enabled !== false);
    select.replaceChildren(...models.map((model) => new Option(`${model.name || model.id} · ${model.id}`, model.id)));
    if (!catalog.selectionConfigured) select.append(new Option("其他模型（手动输入 ID）", "__custom__"));
    if (models.some((model) => model.id === catalog.defaultModel)) select.value = catalog.defaultModel;
    else if (models.length) select.value = models[0].id;
    select.disabled = false;
    if (!models.length && catalog.selectionConfigured) {
      select.append(new Option("没有已启用的模型", ""));
      form.querySelector("[type=submit]").disabled = true;
    }
    select.dispatchEvent(new Event("change"));
    form.querySelector("#verify-model-hint").textContent = `目录返回 ${models.length} 个已启用模型。${catalog.selectionConfigured ? "仅能选择全局白名单中的模型；如需其他模型，请先到左侧模型列表启用。" : "请展开下拉列表选择，也可选择其他模型手动输入。"}`;
  }).catch((error) => {
    if (!catalogAbort.signal.aborted && form.isConnected) {
      select.replaceChildren(new Option("手动输入模型 ID", "__custom__")); select.disabled = false; select.dispatchEvent(new Event("change"));
      form.querySelector("#verify-model-hint").textContent = `模型目录加载失败，手动输入仍受后端白名单校验：${error.message}`;
    }
  });
}
function detail(account) {
  const q = account.quota;
  modal(
    account.name || account.id,
    `<div class="actions">${runtime(account)} ${schedulingView(account).badge}</div>${schedulingView(account).meta}${quotaBars(q)}<dl>${kv("账号 ID", account.id)}${kv("邮箱", q?.email || account.email)}${kv("授权状态", account.authState)}${kv("代理", account.proxyId || "直连")}${kv("状态检查时间", date(account.quotaCheckedAt || q?.checkedAt))}${kv("ChatGPT 账号", q?.chatgpt?.email)}${kv("ChatGPT 绑定时间", date(q?.chatgpt?.connectedAt))}${kv("ChatGPT 凭证", account.chatgptCredential?.imported ? `${account.chatgptCredential.email || "已导入"} · ${account.chatgptCredential.plan || "未知套餐"} · ${account.chatgptCredential.expired ? "已过期" : `有效至 ${date(account.chatgptCredential.expiresAt)}`}` : "未导入")}${kv("5h 剩余", typeof q?.chatgptUsage?.primary?.remainingPercent === "number" ? `${q.chatgptUsage.primary.remainingPercent}%，${date(q.chatgptUsage.primary.resetAt)} 重置` : null)}${kv("7d 剩余", typeof q?.chatgptUsage?.secondary?.remainingPercent === "number" ? `${q.chatgptUsage.secondary.remainingPercent}%，${date(q.chatgptUsage.secondary.resetAt)} 重置` : null)}${kv("积分", q?.chatgptUsage?.credits ? (q.chatgptUsage.credits.unlimited ? "不限" : num(q.chatgptUsage.credits.balance)) : null)}${kv("重置次数", Number.isSafeInteger(q?.chatgptUsage?.resetCredits?.availableCount) ? `${q.chatgptUsage.resetCredits.availableCount} 次${q.chatgptUsage.resetCredits.expiresAt ? `，最近 ${date(q.chatgptUsage.resetCredits.expiresAt)} 到期` : ""}` : null)}${kv("已用（按 API 价折算）", account.cost?.last7d ? `5h ${usd(account.cost.last5h?.usd)} · 7d ${usd(account.cost.last7d.usd)}（${num(account.cost.last7d.requests)} 次请求）` : null)}${kv("Kilo 余额", typeof q?.balance === "number" ? `$${num(q.balance)}` : null)}${kv("BYOK 可用模型", q?.byok?.models?.length ? q.byok.models.join(", ") : null)}${kv("最近错误", account.lastError || "无已报告错误")}${q?.errors?.length ? kv("状态查询错误", q.errors) : ""}</dl><div class="note">推理经 Kilo 网关（ai-gateway.kilo.ai），由 Kilo 路由到此账号绑定的 ChatGPT 订阅。请先在 <a href="https://app.kilo.ai/byok" target="_blank" rel="noopener noreferrer">app.kilo.ai/byok</a> 绑定 ChatGPT，再点“查询状态”。未绑定或模型不在 BYOK 列表时，网关拒绝调度此账号，避免扣 Kilo 余额。</div><div class="actions">${button("编辑账号", "edit", account.id)}${button("Kilo 设备授权", "login", account.id)}${button("查询状态", "quota", account.id)}${button(account.chatgptCredential?.imported ? "更新 ChatGPT 凭证" : "导入 ChatGPT 凭证", "chatgpt-import", account.id)}${account.chatgptCredential?.imported ? button("移除 ChatGPT 凭证", "chatgpt-remove", account.id) : ""}${button("启动", "start", account.id)}${button("停止", "stop", account.id)}${button(account.enabled === false ? "启用调度" : "禁用调度", "toggle", account.id)}${button("删除账号", "delete", account.id, "danger")}</div>`,
  );
  const verify = document.createElement("button");
  verify.type = "button";
  verify.dataset.action = "verify";
  verify.dataset.id = account.id;
  verify.textContent = "模型验证";
  dialog.querySelector(".actions").append(verify);
  const summary = document.createElement("div");
  summary.className = "note";
  summary.innerHTML = quotaBalance(account);
  dialog.querySelector(".modal-body").prepend(summary);
  if (account.authState === "legacy") {
    for (const action of ["login", "stop", "delete"]) {
      const target = dialog.querySelector(`[data-action="${action}"]`);
      if (target) { target.disabled = true; target.title = "现有账号由部署管理，可禁用调度；请添加新账号以使用完整管理功能。"; }
    }
  }
}
function showLoginJob(id, initial) {
  const abort = new AbortController();
  let latest = initial, pollTimer, closeTimer, countdown;
  const pollDeadline = Date.now() + 10 * 60 * 1000;
  modal(
    "设备授权",
    '<div id="login-job"></div>',
    button("手动刷新状态", "job-refresh", id),
  );
  modalCleanup = () => { abort.abort(); clearTimeout(pollTimer); clearInterval(closeTimer); };
  const copyLink = async (href) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("unsupported");
      await navigator.clipboard.writeText(href);
      toast("授权链接已复制");
    } catch {
      const field = dialog.querySelector("#login-link-text");
      if (field) { field.hidden = false; field.select(); }
      toast("无法访问剪贴板，请手动复制下方链接");
    }
  };
  const paint = (job) => {
    latest = { ...latest, ...job };
    job = latest;
    const area = dialog.querySelector("#login-job");
    if (!area) return;
    let link = "", href = "";
    try {
      const url = new URL(job.url);
      if (
        ["https:", "http:"].includes(url.protocol) &&
        !url.username &&
        !url.password
      ) {
        href = url.href;
        link = `<div class="actions"><a href="${esc(href)}" target="_blank" rel="noopener noreferrer">打开设备授权页面 ↗</a><button type="button" class="small" data-copy-link>复制链接</button></div><input id="login-link-text" class="mono" readonly hidden value="${esc(href)}" aria-label="授权链接">`;
      }
    } catch {
      /* Untrusted URLs are never navigable. */
    }
    const done = job.status === "completed";
    const hint = done
      ? `<p class="hint" role="status">授权已完成，<span id="login-countdown">${countdown ?? 2}</span> 秒后自动关闭。</p>`
      : `<p class="hint">打开链接，在 Kilo 页面输入下方设备码并批准。此处会自动检测状态（每 3 秒，最长 10 分钟），也可手动刷新。</p>`;
    area.innerHTML = `<div class="form"><div>${badge(job.status)}</div>${hint}${done ? "" : link}<pre>${esc(typeof job.instructions === "string" ? job.instructions : JSON.stringify(job.instructions ?? "请按授权页面提示完成登录。", null, 2))}</pre><dl>${kv("设备码", job.userCode)}${kv("错误", job.error?.message ?? job.error ?? job.lastError ?? "无已报告错误")}</dl></div>`;
    area.querySelector("[data-copy-link]")?.addEventListener("click", () => copyLink(href));
    if (done && countdown === undefined) {
      clearTimeout(pollTimer);
      countdown = 2;
      load();
      closeTimer = setInterval(() => {
        countdown -= 1;
        const label = dialog.querySelector("#login-countdown");
        if (label) label.textContent = countdown;
        if (countdown <= 0) { clearInterval(closeTimer); if (!abort.signal.aborted) closeModal(); }
      }, 1000);
    }
  };
  const refresh = async () => {
    const job = await api(`${accountPath(id)}/login`, { signal: abort.signal });
    if (!abort.signal.aborted) paint(job);
  };
  const schedulePoll = () => {
    clearTimeout(pollTimer);
    if (abort.signal.aborted || !["pending", "authorizing"].includes(latest?.status) || Date.now() > pollDeadline) return;
    pollTimer = setTimeout(async () => {
      try { await refresh(); } catch { /* transient; next tick or manual refresh */ }
      schedulePoll();
    }, 3000);
  };
  paint(initial);
  schedulePoll();
  dialog.querySelector('[data-action="job-refresh"]').onclick = async (
    event,
  ) => {
    const b = event.currentTarget;
    b.disabled = true;
    try {
      await refresh();
      if (!abort.signal.aborted && latest.status !== "completed") await load();
      schedulePoll();
    } catch (error) {
      if (!abort.signal.aborted) toast(error.message);
    } finally {
      b.disabled = false;
    }
  };
}
// Import a read-only ChatGPT credential for an account (sub2api export,
// Codex auth.json or an access token). Used only to read subscription usage.
function chatgptImportModal(id) {
  const account = accounts()?.find((item) => String(item.id) === String(id));
  formModal(
    `导入 ChatGPT 凭证 · ${account?.name || "所选账号"}`,
    `<div class="note">只用于读取该账号 ChatGPT 订阅的 5h / 7d 剩余额度和积分，不用于推理。支持 sub2api 导出文件、Codex <code>auth.json</code> 或 access token。凭证加密保存，不会在页面或接口中返回；refresh token 不会保存，access token 过期后请重新导入。${account?.quota?.chatgpt?.email ? `<br>必须是该 Kilo 账号绑定的 ChatGPT：<strong>${esc(account.quota.chatgpt.email)}</strong>` : ""}</div><label>选择文件<input type="file" name="file" accept=".json,.txt,application/json,text/plain"></label><label>或粘贴凭证内容<textarea name="data" rows="6" spellcheck="false" autocomplete="off" placeholder="粘贴 JSON 或 access token；不会输出到日志"></textarea></label>`,
    "导入并查询额度",
    async (form, signal) => {
      let source = form.elements.data.value;
      if (form.elements.file.files[0]) source = await form.elements.file.files[0].text();
      if (!source.trim()) throw new Error("请选择文件或粘贴凭证内容。");
      let data = source.trim();
      if (/^[[{]/.test(data)) { try { data = JSON.parse(data); } catch { throw new Error("JSON 格式无效。"); } }
      await api(`${accountPath(id)}/chatgpt`, { method: "POST", body: { data }, signal });
      if (signal.aborted) return;
      form.reset();
      closeModal();
      toast("ChatGPT 凭证已导入");
      await load();
    },
  );
}
function importModal(type) {
  const isAccount = type === "account";
  formModal(
    isAccount ? "导入 Kilo Key" : "批量导入代理",
    `${isAccount ? '<label>选择文件（auth.json 或每行一个 Key）<input type="file" name="file" accept=".json,.txt,application/json,text/plain"></label>' : ""}<label>${isAccount ? "或粘贴 Kilo API Key（每行一个），或 Kilo auth.json / JSON 数组" : "每行一个代理"}<textarea name="data" spellcheck="false" autocomplete="off" placeholder="${isAccount ? "每行一个 Kilo API Key；不会输出到日志" : "http://host:port\nsocks5h://user:pass@host:port\nhost:port:user:pass"}" ${isAccount ? "" : "required"}></textarea></label>${isAccount ? proxySelector("") : '<p class="hint">支持 http / https / socks5 / socks5h URL，或 host:port:user:pass。</p>'}<p class="hint">导入成功后将清空文件与粘贴内容。部分失败时只展示错误索引，请单独重试失败项。</p>`,
    "安全导入",
    async (form, signal) => {
      let payload;
      if (isAccount) {
        let source = form.elements.data.value;
        if (form.elements.file.files[0])
          source = await form.elements.file.files[0].text();
        if (signal.aborted) return;
        let parsed;
        const trimmed = source.trim();
        if (!trimmed) throw new Error("请粘贴 Kilo API Key 或选择文件。");
        if (/^[[{]/.test(trimmed)) {
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            throw new Error("JSON 格式无效；纯 Key 请每行一个直接粘贴。");
          }
        } else parsed = trimmed;
        payload = {
          data: parsed,
          ...(form.elements.proxyId.value
            ? { proxyId: form.elements.proxyId.value }
            : {}),
        };
      } else payload = { text: form.elements.data.value };
      const result = await api(`${isAccount ? "accounts" : "proxies"}/import`, {
        method: "POST",
        body: payload,
        signal,
      });
      if (signal.aborted) return;
      const imported = Array.isArray(result.imported)
        ? result.imported.length
        : result.imported;
      const errors = Array.isArray(result.errors) ? result.errors : [];
      if (Number(imported) > 0 || !errors.length) form.reset();
      closeModal();
      modal(
        "导入结果",
        `<p>成功导入 ${esc(text(imported))} 项，失败 ${errors.length} 项。</p>${errors.length ? `<pre>${esc(errors.map((e) => `索引 ${text(e.index)}：${text(e.message)}`).join("\n"))}</pre>` : '<p class="hint">敏感输入已清空。</p>'}`,
        button("关闭", "close"),
      );
      await load();
    },
  );
}
async function action(name, id, target) {
  const a = accounts()?.find((item) => String(item.id) === id);
  switch (name) {
    case "toggle-model": {
      if (!state.modelSelection) break;
      if (target.checked) state.modelSelection.add(id);
      else state.modelSelection.delete(id);
      const count = document.querySelector("#model-selection-count");
      if (count) count.textContent = `已选 ${state.modelSelection.size} / ${state.data.models.models.length}`;
      break;
    }
    case "select-all-models":
      state.modelSelection = new Set((state.data.models?.models ?? []).filter((model) => model.usable !== false).map((model) => model.id));
      render();
      break;
    case "clear-models":
      state.modelSelection = new Set();
      render();
      break;
    case "save-models": {
      if (!state.data.models?.models || !state.modelSelection) throw new Error("请等待模型列表加载完成");
      const allowedModels = state.data.models.models.filter((model) => state.modelSelection.has(model.id)).map((model) => model.id);
      const save = async (signal) => {
        const result = await api("settings", { method: "PATCH", body: { allowedModels }, signal });
        await load();
        return result;
      };
      if (!allowedModels.length) confirmAction("禁用全部模型", "保存空白名单后，所有账号的 Chat、Responses、压缩和模型验证都会被拒绝。确认要禁用全部模型？", save, true);
      else { await save(); toast(`已保存 ${allowedModels.length} 个启用模型，对所有账号生效`); }
      break;
    }
    case "reveal-api-key": {
      const field = document.querySelector("#business-api-key");
      if (!field) break;
      if (field.dataset.revealed === "true") {
        field.textContent = state.data.settings?.apiKeyMasked || "********";
        field.dataset.revealed = "false";
        target.textContent = "显示";
      } else {
        const result = await api("api-key");
        if (field.isConnected) { field.textContent = result.apiKey; field.dataset.revealed = "true"; target.textContent = "隐藏"; }
      }
      break;
    }
    case "copy-api-key": {
      if (!navigator.clipboard?.writeText) throw new Error("浏览器不支持安全剪贴板，请先显示密钥后手动复制");
      const result = await api("api-key");
      await navigator.clipboard.writeText(result.apiKey);
      toast("API Key 已复制");
      break;
    }
    case "close":
      closeModal();
      break;
    case "logout":
      logout();
      break;
    case "menu": {
      const sidebar = document.querySelector("#sidebar");
      setSidebar(!sidebar.classList.contains("open"));
      break;
    }
    case "refresh":
      await load();
      break;
    case "usage-page":
      state.usagePage = Math.max(1, Number(id) || 1);
      await load();
      break;
    case "all-accounts":
      await navigate("accounts");
      break;
    case "detail":
      if (a) detail(a);
      break;
    case "create": {
      if (!Array.isArray(proxies())) {
        const result = await api("proxies");
        if (!key) return;
        state.data.proxies = result;
      }
      let created;
      formModal(
        "添加 Kilo 账号",
        `<div class="note">先创建待授权账号，再通过 Kilo 设备授权连接（在 kilo.ai 页面批准）。之后在 app.kilo.ai/byok 绑定 ChatGPT 订阅。</div><label>账号名称<input name="name" required maxlength="120" placeholder="例如：研发工作账号"></label>${proxySelector("")}`,
        "创建并开始授权",
        async (form, signal) => {
          if (!created) {
            const result = await api("accounts", {
              method: "POST",
              body: {
                name: form.elements.name.value.trim(),
                ...(form.elements.proxyId.value
                  ? { proxyId: form.elements.proxyId.value }
                  : {}),
              },
              signal,
            });
            created = result.account || result;
          }
          if (created.id == null)
            throw new Error("创建响应缺少账号 ID，请刷新列表后继续授权。");
          const job = await api(`${accountPath(created.id)}/login`, {
            method: "POST",
            body: {},
            signal,
          });
          if (!signal.aborted) {
            showLoginJob(created.id, job);
            await load();
          }
        },
      );
      break;
    }
    case "edit":
      if (!a) break;
      if (!Array.isArray(proxies())) {
        state.data.proxies = await api("proxies");
        if (!key) return;
      }
      formModal(
        "编辑账号",
        `<label>账号名称<input name="name" required maxlength="120" value="${esc(a.name)}"></label>${proxySelector(a.proxyId)}<label class="check-label"><input name="enabled" type="checkbox" ${a.enabled ? "checked" : ""}>启用账号调度</label>`,
        "保存更改",
        async (form, signal) => {
          await api(accountPath(id), {
            method: "PATCH",
            body: {
              name: form.elements.name.value.trim(),
              enabled: form.elements.enabled.checked,
              ...(!form.elements.proxyId.disabled
                ? { proxyId: form.elements.proxyId.value || null }
                : {}),
            },
            signal,
          });
          if (!signal.aborted) {
            closeModal();
            toast("账号已更新");
            await load();
          }
        },
      );
      break;
    case "account-import":
      if (!Array.isArray(proxies())) {
        state.data.proxies = await api("proxies");
        if (!key) return;
      }
      importModal("account");
      break;
    case "proxy-import":
      importModal("proxy");
      break;
    case "login": {
      const job = await api(`${accountPath(id)}/login`, {
        method: "POST",
        body: {},
      });
      if (key) {
        showLoginJob(id, job);
        await load();
      }
      break;
    }
    case "chatgpt-resets": {
      const result = await api(`${accountPath(id)}/reset-credits`, { method: "POST", body: {} });
      toast(`可用重置次数：${result.resetCredits?.availableCount ?? "未知"}`);
      await load();
      break;
    }
    case "chatgpt-import": {
      chatgptImportModal(id);
      break;
    }
    case "chatgpt-remove": {
      confirmAction("移除 ChatGPT 凭证", "移除后不再显示该账号的 5h / 7d 额度和积分；不影响推理和 Kilo 授权。", async () => {
        await api(`${accountPath(id)}/chatgpt`, { method: "DELETE" });
        toast("已移除 ChatGPT 凭证");
        await load();
      });
      break;
    }
    case "quota":
    case "quota-inline": {
      const result = await api(`${accountPath(id)}/quota`, {
        method: "POST",
        body: {},
      });
      if (!key) break;
      await load();
      const current = accounts()?.find((item) => String(item.id) === id);
      if (name === "quota-inline") {
        if (current) { current.quota = result.quota; current.quotaCheckedAt = result.quota?.checkedAt; render(); }
        toast(result.quota?.errors?.length ? "额度查询完成，部分设置不可用" : "额度查询已完成");
        break;
      }
      if (current)
        detail({
          ...current,
          quota: result.quota,
          quotaCheckedAt: result.quota?.checkedAt,
        });
      toast("额度查询已完成");
      break;
    }
    case "verify":
      if (a) verificationPanel(a);
      break;
    case "open-operations":
      await navigate("usage");
      break;
    case "acknowledge":
      confirmAction("人工核实未确认操作", "只有在官方页面核实过上次操作的结果后才能继续。此操作只解除本地保护锁，不会恢复积分或重置卡，也不代表上游操作成功。", (signal) => api(`actions/${encodeURIComponent(id)}/acknowledge`, { method: "POST", body: { confirm: true }, signal }), true);
      break;
    case "start":
    case "stop":
      await mutate(`${accountPath(id)}/${name}`);
      if (key) closeModal();
      break;
    case "toggle":
      if (a) {
        await mutate(accountPath(id), { enabled: !a.enabled }, "PATCH");
        if (key) closeModal();
      }
      break;
    case "delete":
      confirmAction(
        "删除账号",
        `将删除账号「${a?.name || id}」、凭据及独立运行容器。未完成或失败的设备授权会一并取消；正在执行的推理仍会阻止删除。此操作不可撤销。`,
        (signal) => api(accountPath(id), { method: "DELETE", signal }),
        true,
      );
      break;
    case "credits": {
      if (
        typeof a?.quota?.credits?.enabled !== "boolean" ||
        a.quota.credits.supported !== true
      )
        break;
      const requestId = crypto.randomUUID();
      confirmAction(
        a.quota.credits.enabled ? "关闭 Credits" : "开启 Credits",
        a.quota.credits.enabled
          ? "关闭后不再允许使用 Credits 补充调用。此操作将更改账号真实计费设置。"
          : "开启 Credits 可能在订阅额度用尽后消耗余额并产生真实费用。请确认你有权使用此账号的付费余额。",
        (signal) =>
          api(`${accountPath(id)}/credits`, {
            method: "PATCH",
            body: {
              enabled: !a.quota.credits.enabled,
              confirm: true,
              requestId,
            },
            signal,
          }),
        true,
      );
      break;
    }
    case "reset": {
      const requestId = crypto.randomUUID();
      confirmAction(
        "不可撤销：重置额度",
        `重置账号「${a?.name || id}」的 ChatGPT 额度将消耗 1 次真实重置权益。当前可用次数：${text(a?.quota?.chatgptUsage?.resetCredits?.availableCount)}。该操作不可撤销；服务端会先确认有可用次数再执行。`,
        (signal) =>
          api(`${accountPath(id)}/reset`, {
            method: "POST",
            body: { confirm: true, requestId },
            signal,
          }),
        true,
      );
      break;
    }
    case "proxy-test": {
      const result = await api(`proxies/${encodeURIComponent(id)}/test`, {
        method: "POST",
        body: {},
      });
      if (!key) break;
      modal(
        "代理检测结果",
        `<div>${checkView(result.check)}</div>`,
        button("关闭", "close"),
      );
      await load();
      break;
    }
    case "proxy-delete":
      confirmAction(
        "删除代理",
        "删除此出口代理可能影响绑定账号的网络连接。请先确认账号绑定情况。",
        (signal) =>
          api(`proxies/${encodeURIComponent(id)}`, {
            method: "DELETE",
            signal,
          }),
        true,
      );
      break;
  }
}
async function navigate(view) {
  if (!Object.hasOwn(views, view)) return;
  closeModal();
  state.view = view;
  state.data = {};
  if (view === "usage") state.usagePage = 1;
  state.search = "";
  state.error = "";
  shell();
  document.querySelector("#main").focus();
  await load();
}
document.addEventListener("click", async (event) => {
  const view = event.target.closest("[data-view]");
  if (view) {
    await navigate(view.dataset.view);
    return;
  }
  const target = event.target.closest("[data-action]");
  if (!target || target.disabled || target.dataset.action === "job-refresh")
    return;
  target.disabled = true;
  try {
    await action(target.dataset.action, target.dataset.id, target);
  } catch (error) {
    if (error.name !== "AbortError" && key) toast(error.message);
  } finally {
    target.disabled = false;
  }
});
document.addEventListener("change", async (event) => {
  if (event.target.id !== "usage-page-size") return;
  const size = Number(event.target.value);
  if (!USAGE_PAGE_SIZES.includes(size)) return;
  state.usagePageSize = size;
  state.usagePage = 1;
  localStorage.setItem("relay.usagePageSize", String(size));
  await load();
});
document.addEventListener("input", (event) => {
  if (event.target.id !== "search") return;
  const input = event.target;
  const position = input.selectionStart;
  state.search = input.value;
  render();
  const replacement = document.querySelector("#search");
  replacement.focus();
  replacement.setSelectionRange(position, position);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    const inside = document
      .querySelector("#sidebar")
      ?.contains(document.activeElement);
    setSidebar(false);
    if (inside) document.querySelector(".menu-toggle")?.focus();
  }
});
window.addEventListener("pagehide", () => {
  controller?.abort();
  closeModal();
});
if (key) {
  shell();
  load();
} else login();
