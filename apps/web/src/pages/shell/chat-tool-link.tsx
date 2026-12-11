import {
  credentialLinkableChatApps,
  linkableChatApps,
  linkableChatAppsFor,
  messagingProviderName,
} from "@botcamp/core";
import {
  Button,
  buttonVariants,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
} from "@botcamp/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronLeft } from "lucide-react";
import QRCode from "qrcode";
import type { FormEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { rpc } from "../../lib/rpc";
import { errorText } from "../../lib/user-error";

type ChatToolRow = { provider: string; address: string; botId: string; dmLinked?: boolean };

function mergeLink(current: ChatToolRow[] | null, link: ChatToolRow): ChatToolRow[] {
  const rest = (current ?? []).filter((row) => row.provider !== link.provider);
  return [...rest, link];
}
type ChatToolPoll =
  | { status: "wait" | "scanned" | "need_pin" | "expired" | "already_linked" }
  | { status: "linked"; link: ChatToolRow };

/** A real picture can be shown directly. A login URL is drawn as a code instead. */
function chatToolPicture(image: string): string | null {
  const value = image.trim();
  if (value.startsWith("data:image/")) return value;
  if (value.length > 32 && /^[A-Za-z0-9+/=\r\n]+$/.test(value)) {
    return `data:image/png;base64,${value.replace(/\s/g, "")}`;
  }
  return null;
}

async function chatToolCodeSrc(image: string): Promise<string | null> {
  const picture = chatToolPicture(image);
  if (picture) return picture;
  const text = image.trim();
  if (!text) return null;
  const svg = await QRCode.toString(text, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function isTransportError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String(error.name) : "";
  if (name === "AbortError" || name === "TimeoutError") return true;
  const code = "code" in error ? String(error.code) : "";
  return code === "TIMEOUT" || code === "BAD_GATEWAY" || code === "GATEWAY_TIMEOUT";
}

/** QR link for a bot. The primary bot also offers WeChat; every bot can link its own Feishu. */
export function ChatToolLink({ botId, isPrimary }: { botId: string; isPrimary?: boolean }) {
  const apps = linkableChatAppsFor(Boolean(isPrimary));
  const { t } = useLingui();
  const [rows, setRows] = useState<ChatToolRow[] | null>(null);
  const [image, setImage] = useState<string | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [loginId, setLoginId] = useState<string | null>(null);
  const [needPin, setNeedPin] = useState(false);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<"choose" | "code" | "credentials" | "dm_code">("choose");
  const [provider, setProvider] = useState("");
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [dmCode, setDmCode] = useState<string | null>(null);
  const copy = useRef({ expired: "", already: "" });
  copy.current = { expired: t`The code expired`, already: t`Already linked` };

  useEffect(() => {
    let stop = false;
    void rpc.messaging.chatTools
      .list({ botId })
      .then((links) => {
        if (!stop) setRows(links);
      })
      .catch((err: unknown) => {
        if (!stop) setError(errorText(err));
      });
    return () => {
      stop = true;
    };
  }, [botId]);

  useEffect(() => {
    if (!image) {
      setSrc(null);
      return;
    }
    let stop = false;
    void chatToolCodeSrc(image).then((next) => {
      if (!stop) setSrc(next);
    });
    return () => {
      stop = true;
    };
  }, [image]);

  useEffect(() => {
    if (!open || !loginId || needPin) return;
    const controller = new AbortController();
    const current = loginId;
    const applyPoll = (result: ChatToolPoll): boolean => {
      if (result.status === "need_pin") {
        setNeedPin(true);
        return true;
      }
      if (result.status === "linked") {
        setRows((current) => mergeLink(current, result.link));
        setLoginId(null);
        setImage(null);
        setNeedPin(false);
        setStep("choose");
        setOpen(false);
        return true;
      }
      if (result.status === "expired" || result.status === "already_linked") {
        setLoginId(null);
        setImage(null);
        setNeedPin(false);
        setError(result.status === "expired" ? copy.current.expired : copy.current.already);
        return true;
      }
      return false;
    };
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const result = await rpc.messaging.chatTools.poll({ loginId: current });
          if (controller.signal.aborted) return;
          if (applyPoll(result)) return;
        } catch (err) {
          if (controller.signal.aborted) return;
          if (!isTransportError(err)) {
            setError(errorText(err));
            return;
          }
        }
        await sleep(1000, controller.signal);
      }
    })();
    return () => controller.abort();
  }, [open, loginId, needPin]);

  const linked = rows ?? [];
  const remaining = apps.filter((id) => !linked.some((row) => row.provider === id));
  // An app only the main bot can link stays listed, disabled, so every bot shows the same choices.
  const listed = linkableChatApps().filter((id) => remaining.includes(id) || !apps.includes(id));

  async function choose(id: string) {
    setBusy(true);
    setError(null);
    setProvider(id);
    setStep("code");
    try {
      const started = await rpc.messaging.chatTools.start({ botId, provider: id });
      setImage(started.image);
      setUrl(started.url ?? null);
      setLoginId(started.loginId);
      setNeedPin(false);
      setPin("");
    } catch (err) {
      setStep("choose");
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function back() {
    setLoginId(null);
    setImage(null);
    setUrl(null);
    setNeedPin(false);
    setPin("");
    setAppId("");
    setAppSecret("");
    setDmCode(null);
    setError(null);
    setStep("choose");
  }

  function openCredentials() {
    setLoginId(null);
    setImage(null);
    setUrl(null);
    setNeedPin(false);
    setPin("");
    setError(null);
    setStep("credentials");
  }

  async function submitCredentials(event: FormEvent) {
    event.preventDefault();
    const id = appId.trim();
    const secret = appSecret.trim();
    if (!provider || !id || !secret) return;
    setBusy(true);
    setError(null);
    try {
      const result = await rpc.messaging.chatTools.connect({
        botId,
        provider,
        appId: id,
        appSecret: secret,
      });
      setRows((current) => mergeLink(current, result.link));
      setAppId("");
      setAppSecret("");
      if (result.linkCode) {
        setDmCode(result.linkCode);
        setStep("dm_code");
      } else {
        setStep("choose");
        setOpen(false);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function showDmCode(id: string) {
    setBusy(true);
    setError(null);
    try {
      const issued = await rpc.messaging.chatTools.linkCode({ botId, provider: id });
      setProvider(id);
      setDmCode(issued.code);
      setStep("dm_code");
      setOpen(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitPin(event: FormEvent) {
    event.preventDefault();
    if (!loginId || !/^\d{1,8}$/.test(pin)) return;
    setBusy(true);
    setError(null);
    try {
      const result = await rpc.messaging.chatTools.poll({ loginId, pin });
      if (result.status === "need_pin") return;
      if (result.status === "linked") {
        setRows((current) => mergeLink(current, result.link));
        setLoginId(null);
        setImage(null);
        setNeedPin(false);
        setStep("choose");
        setOpen(false);
        return;
      }
      if (result.status === "expired" || result.status === "already_linked") {
        setLoginId(null);
        setImage(null);
        setNeedPin(false);
        setError(result.status === "expired" ? copy.current.expired : copy.current.already);
        return;
      }
      setNeedPin(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      setPin("");
    }
  }

  async function unlink(provider: string) {
    setBusy(true);
    setError(null);
    try {
      await rpc.messaging.chatTools.unlink({ botId, provider });
      setRows((current) => (current ?? []).filter((row) => row.provider !== provider));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const title = step !== "choose" && provider ? messagingProviderName(provider) : undefined;
  const canUseCredentials = Boolean(provider && credentialLinkableChatApps().includes(provider));

  return (
    <div data-testid="chat-tool-link" className="overflow-hidden rounded-xl bg-muted/50 px-4">
      <div className="flex min-h-12 items-center justify-between gap-3 text-sm">
        <span>
          <Trans>Link your chat app</Trans>
        </span>
        {remaining.length > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || rows === null}
            onClick={() => {
              setError(null);
              setDmCode(null);
              setStep(loginId ? "code" : "choose");
              setOpen(true);
            }}
          >
            <Trans>Link</Trans>
          </Button>
        ) : null}
      </div>
      {linked.map((row) => (
        <div
          key={row.provider}
          data-testid={`chat-tool-linked-${row.provider}`}
          className="flex min-h-12 items-center justify-between gap-3 border-t border-border text-sm"
        >
          <span>{messagingProviderName(row.provider)}</span>
          <div className="flex items-center gap-2">
            {row.dmLinked === false ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void showDmCode(row.provider)}
              >
                <Trans>Link DMs</Trans>
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void unlink(row.provider)}
            >
              <Trans>Unlink</Trans>
            </Button>
          </div>
        </div>
      ))}
      {error && !open ? (
        <p className="border-t border-border py-3 text-sm text-destructive">{error}</p>
      ) : null}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setAppId("");
            setAppSecret("");
            setDmCode(null);
            setError(null);
            if (step !== "code") setStep("choose");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <div className="flex items-center gap-2">
              {step === "code" || step === "credentials" ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t`Back`}
                  onClick={back}
                >
                  <ChevronLeft />
                </Button>
              ) : null}
              <DialogTitle>{title ?? <Trans>Link your chat app</Trans>}</DialogTitle>
            </div>
            <DialogDescription className="sr-only">
              {title ?? <Trans>Link your chat app</Trans>}
            </DialogDescription>
          </DialogHeader>
          {step === "choose" ? (
            <div className="grid gap-2">
              {listed.map((id) => {
                const allowed = remaining.includes(id);
                const noteId = `${botId}-${id}-unavailable`;
                return (
                  <button
                    key={id}
                    type="button"
                    className="flex min-h-12 flex-col items-start justify-center rounded-xl bg-muted/50 px-4 py-2 text-start text-sm disabled:opacity-50"
                    disabled={busy || !allowed}
                    aria-describedby={allowed ? undefined : noteId}
                    onClick={() => void choose(id)}
                  >
                    {messagingProviderName(id)}
                    {allowed ? null : (
                      <span id={noteId} className="text-xs text-muted-foreground">
                        <Trans>Only the main bot can link WeChat</Trans>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : step === "credentials" ? (
            <form className="grid gap-3" onSubmit={(event) => void submitCredentials(event)}>
              <Input
                aria-label={t`App ID`}
                placeholder={t`App ID`}
                autoComplete="off"
                value={appId}
                onChange={(event) => setAppId(event.target.value)}
              />
              <Input
                type="password"
                aria-label={t`App Secret`}
                placeholder={t`App Secret`}
                autoComplete="off"
                value={appSecret}
                onChange={(event) => setAppSecret(event.target.value)}
              />
              <Button type="submit" disabled={busy || !appId.trim() || !appSecret.trim()}>
                <Trans>Link</Trans>
              </Button>
            </form>
          ) : step === "dm_code" ? (
            <div className="grid gap-3 text-center">
              {dmCode ? (
                <p className="rounded-xl bg-muted/50 py-3 font-mono text-lg tracking-wider">
                  {dmCode}
                </p>
              ) : null}
              <p className="text-sm text-muted-foreground">
                <Trans>
                  Group chats work now. Send this code in a direct message to also link DMs.
                </Trans>
              </p>
              <Button type="button" onClick={() => setOpen(false)}>
                <Trans>Done</Trans>
              </Button>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3">
              {src ? (
                <img
                  alt={t`Chat app code`}
                  src={src}
                  className="size-64 max-w-full rounded-xl bg-muted/50"
                />
              ) : (
                <div className="size-64 max-w-full rounded-xl bg-muted/50" />
              )}
              {src && url ? (
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonVariants({ variant: "link", size: "sm" })}
                >
                  <Trans>Open in browser</Trans>
                </a>
              ) : null}
              {canUseCredentials ? (
                <Button type="button" variant="link" size="sm" onClick={openCredentials}>
                  <Trans>Use existing app</Trans>
                </Button>
              ) : null}
              {needPin ? (
                <form
                  className="flex w-full items-center gap-2"
                  onSubmit={(event) => void submitPin(event)}
                >
                  <Input
                    aria-label={t`Number from your phone`}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={8}
                    value={pin}
                    onChange={(event) => setPin(event.target.value)}
                  />
                  <Button type="submit" size="sm" disabled={busy || !/^\d{1,8}$/.test(pin)}>
                    <Trans>Link</Trans>
                  </Button>
                </form>
              ) : null}
            </div>
          )}
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
