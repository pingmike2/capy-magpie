// Clerk 登录（纯 HTTP，不需要浏览器）：邮箱 + 密码 → `__client` cookie。
//
// 流程（Clerk FAPI v1，2026-12 实测）：
//   1. GET  /v1/client                                  → Set-Cookie: __client=…（匿名）
//   2. POST /v1/client/sign_ins   identifier=<email>    → sign_in_attempt（需 form-urlencoded）
//   3. POST /v1/client/sign_ins/{id}/attempt_first_factor  strategy=password&password=…  → status=complete
//   4. GET  /v1/client            带 cookie            → response.sessions 里有 status=active
//
// 踩过的坑：identifier 必须走 application/x-www-form-urlencoded；JSON 会得到 200 但
// status 仍是 needs_identifier（参数被静默丢弃）。`_clerk_api_version` 不能带在
// sign_ins 上（422 form_param_unknown）。

export const CLERK = {
  base: "https://clerk.capy.ai",
  apiVersion: "2026-08-20",
  jsVersion: "6.43.0",
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
};

const clerkHeaders = (extra = {}) => ({
  origin: "https://capy.ai",
  referer: "https://capy.ai/",
  accept: "application/json",
  "user-agent": CLERK.userAgent,
  ...extra,
});

function cookieFromResponse(res) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
  for (const raw of list) {
    const m = /(?:^|[,\s])__client=([^;]+)/.exec(raw || "");
    if (m && m[1] && m[1] !== "null") return m[1];
  }
  return "";
}

function clerkError(body) {
  try {
    const j = JSON.parse(body);
    const first = Array.isArray(j?.errors) ? j.errors[0] : null;
    return first?.long_message || first?.message || "";
  } catch {
    return "";
  }
}

/** 匿名拿一个 `__client`（未登录也会下发，仅用于走登录流程）。 */
export async function anonymousClient({ fetchFn = fetch, signal } = {}) {
  const res = await fetchFn(
    `${CLERK.base}/v1/client?_clerk_api_version=${CLERK.apiVersion}&_clerk_js_version=${CLERK.jsVersion}`,
    { headers: clerkHeaders(), signal },
  );
  const cookie = cookieFromResponse(res);
  if (!cookie) throw new Error(`Clerk 没有下发 __client（HTTP ${res.status}）`);
  return cookie;
}

/** 读当前 cookie 下有没有活跃会话；顺带返回 session id。 */
export async function activeSession(cookie, { fetchFn = fetch, signal } = {}) {
  const res = await fetchFn(
    `${CLERK.base}/v1/client?_clerk_api_version=${CLERK.apiVersion}&_clerk_js_version=${CLERK.jsVersion}`,
    { headers: clerkHeaders({ cookie: `__client=${cookie}` }), signal },
  );
  if (!res.ok) throw new Error(`Clerk 会话查询失败（HTTP ${res.status}）`);
  const j = await res.json();
  const sessions = j?.response?.sessions || [];
  const active = sessions.find((s) => s?.status === "active" && s?.id);
  if (!active) return "";
  return String(active.id);
}

/** 邮箱 + 密码登录，返回 `__client` cookie 值。 */
export async function loginWithPassword(email, password, { fetchFn = fetch, signal } = {}) {
  const fresh = await anonymousClient({ fetchFn, signal });
  const cookieJar = { value: fresh };
  const put = (res) => {
    const c = cookieFromResponse(res);
    if (c) { cookieJar.value = c; return true; }
    return false;
  };
  const urlencoded = (obj) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(obj)) p.set(k, String(v));
    return p;
  };

  // step 2：identifier
  let res = await fetchFn(`${CLERK.base}/v1/client/sign_ins?_clerk_js_version=${CLERK.jsVersion}`, {
    method: "POST",
    headers: clerkHeaders({ cookie: `__client=${cookieJar.value}`, "content-type": "application/x-www-form-urlencoded" }),
    body: urlencoded({ identifier: email }),
    signal,
  });
  let body = await res.text();
  put(res);
  if (!res.ok) throw new Error(`Clerk 提交邮箱失败（HTTP ${res.status}${clerkError(body) ? "：" + clerkError(body) : ""}）`);
  let parsed = JSON.parse(body);
  let attempt = parsed?.response || parsed?.client?.sign_in;
  if (!attempt?.id) throw new Error("Clerk 没有返回 sign_in 尝试");
  const firstFactors = (attempt.supported_first_factors || []).map((f) => f?.strategy);
  if (attempt.status === "needs_identifier") throw new Error("Clerk 不认这个邮箱（或该账号没开密码登录）");
  if (firstFactors.length && !firstFactors.includes("password")) {
    throw new Error(`这个账号没开密码登录，可用方式：${firstFactors.join(", ")}`);
  }

  // step 3：password
  res = await fetchFn(
    `${CLERK.base}/v1/client/sign_ins/${encodeURIComponent(attempt.id)}/attempt_first_factor?_clerk_js_version=${CLERK.jsVersion}`,
    {
      method: "POST",
      headers: clerkHeaders({ cookie: `__client=${cookieJar.value}`, "content-type": "application/x-www-form-urlencoded" }),
      body: urlencoded({ strategy: "password", password }),
      signal,
    },
  );
  body = await res.text();
  put(res);
  if (!res.ok) throw new Error(`密码登录失败（HTTP ${res.status}${clerkError(body) ? "：" + clerkError(body) : ""}）`);
  parsed = JSON.parse(body);
  attempt = parsed?.response || parsed?.client?.sign_in;
  if (attempt?.status !== "complete") {
    const need = (attempt?.supported_second_factors || []).map((f) => f?.strategy).join(", ");
    throw new Error(`登录没完成（status=${attempt?.status || "?"}${need ? "，需要二次验证：" + need : ""}）`);
  }

  // step 4：确认 cookie 带着活跃会话
  const sid = await activeSession(cookieJar.value, { fetchFn, signal });
  if (!sid) throw new Error("登录看起来成功，但 cookie 里没有活跃会话");
  return cookieJar.value;
}

/** 输入可能是 cookie 本身、`__client=…`、`邮箱:密码`，可在末尾用 `|` 追加出口代理。 */
export function parseCredential(raw) {
  let text = String(raw ?? "").trim().replace(/^["']|["']$/g, "")
  let proxy = ""
  const bar = text.indexOf("|")
  if (bar >= 0) {
    proxy = text.slice(bar + 1).trim()
    text = text.slice(0, bar).trim()
  }
  if (!text) return { kind: "empty", proxy }
  if (text.includes("__client=")) {
    const m = /__client=([^;\s]+)/.exec(text);
    if (m) return { kind: "cookie", cookie: m[1], proxy };
  }
  if (text.startsWith("eyJ") && text.split(".").length === 3) return { kind: "cookie", cookie: text, proxy };
  const i = text.indexOf(":");
  if (i > 0 && text.slice(0, i).includes("@")) {
    return { kind: "password", email: text.slice(0, i).trim(), password: text.slice(i + 1), proxy };
  }
  return { kind: "cookie", cookie: text, proxy };
}
