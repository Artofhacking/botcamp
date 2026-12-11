import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

/** A bot the person confirms by scanning. Separate from the deployment-wide webhook bot. */
export const FEISHU_CHAT_PROVIDER = "feishu";

const FEISHU_ACCOUNTS = "https://accounts.feishu.cn";
const LARK_ACCOUNTS = "https://accounts.larksuite.com";
const FEISHU_OPEN = "https://open.feishu.cn";
const LARK_OPEN = "https://open.larksuite.com";
const REGISTRATION_PATH = "/oauth/v1/app/registration";
const ADDONS = {
  scopes: {
    tenant: ["im:message", "im:message:send_as_bot", "im:message.p2p_msg:readonly"],
  },
  events: { items: { tenant: ["im.message.receive_v1", "im.message.recalled_v1"] } },
};

export class FeishuProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeishuProtocolError";
  }
}

export interface FeishuLogin {
  kind: "feishu";
  deviceCode: string;
  domain: typeof FEISHU_ACCOUNTS | typeof LARK_ACCOUNTS;
  intervalMs: number;
  notBefore: number;
  switched?: boolean;
}

export interface FeishuSession {
  kind: "feishu";
  appId: string;
  appSecret: string;
  openBase: typeof FEISHU_OPEN | typeof LARK_OPEN;
  botOpenId: string;
  userOpenId: string;
  /** True when linked via existing app credentials; personal DMs stay locked until a code is redeemed. */
  requireLinkCode?: boolean;
}

export interface FeishuInbound {
  handle: string;
  from: string;
  text: string;
  chatType: "p2p" | "group";
  chatId: string;
  mentionsBot: boolean;
  senderIsBot: boolean;
}

export type FeishuReceiveIdType = "open_id" | "chat_id";

export type FeishuPoll =
  | { kind: "wait"; login: FeishuLogin }
  | { kind: "expired" }
  | { kind: "confirmed"; session: FeishuSession };

export interface FeishuClient {
  /** appName is the suggested name for the new Feishu app. */
  begin(appName?: string): Promise<{ login: FeishuLogin; image: string; expiresInMs: number }>;
  poll(login: FeishuLogin): Promise<FeishuPoll>;
  /** Validates existing app credentials, auto-detecting Feishu vs Lark, and resolves the bot open_id. */
  verify(appId: string, appSecret: string): Promise<FeishuSession>;
  sendText(
    session: FeishuSession,
    peerId: string,
    text: string,
    receiveIdType?: FeishuReceiveIdType,
  ): Promise<string>;
  /** Takes back a message this app sent. */
  recall(session: FeishuSession, messageId: string): Promise<void>;
  /** Best-effort group chat name lookup; returns null when unavailable or lacking scope. */
  chatName?(session: FeishuSession, chatId: string): Promise<string | null>;
  /** Best-effort sender display name lookup; returns null when unavailable or lacking scope. */
  userName?(session: FeishuSession, openId: string): Promise<string | null>;
  listen(
    session: FeishuSession,
    signal: AbortSignal,
    onMessage: (message: FeishuInbound) => Promise<void>,
    onRecall?: (messageId: string) => Promise<void>,
  ): Promise<void>;
}

/** A message its sender took back. Admins removing it are not the person changing their mind. */
export function readFeishuRecall(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const event = data as { message_id?: unknown; recall_type?: unknown };
  if (typeof event.message_id !== "string" || !event.message_id) return null;
  if (event.recall_type !== undefined && event.recall_type !== "message_owner") return null;
  return event.message_id;
}

