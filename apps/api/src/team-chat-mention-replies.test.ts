import type { PrismaClient } from "@botcamp/db";
import { describe, expect, it, vi } from "vitest";
import { TeamChatBridge } from "./team-chat-bridge.js";
import type { TeamChatMentionInput, TeamChatMentionReply } from "./team-chat-judge.js";

const bot = {
  id: "agent",
  spaceId: "space",
  userId: "owner",
  name: "Assistant",
  modelProvider: null,
  modelId: null,
};
const conversation = {
  ...bot,
  id: "room",
  botId: bot.id,
  conversationId: "chat:room",
  thread: { id: "thread" },
};

function mention(id: string, senderId: string, content: string) {
  return {
    id,
    providerEventId: id,
    kind: "mention",
    senderId,
    senderName: senderId,
    senderIsBot: false,
    content,
    status: "received",
    batchContext: null,
    attempts: 0,
    createdAt: new Date(),
    nextAttemptAt: null as Date | null,
    replyThreadId: "topic",
    externalConversation: conversation,
  };
}

function setup(
  rows: ReturnType<typeof mention>[],
  respond: (input: TeamChatMentionInput) => Promise<TeamChatMentionReply>,
) {
  const replyToMention = vi.fn(respond);
  const sendUserMessage = vi.fn(async () => ({ runId: "new-run" }));
  const history = [
    { senderName: "Pat", content: "Prepare the account report", run: { status: "running" } },
  ];
  const drafts = new Map<string, string>();
  const updateMany = vi.fn(
    async ({
      where,
      data,
    }: {
      where: { id?: string; status?: string };
      data: Partial<ReturnType<typeof mention>>;
    }) => {
      const row = rows.find(
        (candidate) => candidate.id === where.id && candidate.status === where.status,
      );
      if (!row) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  );
  const createMany = vi.fn(
    async ({ data }: { data: { idempotencyKey: string; body: string }[] }) => {
      for (const draft of data) {
        if (!drafts.has(draft.idempotencyKey)) drafts.set(draft.idempotencyKey, draft.body);
      }
    },
  );
  const prisma = {
    externalMessage: {
      updateMany,
      findUnique: async ({ where }: { where: { id: string } }) =>
        rows.find((row) => row.id === where.id),
      findMany: async ({
        where,
        select,
        distinct,
        take,
      }: {
        where: { status?: string; senderId?: { notIn: string[] } };
        select?: { run?: unknown };
        distinct?: string[];
        take?: number;
      }) => {
        if (select?.run) return history;
        if (!distinct) return [];
        const seen = new Set(where.senderId?.notIn);
        return rows
          .filter((row) => {
            if (row.status !== where.status || seen.has(row.senderId)) return false;
            seen.add(row.senderId);
            return true;
          })
          .slice(0, take);
      },
    },
    messagingOutbound: {
      createMany,
      findUnique: async ({ where }: { where: { idempotencyKey: string } }) =>
        drafts.get(where.idempotencyKey) ?? null,
    },
    message: { findUnique: async () => null, findMany: async () => [] },
  };
  const bridge = new TeamChatBridge({
    prisma: {
      ...prisma,
      $transaction: async (work: (tx: typeof prisma) => Promise<unknown>) => work(prisma),
    } as unknown as PrismaClient,
    events: { sendUserMessage: sendUserMessage as never },
    jobs: { enqueue: vi.fn(async () => undefined) },
    send: vi.fn(),
    providerId: "chat",
    botId: bot.id,
    replyToMention,
  });
  const active = bridge as unknown as {
    target: typeof bot;
    dispatchMentionReplies(now: Date): Promise<void>;
  };
  active.target = bot;
  return {
    dispatch: () => active.dispatchMentionReplies(new Date()),
    sendUserMessage,
    replyToMention,
    drafts,
  };
}

describe("group mention replies", () => {
  it("answers another sender while the first model call waits, without opening a sandbox run", async () => {
    let release!: (reply: TeamChatMentionReply) => void;
    const slow = new Promise<TeamChatMentionReply>((resolve) => {
      release = resolve;
    });
    const rows = [
      mention("a1", "Pat", "Implement the report"),
      mention("a2", "Pat", "Add a summary too"),
      mention("b1", "Sam", "What is the report's status?"),
    ];
    const { dispatch, sendUserMessage, replyToMention, drafts } = setup(
      rows,
      async ({ request }) =>
        request.senderName === "Pat"
          ? slow
          : { action: "answer", text: "The account report is still being prepared." },
    );

    try {
      await dispatch();
      await vi.waitFor(() => expect(drafts.get("team-chat-mention:b1")).toBeTruthy());
      expect(replyToMention.mock.calls.map(([input]) => input.request.senderName)).toEqual([
        "Pat",
        "Sam",
      ]);
      expect(replyToMention.mock.calls[1]?.[0].history[0]?.runStatus).toBe("running");
      expect(rows.map(({ status }) => status)).toEqual(["queueing", "received", "responding"]);
      expect(sendUserMessage).not.toHaveBeenCalled();
    } finally {
      release({ action: "answer", text: "Which account report?" });
      await vi.waitFor(() => expect(drafts.get("team-chat-mention:a1")).toBeTruthy());
    }
  });

  it("saves the model acknowledgement and hands the original task to the normal executor", async () => {
    const [row] = [mention("a1", "Pat", "Implement the report")];
    const { dispatch, sendUserMessage, drafts } = setup([row], async () => ({
      action: "delegate",
      text: "I have the report request and will queue it for implementation.",
    }));
    await dispatch();
    await vi.waitFor(() => expect(row.status).toBe("running"));
    expect(drafts.has("team-chat-mention:a1")).toBe(true);
    expect(sendUserMessage).toHaveBeenCalledOnce();
    expect(sendUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining("Implement the report"),
      }),
    );
  });

  it("keeps a model failure retryable without sending a stock reply or starting a run", async () => {
    const row = mention("a1", "Pat", "Is the report done?");
    const { dispatch, sendUserMessage, drafts } = setup([row], async () => {
      throw new Error("model unavailable");
    });
    await dispatch();
    await vi.waitFor(() => expect(row.attempts).toBe(1));
    expect(row.status).toBe("received");
    expect(row.nextAttemptAt).toBeInstanceOf(Date);
    expect(drafts.size).toBe(0);
    expect(sendUserMessage).not.toHaveBeenCalled();
  });
});
