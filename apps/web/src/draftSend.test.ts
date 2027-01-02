import { scopedThreadKey, scopeProjectRef, scopeThreadRef } from "@threadlines/client-runtime";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@threadlines/contracts";
import { MAX_THREAD_MESSAGES } from "@threadlines/shared/threadLimits";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearComposerContent } from "./composerDraftContent";
import {
  DraftId,
  unchangedDraftSend,
  useComposerDraftStore,
  type DraftSend,
} from "./composerDraftStore";
import {
  checkDraftSendThreads,
  finishDraftSend,
  keepDraftSendShown,
  reconcileDraftSends,
} from "./draftSend";

describe("interrupted sends", () => {
  const ref = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
  const threadKey = scopedThreadKey(ref);
  const getDraft = () => useComposerDraftStore.getState().getComposerDraft(ref);
  const saved = () => Object.values(useComposerDraftStore.getState().draftsByThreadKey);
  const text = "Explain the charts";
  const createdAt = new Date().toISOString();

  function interrupt(overrides: Partial<DraftSend> = {}) {
    const send = {
      commandId: CommandId.make("command"),
      messageId: MessageId.make("original"),
      threadKey,
      ...overrides,
    };
    const store = useComposerDraftStore.getState();
    store.setPrompt(ref, text);
    clearComposerContent(ref, send);
    return send;
  }

  afterEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
  });

  it("puts a missing first message ahead of later typing before the thread exists", async () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("new-chat");
    store.setProjectDraftThreadId(
      scopeProjectRef(ref.environmentId, ProjectId.make("project")),
      draftId,
      { threadId: ref.threadId },
    );
    interrupt();
    store.setPrompt(draftId, "Next idea");
    checkDraftSendThreads(ref.environmentId, []);
    await vi.waitFor(() => expect(getDraft()?.prompt).toBe(text + "\n\nNext idea"));
    expect(unchangedDraftSend(getDraft())).toBeUndefined();
  });

  /** The first message goes out at a deliberately lower effort than the account default. */
  function interruptFirstPick() {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("new-chat");
    store.setProjectDraftThreadId(
      scopeProjectRef(ref.environmentId, ProjectId.make("project")),
      draftId,
      { threadId: ref.threadId },
    );
    store.setModelSelection(draftId, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6-astra",
      options: [{ id: "reasoningEffort", value: "medium" }],
    });
    return { store, draftId, send: interrupt() };
  }

  it("restores a manual effort when the first send fails before dispatch", () => {
    const { store, draftId, send } = interruptFirstPick();
    store.setPrompt(draftId, text);

    finishDraftSend(send, "refused", true);

    expect(getDraft()).toMatchObject({ prompt: text, effortPicked: true });
  });

  it("keeps a manual effort with a follow-up when the server refuses the first send", () => {
    const { store, draftId, send } = interruptFirstPick();
    store.setPrompt(draftId, "Next idea");

    finishDraftSend(send, "refused");

    expect(getDraft()).toMatchObject({ prompt: "Next idea", effortPicked: true });
  });

  it("keeps the first pick visible for a speed edit while waiting for the server", () => {
    const { store, draftId, send } = interruptFirstPick();
    expect(getDraft()?.effortPicked).toBe(true);
    store.setProviderModelOptions(
      draftId,
      ProviderDriverKind.make("codex"),
      [
        { id: "reasoningEffort", value: "medium" },
        { id: "serviceTier", value: "fast" },
      ],
      { changedOptionId: "serviceTier" },
    );

    finishDraftSend(send, "refused");

    expect(getDraft()).toMatchObject({
      effortPicked: true,
      modelSelectionByProvider: {
        codex: {
          options: [
            { id: "reasoningEffort", value: "medium" },
            { id: "serviceTier", value: "fast" },
          ],
        },
      },
    });
  });

  it("consumes the first pick when the restored message arrives late", () => {
    const { send } = interruptFirstPick();
    finishDraftSend(send, "missing");
    expect(getDraft()?.effortPicked).toBe(true);

    finishDraftSend(send, "accepted");

    expect(getDraft()?.effortPicked).toBeUndefined();
  });

  it("keeps a newer choice when the original message returns to an empty box and arrives late", () => {
    const { store, draftId, send } = interruptFirstPick();
    const high = [{ id: "reasoningEffort", value: "high" }];
    store.setProviderModelOptions(draftId, ProviderDriverKind.make("codex"), high, {
      changedOptionId: "reasoningEffort",
    });
    finishDraftSend(send, "missing");
    expect(getDraft()).toMatchObject({
      prompt: text,
      modelSelectionByProvider: { codex: { options: high } },
    });

    finishDraftSend(send, "accepted");

    expect(getDraft()).toMatchObject({
      prompt: "",
      effortPicked: true,
      modelSelectionByProvider: { codex: { options: high } },
    });
  });

  it("keeps the first manual model pick when an interrupted message returns to an empty box", () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("new-chat");
    store.setProjectDraftThreadId(
      scopeProjectRef(ref.environmentId, ProjectId.make("project")),
      draftId,
      { threadId: ref.threadId },
    );
    const send = interrupt();
    store.setModelSelection(draftId, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6-astra",
      options: [{ id: "reasoningEffort", value: "high" }],
    });

    finishDraftSend(send, "missing");

    expect(getDraft()).toMatchObject({ prompt: text, effortPicked: true, modelPicked: true });
  });

  it("consumes the original pick after a reload and a speed-only change", () => {
    const { store, draftId, send } = interruptFirstPick();
    store.setProviderModelOptions(
      draftId,
      ProviderDriverKind.make("codex"),
      [
        { id: "reasoningEffort", value: "medium" },
        { id: "serviceTier", value: "fast" },
      ],
      { changedOptionId: "serviceTier" },
    );
    const { merge, partialize } = useComposerDraftStore.persist.getOptions();
    const saved = partialize!(useComposerDraftStore.getState());
    useComposerDraftStore.setState(merge!(saved, useComposerDraftStore.getInitialState()));

    finishDraftSend(send, "accepted");

    expect(getDraft()?.effortPicked).toBeUndefined();
  });

  it("uses a sent effort for the follow-up without treating it as a new fork pick", () => {
    const { store, draftId, send } = interruptFirstPick();
    store.setPrompt(draftId, "Next idea");

    finishDraftSend(send, "accepted");

    expect(getDraft()?.effortPicked).toBeUndefined();
    expect(getDraft()).toMatchObject({
      prompt: "Next idea",
      modelSelectionByProvider: {
        codex: { options: [{ id: "reasoningEffort", value: "medium" }] },
      },
    });
  });

  it.each(["refused", "accepted"] as const)(
    "keeps a newer choice when the first send is %s",
    (outcome) => {
      const { store, draftId, send } = interruptFirstPick();
      const replacement = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6-astra",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      store.setModelSelection(draftId, replacement);
      store.setPrompt(draftId, text);

      finishDraftSend(send, outcome, outcome === "refused");

      expect(getDraft()).toMatchObject({
        effortPicked: true,
        modelSelectionByProvider: { codex: replacement },
      });
    },
  );

  it("recovers an unsent effort alongside later typing after an interruption", () => {
    const { store, draftId, send } = interruptFirstPick();
    store.setPrompt(draftId, "Next idea");

    finishDraftSend(send, "missing");

    expect(getDraft()).toMatchObject({ prompt: text + "\n\nNext idea", effortPicked: true });
  });

  it("still saves an older draft whose message is on its way", () => {
    const store = useComposerDraftStore.getState();
    const project = scopeProjectRef(ref.environmentId, ProjectId.make("project"));
    const draftId = DraftId.make("older");
    store.setProjectDraftThreadId(project, draftId, { threadId: ref.threadId });
    store.setPrompt(draftId, text);
    store.setProjectDraftThreadId(project, DraftId.make("newer"), {
      threadId: ThreadId.make("newer"),
    });
    const send = interrupt();
    const { partialize } = useComposerDraftStore.persist.getOptions();
    const savedSessions = () =>
      Object.keys(
        (
          partialize!(useComposerDraftStore.getState()) as {
            draftThreadsByThreadKey: Record<string, unknown>;
          }
        ).draftThreadsByThreadKey,
      );
    expect(savedSessions()).toContain(draftId);
    finishDraftSend(send, "accepted");
    expect(savedSessions()).not.toContain(draftId);
  });

  it.each(["accepted", "missing"] as const)(
    "takes an uncertain message out of the chat only if it goes back in the box (%s)",
    (outcome) => {
      const hide = vi.fn();
      const send = interrupt();
      useComposerDraftStore.getState().setPrompt(ref, "Next idea");
      keepDraftSendShown(send, hide);
      expect(hide).not.toHaveBeenCalled();
      finishDraftSend(send, outcome);
      expect(hide).toHaveBeenCalledTimes(outcome === "missing" ? 1 : 0);
    },
  );

  it("keeps an edited drawing note when the original message arrives late", () => {
    const store = useComposerDraftStore.getState();
    const drawing = {
      id: "drawing",
      threadId: ref.threadId,
      createdAt,
      note: "Move this up",
      imageDataUrl: "data:image/png;base64,AAAA",
      url: "http://localhost/",
      elements: [],
    };
    store.setDrawingContexts(ref, [drawing]);
    const send = interrupt();
    finishDraftSend(send, "missing");
    expect(unchangedDraftSend(getDraft())).toEqual(send);
    store.setDrawingContexts(ref, [{ ...drawing, note: "Move this down" }]);
    reconcileDraftSends(ref, send.messageId);
    expect(getDraft()?.drawingContexts[0]?.note).toBe("Move this down");
    expect(unchangedDraftSend(getDraft())).toBeUndefined();
  });

  it("waits for the transcript, including messages before the live window", () => {
    const send = interrupt();
    checkDraftSendThreads(ref.environmentId, [{ id: ref.threadId }]);
    expect(getDraft()).toBeNull();
    expect(saved()).toHaveLength(1);
    const messages = Array.from({ length: MAX_THREAD_MESSAGES + 1 }, (_, i) => ({
      id: i === 0 ? send.messageId : MessageId.make(String(i)),
      text,
      role: "user" as const,
      turnId: null,
      streaming: false,
      createdAt,
      updatedAt: createdAt,
    }));
    reconcileDraftSends(ref, { messages, queuedFollowUps: [] });
    expect(saved()).toHaveLength(0);
  });

  it("recognizes a queued message even with no transcript entry", () => {
    const { messageId } = interrupt();
    reconcileDraftSends(ref, {
      messages: [],
      queuedFollowUps: [
        {
          messageId,
          text,
          attachments: [],
          createdAt,
          runtimeMode: "approval-required",
          interactionMode: "default",
        },
      ],
    });
    expect(saved()).toHaveLength(0);
  });

  it("recognizes a late arrival, but keeps an edited message as a new draft", async () => {
    const send = interrupt();
    reconcileDraftSends(ref, { messages: [], queuedFollowUps: [] });
    await vi.waitFor(() => expect(unchangedDraftSend(getDraft())).toEqual(send));
    const store = useComposerDraftStore.getState();
    store.setPrompt(ref, "Corrected");
    expect(unchangedDraftSend(getDraft())).toBeUndefined();
    reconcileDraftSends(ref, send.messageId);
    expect(getDraft()?.prompt).toBe("Corrected");
  });

  it("drops an unchanged recovery if the original arrives late", () => {
    const send = interrupt();
    finishDraftSend(send, "missing");
    reconcileDraftSends(ref, send.messageId);
    expect(getDraft()).toBeNull();
  });

  it("keeps an archived draft until its chat opens, and clears it on deletion", async () => {
    const send = interrupt();
    checkDraftSendThreads(EnvironmentId.make("remote"), []);
    checkDraftSendThreads(ref.environmentId, []);
    expect(saved()).toHaveLength(1);
    expect(getDraft()).toBeNull();
    reconcileDraftSends(ref, { messages: [] });
    await vi.waitFor(() => expect(unchangedDraftSend(getDraft())).toEqual(send));
    clearComposerContent(ref, send);
    useComposerDraftStore.getState().clearDraftThread(ref);
    expect(saved()).toHaveLength(0);
  });

  it("recovers two interrupted messages in order ahead of later typing", async () => {
    interrupt();
    const store = useComposerDraftStore.getState();
    store.setPrompt(ref, "And the tables");
    clearComposerContent(ref, {
      commandId: CommandId.make("second"),
      messageId: MessageId.make("another"),
      threadKey,
    });
    store.setPrompt(ref, "Next idea");
    reconcileDraftSends(ref, { messages: [] });
    await vi.waitFor(() => expect(saved()).toHaveLength(1));
    expect(getDraft()?.prompt).toBe(text + "\n\nAnd the tables\n\nNext idea");
    expect(unchangedDraftSend(getDraft())).toBeUndefined();
  });
});