/** Direct or group message. Self-messages and direct messages from other people are ignored. */
export function readFeishuMessage(
  data: unknown,
  boundUser: string,
  botOpenId: string,
): FeishuInbound | null {
  if (!data || typeof data !== "object") return null;
  const event = data as {
    sender?: { sender_type?: string; sender_id?: { open_id?: string } };
    message?: {
      message_id?: string;
      chat_id?: string;
      chat_type?: string;
      message_type?: string;
      content?: string;
      mentions?: { key?: string; name?: string; id?: { open_id?: string } }[];
    };
  };
  const message = event.message;
  const from = event.sender?.sender_id?.open_id ?? "";
  if (!message?.message_id || !from) return null;
  if (botOpenId && from === botOpenId) return null;
  const senderIsBot = event.sender?.sender_type === "bot";
  const chatType = message.chat_type;
  if (chatType !== "p2p" && chatType !== "group") return null;
  if (chatType === "p2p") {
    if (senderIsBot) return null;
    if (boundUser && from !== boundUser) return null;
  } else if (!message.chat_id) {
    return null;
  }
  const mentions = message.mentions ?? [];
  const text = messageText(message.message_type ?? "", message.content ?? "", mentions);
  if (!text) return null;
  const mentionsBot =
    chatType === "p2p" ||
    Boolean(botOpenId && mentions.some((mention) => mention.id?.open_id === botOpenId));
  return {
    handle: message.message_id,
    from,
    text,
    chatType,
    chatId: message.chat_id ?? "",
    mentionsBot,
    senderIsBot,
  };
}

/** Direct text only. Rooms, the bot's own copies, and other people's chats are ignored. */
export function readFeishuDirectMessage(
  data: unknown,
  boundUser: string,
  botOpenId: string,
): { handle: string; from: string; text: string } | null {
  const message = readFeishuMessage(data, boundUser, botOpenId);
  if (message?.chatType !== "p2p") return null;
  return { handle: message.handle, from: message.from, text: message.text };
}

const METADATA_CACHE_TTL_MS = 10 * 60_000;
const METADATA_CACHE_LIMIT = 500;

export function createFeishuClient(fetchImpl: typeof fetch = fetch): FeishuClient {
  const tokens = new Map<string, { token: string; until: number }>();
  const chatNames = new Map<string, { value: string | null; until: number }>();
  const userNames = new Map<string, { value: string | null; until: number }>();
  return {
    begin: (appName) => begin(fetchImpl, appName),
    poll: (login) => poll(fetchImpl, login, tokens),
    verify: (appId, appSecret) => verify(fetchImpl, tokens, appId, appSecret),
    sendText: (session, peerId, text, receiveIdType) =>
      sendText(fetchImpl, tokens, session, peerId, text, receiveIdType),
    recall: (session, messageId) => recall(fetchImpl, tokens, session, messageId),
    chatName: (session, chatId) => lookupChatName(fetchImpl, tokens, chatNames, session, chatId),
    userName: (session, openId) => lookupUserName(fetchImpl, tokens, userNames, session, openId),
    listen: (session, signal, onMessage, onRecall) =>
      listen(fetchImpl, tokens, session, signal, onMessage, onRecall),
  };
}

async function begin(
  fetchImpl: typeof fetch,
  appName?: string,
): Promise<{ login: FeishuLogin; image: string; expiresInMs: number }> {
  const payload = await postForm(fetchImpl, `${FEISHU_ACCOUNTS}${REGISTRATION_PATH}`, {
    action: "begin",
    archetype: "PersonalAgent",
    auth_method: "client_secret",
    request_user_info: "open_id",
  });
  const deviceCode = field(payload, "device_code");
  const userCode = field(payload, "user_code");
  const complete = field(payload, "verification_uri_complete");
  const page =
    feishuPage(complete) ??
    (userCode
      ? feishuPage(`${FEISHU_OPEN}/page/cli?user_code=${encodeURIComponent(userCode)}`)
      : null);
  if (!deviceCode || !page) throw new FeishuProtocolError("Feishu did not return a code");
  const image = registrationPage(page, appName);
  const expiresIn = positiveInt(fieldNumber(payload, "expires_in"), 600);
  return {
    login: {
      kind: "feishu",
      deviceCode,
      domain: FEISHU_ACCOUNTS,
      intervalMs: positiveInt(fieldNumber(payload, "interval"), 5) * 1000,
      notBefore: 0,
    },
    image,
    expiresInMs: expiresIn * 1000,
  };
}

async function poll(
  fetchImpl: typeof fetch,
  login: FeishuLogin,
  tokens: Map<string, { token: string; until: number }>,
): Promise<FeishuPoll> {
  if (login.notBefore > Date.now()) return { kind: "wait", login };
  const payload = await postForm(fetchImpl, `${login.domain}${REGISTRATION_PATH}`, {
    action: "poll",
    device_code: login.deviceCode,
  });
  const user = userInfo(payload);
  if (user.tenantBrand === "lark" && login.domain === FEISHU_ACCOUNTS && !login.switched) {
    return poll(
      fetchImpl,
      { ...login, domain: LARK_ACCOUNTS, switched: true, notBefore: 0 },
      tokens,
    );
  }
  const appId = field(payload, "client_id");
  const appSecret = field(payload, "client_secret");
  if (appId && appSecret) {
    const openBase = user.tenantBrand === "lark" ? LARK_OPEN : FEISHU_OPEN;
    let botOpenId = "";
    try {
      botOpenId = await botOpenIdFor(fetchImpl, tokens, openBase, appId, appSecret);
    } catch {
      botOpenId = "";
    }
    return {
      kind: "confirmed",
      session: {
        kind: "feishu",
        appId,
        appSecret,
        openBase,
        botOpenId,
        userOpenId: user.openId,
      },
    };
  }
  const error = field(payload, "error");
  if (error === "access_denied" || error === "expired_token" || error === "invalid_grant") {
    return { kind: "expired" };
  }
  if (error && error !== "authorization_pending" && error !== "slow_down") {
    throw new FeishuProtocolError("Feishu did not finish linking");
  }
  const intervalMs = login.intervalMs + (error === "slow_down" ? 5_000 : 0);
  return {
    kind: "wait",
    login: { ...login, intervalMs, notBefore: Date.now() + intervalMs },
  };
}

async function verify(
  fetchImpl: typeof fetch,
  tokens: Map<string, { token: string; until: number }>,
  appId: string,
  appSecret: string,
): Promise<FeishuSession> {
  const cleanId = appId.trim();
  const cleanSecret = appSecret.trim();
  if (!/^cli_[0-9a-f]{16}$/i.test(cleanId) || !cleanSecret) {
    throw new FeishuProtocolError("Feishu app credentials are not usable");
  }
  let openBase: typeof FEISHU_OPEN | typeof LARK_OPEN | null = null;
  for (const candidate of [FEISHU_OPEN, LARK_OPEN] as const) {
    try {
      await tenantToken(fetchImpl, tokens, candidate, cleanId, cleanSecret);
      openBase = candidate;
      break;
    } catch {
      // Try the international endpoint when the mainland endpoint rejects the app.
    }
  }
  if (!openBase) throw new FeishuProtocolError("Feishu did not accept the app credentials");
  let botOpenId = "";
  try {
    botOpenId = await botOpenIdFor(fetchImpl, tokens, openBase, cleanId, cleanSecret);
  } catch {
    botOpenId = "";
  }
  return {
    kind: "feishu",
    appId: cleanId,
    appSecret: cleanSecret,
    openBase,
    botOpenId,
    userOpenId: "",
    requireLinkCode: true,
  };
}

async function sendText(
  fetchImpl: typeof fetch,
  tokens: Map<string, { token: string; until: number }>,
  session: FeishuSession,
  peerId: string,
  text: string,
  receiveIdType: FeishuReceiveIdType = "open_id",
): Promise<string> {
  const token = await tenantToken(
    fetchImpl,
    tokens,
    session.openBase,
    session.appId,
    session.appSecret,
  );
  const payload = await postJson(
    fetchImpl,
    `${session.openBase}/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`,
    { receive_id: peerId, msg_type: "text", content: JSON.stringify({ text }) },
    token,
  );
  const code = fieldNumber(payload, "code");
  const messageId = nestedString(payload, "data", "message_id");
  if (code !== 0 || !messageId) throw new FeishuProtocolError("Feishu did not accept the message");
  return messageId;
}

async function lookupChatName(
  fetchImpl: typeof fetch,
  tokens: Map<string, { token: string; until: number }>,
  cache: Map<string, { value: string | null; until: number }>,
  session: FeishuSession,
  chatId: string,
): Promise<string | null> {
  const key = `${session.openBase}:${session.appId}:${chatId}`;
  const cached = cache.get(key);
  if (cached && cached.until > Date.now()) return cached.value;
  let name: string | null = null;
  try {
    const token = await tenantToken(
      fetchImpl,
      tokens,
      session.openBase,
      session.appId,
      session.appSecret,
    );
    const payload = await getJson(
      fetchImpl,
      `${session.openBase}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`,
      token,
    );
    if (fieldNumber(payload, "code") === 0) {
      name = nestedString(payload, "data", "name") || null;
    }
  } catch {
    name = null;
  }
  cacheMetadata(cache, key, name);
  return name;
}

async function lookupUserName(
  fetchImpl: typeof fetch,
  tokens: Map<string, { token: string; until: number }>,
  cache: Map<string, { value: string | null; until: number }>,
  session: FeishuSession,
  openId: string,
): Promise<string | null> {
  const key = `${session.openBase}:${session.appId}:${openId}`;
  const cached = cache.get(key);
  if (cached && cached.until > Date.now()) return cached.value;
  let name: string | null = null;
  try {
    const token = await tenantToken(
      fetchImpl,
      tokens,
      session.openBase,
      session.appId,
      session.appSecret,
    );
    const payload = await getJson(
      fetchImpl,
      `${session.openBase}/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`,
      token,
    );
    if (fieldNumber(payload, "code") === 0) {
      const data = payload.data;
      const user = data && typeof data === "object" ? (data as Record<string, unknown>).user : null;
      const raw = user && typeof user === "object" ? (user as Record<string, unknown>).name : null;
      name = typeof raw === "string" && raw.trim() ? raw.trim() : null;
    }
  } catch {
    name = null;
  }
  cacheMetadata(cache, key, name);
  return name;
}

function cacheMetadata(
  cache: Map<string, { value: string | null; until: number }>,
  key: string,
  value: string | null,
) {
  if (cache.size >= METADATA_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, until: Date.now() + METADATA_CACHE_TTL_MS });
}

async function recall(
  fetchImpl: typeof fetch,
  tokens: Map<string, { token: string; until: number }>,
  session: FeishuSession,
  messageId: string,
): Promise<void> {
  const token = await tenantToken(
    fetchImpl,
    tokens,
    session.openBase,
    session.appId,
    session.appSecret,
  );
  const response = await fetchImpl(
    `${session.openBase}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
    {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    },
  );
  const payload = await readJson(response);
  if (fieldNumber(payload, "code") !== 0) {
    throw new FeishuProtocolError("Feishu did not take the message back");
  }
}

async function listen(
  fetchImpl: typeof fetch,
  tokens: Map<string, { token: string; until: number }>,
  session: FeishuSession,
  signal: AbortSignal,
  onMessage: (message: FeishuInbound) => Promise<void>,
  onRecall?: (messageId: string) => Promise<void>,
): Promise<void> {
  if (signal.aborted) return;
  if (!/^cli_[0-9a-f]{16}$/i.test(session.appId)) {
    throw new FeishuProtocolError("Feishu app id is not usable");
  }
  let botOpenId = session.botOpenId;
  if (!botOpenId) {
    try {
      botOpenId = await botOpenIdFor(
        fetchImpl,
        tokens,
        session.openBase,
        session.appId,
        session.appSecret,
      );
    } catch {
      botOpenId = "";
    }
  }
  if (signal.aborted) return;
  const sdk = await import("@larksuiteoapi/node-sdk");
  let finish: ((error?: Error) => void) | undefined;
  const ws = new sdk.WSClient({
    appId: session.appId,
    appSecret: session.appSecret,
    domain: session.openBase,
    loggerLevel: sdk.LoggerLevel.error,
    autoReconnect: true,
    source: "botcamp",
    onError(error: Error) {
      finish?.(error);
    },
  });
  const dispatcher = new sdk.EventDispatcher({}).register({
    "im.message.receive_v1": (data) => {
      const message = readFeishuMessage(data, session.userOpenId, botOpenId);
      if (!message) return;
      void onMessage(message).catch(() => undefined);
    },
    "im.message.recalled_v1": (data) => {
      const messageId = readFeishuRecall(data);
      if (!messageId || !onRecall) return;
      void onRecall(messageId).catch(() => undefined);
    },
  });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      finish = undefined;
      signal.removeEventListener("abort", onAbort);
      ws.close({ force: true });
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => done();
    finish = done;
    if (signal.aborted) {
      done();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    void ws
      .start({ eventDispatcher: dispatcher })
      .then(() => {
        if (ws.getConnectionStatus().state === "failed") {
          done(new FeishuProtocolError("Feishu connection failed"));
        }
      })
      .catch((error: unknown) => {
        done(error instanceof Error ? error : new FeishuProtocolError("Feishu connection failed"));
      });
  });
}

function registrationPage(page: string, appName?: string): string {
  const url = new URL(page);
  url.searchParams.set("from", "sdk");
  url.searchParams.set("source", "node-sdk/botcamp");
  url.searchParams.set("tp", "sdk");
  url.searchParams.set("name", appLabel(appName));
  url.searchParams.set("addons", encodeAddons(ADDONS));
  const image = feishuPage(url.toString());
  if (!image) throw new FeishuProtocolError("Feishu did not return a code");
  return image;
}

/** The bot's name, so each linked bot shows up in Feishu under its own name. */
function appLabel(name: string | undefined): string {
  const clean = (name ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return clean ? [...clean].slice(0, 32).join("") : "BotCamp";
}

function encodeAddons(addons: unknown): string {
  return gzipSync(Buffer.from(JSON.stringify(addons), "utf8"))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Test helper: the confirm page decodes this query value. */
export function decodeFeishuAddons(encoded: string): unknown {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  return JSON.parse(gunzipSync(Buffer.from(padded + pad, "base64")).toString("utf8"));
}

async function botOpenIdFor(
  fetchImpl: typeof fetch,
  tokens: Map<string, { token: string; until: number }>,
  openBase: string,
  appId: string,
  appSecret: string,
): Promise<string> {
  const token = await tenantToken(fetchImpl, tokens, openBase, appId, appSecret);
  const payload = await getJson(fetchImpl, `${openBase}/open-apis/bot/v3/info`, token);
  if (fieldNumber(payload, "code") !== 0) return "";
  return nestedString(payload, "bot", "open_id");
}

async function tenantToken(
  fetchImpl: typeof fetch,
  tokens: Map<string, { token: string; until: number }>,
  openBase: string,
  appId: string,
  appSecret: string,
): Promise<string> {
  const secretTag = createHash("sha256").update(appSecret).digest("hex").slice(0, 16);
  const cacheKey = `${openBase}:${appId}:${secretTag}`;
  const cached = tokens.get(cacheKey);
  if (cached && cached.until > Date.now()) return cached.token;
  const payload = await postJson(
    fetchImpl,
    `${openBase}/open-apis/auth/v3/tenant_access_token/internal`,
    { app_id: appId, app_secret: appSecret },
  );
  const token = field(payload, "tenant_access_token");
  if (fieldNumber(payload, "code") !== 0 || !token) {
    throw new FeishuProtocolError("Feishu did not grant access");
  }
  const expire = positiveInt(fieldNumber(payload, "expire"), 120);
  tokens.set(cacheKey, { token, until: Date.now() + Math.max(expire - 60, 30) * 1000 });
  return token;
}

function userInfo(payload: Record<string, unknown>): { openId: string; tenantBrand: string } {
  const body = registrationBody(payload);
  const raw = body.user_info ?? payload.user_info;
  if (!raw || typeof raw !== "object") return { openId: "", tenantBrand: "" };
  const info = raw as Record<string, unknown>;
  return {
    openId: typeof info.open_id === "string" ? info.open_id : "",
    tenantBrand: typeof info.tenant_brand === "string" ? info.tenant_brand : "",
  };
}

function messageText(
  type: string,
  content: string,
  mentions: { key?: string; name?: string }[],
): string {
  const replaceMentions = (value: string) => {
    let next = value;
    for (const mention of mentions) {
      if (mention.key) next = next.replaceAll(mention.key, `@${mention.name ?? ""}`);
    }
    return next.trim();
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return "";
  }
  if (!parsed || typeof parsed !== "object") return "";
  const record = parsed as Record<string, unknown>;
  if (type === "text" && typeof record.text === "string") return replaceMentions(record.text);
  if (type !== "post") return "";
  const posts = (record.post ?? record) as Record<string, unknown>;
  const post = Array.isArray(posts.content)
    ? posts
    : ((posts.zh_cn ?? posts.en_us ?? Object.values(posts)[0]) as
        | Record<string, unknown>
        | undefined);
  if (!post || typeof post !== "object") return "";
  const rich = post as {
    title?: string;
    content?: { tag?: string; text?: string; href?: string; user_name?: string }[][];
  };
  const lines = (rich.content ?? []).map((row) =>
    row
      .map((item) =>
        item.tag === "a"
          ? `${item.text ?? ""}${item.href ? ` (${item.href})` : ""}`
          : item.tag === "at"
            ? `@${item.user_name ?? ""}`
            : (item.text ?? ""),
      )
      .join(""),
  );
  return replaceMentions([rich.title, ...lines].filter(Boolean).join("\n"));
}

async function postForm(
  fetchImpl: typeof fetch,
  url: string,
  fields: Record<string, string>,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(15_000),
  });
  return readJson(response);
}

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  body: unknown,
  token?: string,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return readJson(response);
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  return readJson(response);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (text.length > 1_000_000) throw new FeishuProtocolError("Feishu response was too large");
  try {
    const payload = JSON.parse(text) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new FeishuProtocolError("Feishu response was not usable");
    }
    return payload as Record<string, unknown>;
  } catch (error) {
    if (error instanceof FeishuProtocolError) throw error;
    throw new FeishuProtocolError("Feishu response was not usable");
  }
}

function registrationBody(payload: Record<string, unknown>): Record<string, unknown> {
  const nested = payload.data;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const record = nested as Record<string, unknown>;
    if (record.device_code || record.client_id || record.error || record.user_info) return record;
  }
  return payload;
}

function field(payload: Record<string, unknown>, key: string): string {
  const body = registrationBody(payload);
  const value = body[key] ?? payload[key];
  return typeof value === "string" ? value : "";
}

function fieldNumber(payload: Record<string, unknown>, key: string): number {
  const body = registrationBody(payload);
  const value = body[key] ?? payload[key];
  return typeof value === "number" ? value : 0;
}

function nestedString(payload: Record<string, unknown>, parent: string, key: string): string {
  const value = payload[parent];
  if (!value || typeof value !== "object") return "";
  const child = (value as Record<string, unknown>)[key];
  return typeof child === "string" ? child : "";
}

function positiveInt(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function feishuPage(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (
      host !== "feishu.cn" &&
      !host.endsWith(".feishu.cn") &&
      host !== "larksuite.com" &&
      !host.endsWith(".larksuite.com")
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}
