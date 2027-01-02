import { scopeProjectRef } from "@threadlines/client-runtime";
import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@threadlines/contracts/settings";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { rememberFirstEffort } from "./composerDraftContent";
import {
  deriveEffectiveComposerModelState,
  DraftId,
  useComposerDraftStore,
} from "./composerDraftStore";
import { useSavedEnvironmentRuntimeStore } from "./environments/runtime";
import { deriveDisplayProviderInstanceEntries } from "./providerInstances";
import {
  applyMovedDraftDefaults,
  applyNewThreadDefaultsToDraft,
  buildNewThreadParticipants,
  fallbackNewThreadInstanceId,
  fallbackNewThreadModelSelection,
  moveEmptyDraftsOutOfWorktree,
  offeredModelSelection,
  placeDraftFromSettings,
  readComputerConfig,
  resolveNewThreadDefaults,
  resolveNewThreadParticipants,
} from "./newThreadDefaults";
import { resetServerStateForTests, setServerConfigSnapshot } from "./rpc/serverState";

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CODEX = ProviderInstanceId.make("codex");

function provider(input: {
  driver: string;
  instanceId: ProviderInstanceId;
  enabled?: boolean;
  models?: ReadonlyArray<{ slug: string; name: string; isDefault?: boolean }>;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-04T00:00:00.000Z",
    models: (input.models ?? []).map((model) => ({
      ...model,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

const providers = [
  provider({
    driver: "claudeAgent",
    instanceId: CLAUDE,
    models: [{ slug: "claude-opus-5-5", name: "Opus 5.5" }],
  }),
  provider({
    driver: "codex",
    instanceId: CODEX,
    models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra" }],
  }),
];

const opus = { instanceId: CLAUDE, model: "claude-opus-5-5" };
const astra = { instanceId: CODEX, model: "gpt-6-astra" };

describe("resolveNewThreadDefaults", () => {
  it("keeps only what can run on the computer, and no agents while Rooms is off", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      newThreadModelSelection: opus,
      newThreadRoomAgents: [{ modelSelection: astra, role: "Reviewer" }],
    };
    expect(resolveNewThreadDefaults({ settings, providers })).toEqual({
      modelSelection: opus,
      roomAgents: [{ modelSelection: astra, role: "Reviewer" }],
      runtimeMode: "auto",
      interactionMode: "default",
    });

    // Codex turned off: the agent on it is left out, the Claude default stays.
    const codexOff = [providers[0]!, { ...providers[1]!, enabled: false }];
    expect(resolveNewThreadDefaults({ settings, providers: codexOff }).roomAgents).toEqual([]);

    // Claude gone from the computer: back to the device's last used.
    expect(
      resolveNewThreadDefaults({ settings, providers: [providers[1]!] }).modelSelection,
    ).toBeNull();

    expect(
      resolveNewThreadDefaults({ settings: { ...settings, enableRooms: false }, providers })
        .roomAgents,
    ).toEqual([]);
  });

  it("trusts the defaults while the computer's providers are not known yet", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      newThreadModelSelection: opus,
      newThreadRoomAgents: [{ modelSelection: astra }],
    };
    expect(resolveNewThreadDefaults({ settings, providers: [] })).toEqual({
      modelSelection: opus,
      roomAgents: [{ modelSelection: astra }],
      runtimeMode: "auto",
      interactionMode: "default",
    });
  });
});

describe("fallbackNewThreadModelSelection", () => {
  const settings = DEFAULT_SERVER_SETTINGS;

  it("settles where a fresh draft's composer does: Codex while it is on, else the first agent on", () => {
    expect(fallbackNewThreadModelSelection({ settings, providers })).toEqual(astra);
    const codexOff = [providers[0]!, { ...providers[1]!, enabled: false }];
    expect(fallbackNewThreadModelSelection({ settings, providers: codexOff })).toEqual(opus);
  });

  it("starts on a ready agent when Codex can't take a turn, and stays on Codex otherwise", () => {
    const start = (codex: Partial<ServerProvider>, claude: Partial<ServerProvider> = {}) =>
      fallbackNewThreadModelSelection({
        settings,
        providers: [
          { ...providers[0]!, ...claude },
          { ...providers[1]!, ...codex },
        ],
      });
    const signedOut = { auth: { status: "unauthenticated" } } as const;
    const missing = { installed: false, status: "error" } as const;
    expect(start(signedOut)).toEqual(opus);
    expect(start(missing)).toEqual(opus);
    // Not known yet: no jumping to another agent and back while checks run.
    expect(start({ ...missing, statusReason: "provider_probe_pending" })).toEqual(astra);
    // Nothing else can take it either: Codex says what it needs.
    expect(start(signedOut, signedOut)).toEqual(astra);
  });

  it("keeps an open draft's agent when another one's check finishes, unless it can't answer", () => {
    const OPENCODE = ProviderInstanceId.make("opencode");
    const codex = { ...providers[1]!, auth: { status: "unauthenticated" } } as const;
    const claude = providers[0]!;
    const opencode = provider({ driver: "opencode", instanceId: OPENCODE });
    const checking = { ...claude, statusReason: "provider_probe_pending" } as const;
    expect(fallbackNewThreadInstanceId([codex, checking, opencode])).toBe(OPENCODE);
    expect(fallbackNewThreadInstanceId([codex, claude, opencode], OPENCODE)).toBe(OPENCODE);
    expect(
      fallbackNewThreadInstanceId([codex, claude, { ...opencode, enabled: false }], OPENCODE),
    ).toBe(CLAUDE);
  });

  it("takes the stock Codex over a custom Codex account listed before it", () => {
    const work = provider({
      driver: "codex",
      instanceId: ProviderInstanceId.make("codex_work"),
      models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra" }],
    });
    expect(
      fallbackNewThreadModelSelection({ settings, providers: [work, providers[1]!] }).instanceId,
    ).toBe(CODEX);
  });

  it("uses the draft's offline fallback while the computer's agents are not known yet", () => {
    const offline = { instanceId: CODEX, model: DEFAULT_MODEL };
    expect(fallbackNewThreadModelSelection({ settings, providers: [] })).toEqual(offline);
    expect(fallbackNewThreadModelSelection(null)).toEqual(offline);
  });
});

describe("offeredModelSelection", () => {
  it("moves a pick to its agent's default model once its own isn't offered", () => {
    const config = {
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [
        provider({
          driver: "claudeAgent",
          instanceId: CLAUDE,
          models: [
            { slug: "claude-haiku-5-5", name: "Haiku 5.5" },
            { slug: "claude-opus-5-5", name: "Opus 5.5", isDefault: true },
          ],
        }),
      ],
    };
    const haiku = { instanceId: CLAUDE, model: "claude-haiku-5-5" };
    expect(offeredModelSelection(config, haiku)).toEqual(haiku);
    expect(offeredModelSelection(config, { ...haiku, model: "claude-gone" })).toEqual(opus);
  });
});

describe("buildNewThreadParticipants", () => {
  it("names agents like the model picker does, numbered past the thread's own agent", () => {
    let next = 0;
    const ids = [
      "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c21",
      "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c22",
      "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c23",
    ];
    const participants = buildNewThreadParticipants({
      agents: [
        { modelSelection: opus, role: "Reviewer" },
        { modelSelection: astra },
        { modelSelection: astra },
      ],
      primaryModelSelection: opus,
      instanceEntries: deriveDisplayProviderInstanceEntries(providers),
      newId: () => ThreadParticipantId.make(ids[next++]!),
    });
    expect(participants).toEqual([
      { id: ids[0], handle: "Opus 5.5 2", modelSelection: opus, role: "Reviewer" },
      { id: ids[1], handle: "GPT-6 Astra", modelSelection: astra },
      { id: ids[2], handle: "GPT-6 Astra 2", modelSelection: astra },
    ]);
  });
});

function computerConfig(
  environmentId: EnvironmentId,
  settings: Partial<ServerSettings> = {},
): ServerConfig {
  return {
    environment: { environmentId },
    providers,
    settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
  } as unknown as ServerConfig;
}

describe("new thread defaults on a draft", () => {
  const laptop = EnvironmentId.make("environment-laptop");
  const desktop = EnvironmentId.make("environment-desktop");
  const studio = EnvironmentId.make("environment-studio");
  const projectId = ProjectId.make("project-shared");
  const draftId = DraftId.make("draft-moving");

  beforeEach(() => {
    resetServerStateForTests();
    useSavedEnvironmentRuntimeStore.getState().reset();
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
  });

  // On a phone the app-wide config is whichever paired computer is on screen.
  it("reads the settings of the draft's own computer, never the one on screen", () => {
    setServerConfigSnapshot(computerConfig(laptop));
    expect(readComputerConfig(desktop)).toBeNull();
    expect(readComputerConfig(laptop)?.environment.environmentId).toBe(laptop);

    useSavedEnvironmentRuntimeStore
      .getState()
      .patch(desktop, { serverConfig: computerConfig(desktop) });
    expect(readComputerConfig(desktop)?.environment.environmentId).toBe(desktop);
  });

  const phone = () => {
    const last = {
      ...astra,
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "fastMode", value: false },
      ],
    };
    const config = computerConfig(desktop);
    const codex = providers[1]!;
    const host = {
      ...config,
      providers: [
        {
          ...codex,
          models: [
            {
              ...codex.models[0]!,
              configuredReasoningEffort: "ultra",
              capabilities: {
                inputModalities: ["text"],
                supportsPersonality: false,
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    type: "select",
                    label: "Reasoning",
                    options: [
                      { id: "medium", label: "Medium", isDefault: true },
                      { id: "ultra", label: "Ultra" },
                    ],
                    currentValue: "medium",
                  },
                ],
              },
            },
          ],
        },
      ],
    } as const;
    useComposerDraftStore.setState({
      stickyModelSelectionByProvider: { [CODEX]: last },
      stickyActiveProvider: CODEX,
    });
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(desktop, projectId), draftId, {
      threadId: ThreadId.make("thread-from-phone"),
    });
    const effective = (newThreadDefault: typeof last | null | undefined) =>
      deriveEffectiveComposerModelState({
        draft: useComposerDraftStore.getState().getComposerDraft(draftId),
        newThreadDefault,
        providers: host.providers,
        selectedProvider: host.providers[0].driver,
        selectedInstanceId: CODEX,
        threadModelSelection: newThreadDefault === undefined ? last : null,
        settings: DEFAULT_UNIFIED_SETTINGS,
      }).modelOptions?.[CODEX];
    return { host, last, store, effective };
  };

  it.each([
    { start: "a message", prompt: "Summary", goal: undefined },
    { start: "a goal with the prompt already cleared", prompt: "", goal: CommandId.make("goal") },
  ])(
    "keeps the effort of $start through a speed edit before promotion without a last-used model",
    ({ prompt, goal }) => {
      const { store, host, effective } = phone();
      useComposerDraftStore.setState({
        stickyModelSelectionByProvider: {},
        stickyActiveProvider: null,
      });
      store.setPrompt(draftId, prompt);
      const ultra = { id: "reasoningEffort", value: "ultra" };
      const fast = { id: "fastMode", value: true };
      rememberFirstEffort(draftId, { ...astra, options: [ultra] }, goal);
      store.setPrompt(draftId, "List the sources");
      store.setProviderModelOptions(draftId, host.providers[0].driver, [ultra, fast], {
        ...astra,
        changedOptionId: "fastMode",
        persistSticky: true,
      });

      expect(effective(undefined)).toEqual([ultra, fast]);
      expect(
        useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX]?.options,
      ).toEqual([fast]);
    },
  );

  it("uses the fallback login's own effort for its first send and follow-up", () => {
    const { last, store, effective } = phone();
    store.applyNewThreadDefaults(draftId, null);
    const offline = { ...last, instanceId: ProviderInstanceId.make("codex_offline") };
    store.setModelSelection(draftId, offline);

    const options = effective(null);
    expect(options).toContainEqual({ id: "reasoningEffort", value: "ultra" });
    rememberFirstEffort(draftId, { ...astra, options: options! });

    expect(effective(undefined)).toEqual(options);
    expect(store.getComposerDraft(draftId)?.modelSelectionByProvider[offline.instanceId]).toEqual(
      offline,
    );
  });

  it("starts each room agent at its own pinned or configured effort independently of the main agent", async () => {
    const { host, last } = phone();
    const codex = host.providers[0];
    const work = { ...astra, instanceId: ProviderInstanceId.make("codex_work") };
    setServerConfigSnapshot({
      ...host,
      providers: [
        codex,
        {
          ...codex,
          instanceId: work.instanceId,
          models: [{ ...codex.models[0], configuredReasoningEffort: "medium" }],
        },
      ],
      settings: {
        ...host.settings,
        newThreadModelSelection: last,
        newThreadRoomAgents: [
          { modelSelection: astra },
          { modelSelection: last },
          { modelSelection: work },
        ],
      },
    });

    await applyNewThreadDefaultsToDraft(draftId, desktop);

    const agents = useComposerDraftStore.getState().getDraftThread(draftId)!.room!.agents;
    // The draft stores only deliberate pins. The other agents follow their logins.
    expect(agents.map((agent) => agent.modelSelection)).toEqual([astra, last, work]);
    const current = resolveNewThreadParticipants(agents, readComputerConfig(desktop)!.providers);
    expect(current.map((agent) => agent.modelSelection)).toEqual([
      { ...astra, options: [{ id: "reasoningEffort", value: "ultra" }] },
      last,
      { ...work, options: [{ id: "reasoningEffort", value: "medium" }] },
    ]);
  });

  it("uses a refreshed effort for a former main agent without sending draft metadata", () => {
    const { host, last } = phone();
    const id = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const agents = [
      { id, handle: "Reviewer", modelSelection: last, inheritedEffort: true },
    ] as const;

    const participants = resolveNewThreadParticipants(agents, host.providers);

    expect(participants).toEqual([
      {
        id,
        handle: "Reviewer",
        modelSelection: {
          ...astra,
          options: [
            { id: "reasoningEffort", value: "ultra" },
            { id: "fastMode", value: false },
          ],
        },
      },
    ]);
  });

  it("uses the login's preference when the catalog arrives after typing, until a deliberate pick", async () => {
    const { host, last, store, effective } = phone();
    const pending = applyNewThreadDefaultsToDraft(draftId, desktop);
    store.setPrompt(draftId, "Start here");
    setServerConfigSnapshot(host);
    await pending;
    expect(effective(null)).toContainEqual({ id: "reasoningEffort", value: "ultra" });
    expect(effective(undefined)).toEqual(last.options);
    expect(effective(last)).toEqual(last.options);
    // A model-only tap must not turn the old stored effort into a deliberate pick.
    store.setModelSelection(draftId, astra);
    expect(effective(null)).toContainEqual({ id: "reasoningEffort", value: "ultra" });
    expect(effective(last)).toEqual(last.options);
    // Selecting Medium in the picker matches storage, but changes the effective effort.
    store.setProviderModelOptions(draftId, host.providers[0].driver, last.options, {
      instanceId: CODEX,
      model: last.model,
      persistSticky: true,
      changedOptionId: "reasoningEffort",
    });
    expect(effective(null)).toEqual(last.options);
  });

  it.each([
    { selection: astra, expected: "ultra" },
    {
      selection: { ...astra, options: [{ id: "reasoningEffort", value: "medium" }] },
      expected: "medium",
    },
  ])("uses $expected when the catalog arrives after a speed toggle", ({ selection, expected }) => {
    const { host, store, effective } = phone();
    store.setModelSelection(draftId, selection);
    const fast = { id: "fastMode", value: true };

    // The picker includes the displayed effort even when only the speed changed.
    store.setProviderModelOptions(
      draftId,
      host.providers[0].driver,
      [{ id: "reasoningEffort", value: "medium" }, fast],
      { ...astra, persistSticky: true, changedOptionId: "fastMode" },
    );

    expect(effective(null)).toEqual([{ id: "reasoningEffort", value: expected }, fast]);
  });

  it("applies a late matching pin even when the phone saved no effort", () => {
    const { host, last } = phone();
    const options = deriveEffectiveComposerModelState({
      draft: { activeProvider: CODEX, modelSelectionByProvider: { [CODEX]: astra } },
      providers: host.providers,
      selectedProvider: host.providers[0].driver,
      selectedInstanceId: CODEX,
      threadModelSelection: null,
      newThreadDefault: last,
      settings: DEFAULT_UNIFIED_SETTINGS,
    }).modelOptions?.[CODEX];
    expect(options).toEqual([{ id: "reasoningEffort", value: "medium" }]);
  });

  it("starts with the computer's configured effort over the phone's last pick, unless pinned", async () => {
    const { host, last, effective } = phone();
    setServerConfigSnapshot(host);
    await applyNewThreadDefaultsToDraft(draftId, desktop);
    expect(effective(null)).toEqual([
      { id: "reasoningEffort", value: "ultra" },
      { id: "fastMode", value: false },
    ]);
    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX]).toEqual(last);
    setServerConfigSnapshot({
      ...host,
      settings: { ...host.settings, newThreadModelSelection: last },
    });
    await applyNewThreadDefaultsToDraft(draftId, desktop);
    expect(
      useComposerDraftStore.getState().getComposerDraft(draftId)?.modelSelectionByProvider[CODEX],
    ).toEqual(last);
    expect(effective(last)).toEqual(last.options);
  });

  it("returns to Last Used when a login preference clears after a speed edit", async () => {
    const { host, store } = phone();
    setServerConfigSnapshot(host);
    await applyNewThreadDefaultsToDraft(draftId, desktop);
    store.setPrompt(draftId, "Summarize the chart");
    const fast = { id: "fastMode", value: true };
    store.setProviderModelOptions(
      draftId,
      host.providers[0].driver,
      [{ id: "reasoningEffort", value: "ultra" }, fast],
      { ...astra, persistSticky: true, changedOptionId: "fastMode" },
    );

    const codex = host.providers[0];
    const result = deriveEffectiveComposerModelState({
      draft: store.getComposerDraft(draftId),
      providers: [
        { ...codex, models: [{ ...codex.models[0], configuredReasoningEffort: undefined }] },
      ],
      selectedProvider: codex.driver,
      selectedInstanceId: CODEX,
      threadModelSelection: null,
      newThreadDefault: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    });

    const fallback = [{ id: "reasoningEffort", value: "medium" }, fast];
    expect(result.modelOptions?.[CODEX]).toEqual(fallback);
    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX]?.options).toEqual(
      fallback,
    );
  });

  it("ignores a computer's settings that arrive after the draft moved on", async () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(desktop, projectId), draftId, {
      threadId: ThreadId.make("thread-moving"),
    });
    // The desktop's settings have not arrived yet: this one waits.
    const desktopRequest = applyNewThreadDefaultsToDraft(draftId, desktop);

    store.setDraftThreadContext(draftId, { projectRef: scopeProjectRef(studio, projectId) });
    useSavedEnvironmentRuntimeStore.getState().patch(studio, {
      serverConfig: computerConfig(studio, { newThreadModelSelection: astra }),
    });
    await applyNewThreadDefaultsToDraft(draftId, studio);

    useSavedEnvironmentRuntimeStore.getState().patch(desktop, {
      serverConfig: computerConfig(desktop, {
        newThreadModelSelection: opus,
        newThreadRoomAgents: [{ modelSelection: astra }],
      }),
    });
    await desktopRequest;

    const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
    expect(draft?.activeProvider).toBe(CODEX);
    expect(draft?.modelSelectionByProvider[CODEX]).toEqual(astra);
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.room).toBeUndefined();
  });
  it("names the thread's own agent when others start beside it", async () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(desktop, projectId), draftId, {
      threadId: ThreadId.make("thread-named"),
    });
    const roomWith = async (agents: ServerSettings["newThreadRoomAgents"]) => {
      useSavedEnvironmentRuntimeStore.getState().patch(desktop, {
        serverConfig: computerConfig(desktop, {
          newThreadModelSelection: opus,
          newThreadAgentRole: "Builder",
          newThreadRoomAgents: agents,
        }),
      });
      await applyNewThreadDefaultsToDraft(draftId, desktop);
      return useComposerDraftStore.getState().getDraftThread(draftId)?.room;
    };

    expect(await roomWith([{ modelSelection: astra, role: "Reviewer" }])).toMatchObject({
      agentRole: "Builder",
      agents: [{ modelSelection: astra, role: "Reviewer" }],
    });
    expect(await roomWith([])).toBeUndefined();
  });
  it("never lets late settings override a draft the user has started on", async () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(desktop, projectId), draftId, {
      threadId: ThreadId.make("thread-late"),
    });
    const request = applyNewThreadDefaultsToDraft(draftId, desktop);
    // The draft is open meanwhile, and the user picks a model.
    store.setModelSelection(draftId, astra);

    useSavedEnvironmentRuntimeStore.getState().patch(desktop, {
      serverConfig: computerConfig(desktop, {
        newThreadModelSelection: opus,
        newThreadRoomAgents: [{ modelSelection: astra }],
      }),
    });
    await request;

    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.activeProvider).toBe(CODEX);
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.room).toBeUndefined();
  });

  // The first new thread at startup opens before its computer's settings.
  it("places a draft that opened early where the computer's Start in says", () => {
    const store = useComposerDraftStore.getState();
    const openEarly = (draft: DraftId, computer: EnvironmentId) => {
      store.setProjectDraftThreadId(scopeProjectRef(computer, projectId), draft, {
        threadId: ThreadId.make(`thread-${draft}`),
        envMode: "local",
      });
      placeDraftFromSettings(draft, computer, (startIn) => ({
        branch: null,
        worktreePath: null,
        envMode: startIn,
      }));
    };
    const session = (draft: DraftId) => useComposerDraftStore.getState().getDraftSession(draft);
    openEarly(draftId, desktop);
    // On this one the user picks a branch before the settings come.
    const pickedId = DraftId.make("draft-picked");
    openEarly(pickedId, studio);
    store.setDraftThreadContext(pickedId, { branch: "release" });
    expect(session(draftId)?.envMode).toBe("local");

    for (const computer of [desktop, studio]) {
      useSavedEnvironmentRuntimeStore.getState().patch(computer, {
        serverConfig: computerConfig(computer, { defaultThreadEnvMode: "worktree" }),
      });
    }

    expect(session(draftId)?.envMode).toBe("worktree");
    expect(session(pickedId)).toMatchObject({ branch: "release", envMode: "local" });
  });

  it("moves only empty drafts out of a deleted worktree", () => {
    const store = useComposerDraftStore.getState();
    const worktreePath = "/repo/.threadlines/worktrees/gone";
    const place = { branch: "feature/gone", worktreePath, envMode: "worktree" as const };
    const typedId = DraftId.make("draft-typed");
    const elsewhereId = DraftId.make("draft-elsewhere");
    // Separate projects: an empty draft makes way for its project's next one.
    for (const [draft, computer, project] of [
      [draftId, desktop, projectId],
      [typedId, desktop, ProjectId.make("project-typed")],
      [elsewhereId, studio, projectId],
    ] as const) {
      store.setProjectDraftThreadId(scopeProjectRef(computer, project), draft, {
        threadId: ThreadId.make(`thread-${draft}`),
        ...place,
      });
    }
    store.setPrompt(typedId, "finish what this branch started");
    useSavedEnvironmentRuntimeStore.getState().patch(desktop, {
      serverConfig: computerConfig(desktop, { defaultThreadEnvMode: "local" }),
    });

    moveEmptyDraftsOutOfWorktree(desktop, worktreePath);

    const session = (draft: DraftId) => useComposerDraftStore.getState().getDraftSession(draft);
    expect(session(draftId)).toMatchObject({ branch: null, worktreePath: null, envMode: "local" });
    expect(session(typedId)).toMatchObject(place);
    // The same path on another computer is another folder.
    expect(session(elsewhereId)).toMatchObject(place);
  });

  it("gives a moved draft the new computer's model and Start in, unless the user picked a model", async () => {
    const store = useComposerDraftStore.getState();
    useSavedEnvironmentRuntimeStore.getState().patch(desktop, {
      serverConfig: computerConfig(desktop),
    });
    useSavedEnvironmentRuntimeStore.getState().patch(studio, {
      serverConfig: computerConfig(studio, {
        newThreadModelSelection: opus,
        defaultThreadEnvMode: "worktree",
        newThreadRuntimeMode: "full-access",
        newThreadInteractionMode: "plan",
      }),
    });
    store.setStickyModelSelection(astra);
    store.setProjectDraftThreadId(scopeProjectRef(desktop, projectId), draftId, {
      threadId: ThreadId.make("thread-moved"),
    });
    // Last used on the desktop: the draft starts on Astra without the user picking it.
    await applyNewThreadDefaultsToDraft(draftId, desktop);
    const draft = () => useComposerDraftStore.getState().getComposerDraft(draftId);
    const session = () => useComposerDraftStore.getState().getDraftSession(draftId);
    expect(draft()?.activeProvider).toBe(CODEX);
    expect(session()?.runtimeMode).toBe("auto");
    expect(session()?.interactionMode).toBe("default");

    store.setDraftThreadContext(draftId, { projectRef: scopeProjectRef(studio, projectId) });
    await applyMovedDraftDefaults(draftId, studio);
    expect(draft()?.activeProvider).toBe(CLAUDE);
    // The studio's Start in, Access and Mode come with the move too.
    expect(session()?.envMode).toBe("worktree");
    expect(session()?.runtimeMode).toBe("full-access");
    expect(session()?.interactionMode).toBe("plan");

    store.setModelSelection(draftId, astra);
    store.setRuntimeMode(draftId, "approval-required");
    store.setDraftThreadContext(draftId, { runtimeMode: "approval-required" });
    store.setInteractionMode(draftId, "default");
    store.setDraftThreadContext(draftId, { interactionMode: "default" });
    store.setDraftThreadContext(draftId, { projectRef: scopeProjectRef(desktop, projectId) });
    store.setDraftThreadContext(draftId, { projectRef: scopeProjectRef(studio, projectId) });
    await applyMovedDraftDefaults(draftId, studio);
    expect(draft()?.activeProvider).toBe(CODEX);
    expect(session()?.runtimeMode).toBe("approval-required");
    expect(session()?.interactionMode).toBe("default");
  });
  it("keeps a moved general chat local, whatever the new computer's Start in says", async () => {
    const store = useComposerDraftStore.getState();
    useSavedEnvironmentRuntimeStore.getState().patch(studio, {
      serverConfig: computerConfig(studio, { defaultThreadEnvMode: "worktree" }),
    });
    store.setProjectDraftThreadId(scopeProjectRef(desktop, projectId), draftId, {
      threadId: ThreadId.make("thread-moved-chat"),
      envMode: "local",
    });
    store.setDraftThreadContext(draftId, { projectRef: scopeProjectRef(studio, projectId) });
    await applyMovedDraftDefaults(draftId, studio, { generalChat: true });
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
      branch: null,
      worktreePath: null,
      envMode: "local",
    });
  });

  it("keeps the last used model for a draft written in before the computer's settings came", async () => {
    const store = useComposerDraftStore.getState();
    store.setStickyModelSelection(opus);
    store.setProjectDraftThreadId(scopeProjectRef(desktop, projectId), draftId, {
      threadId: ThreadId.make("thread-early"),
    });
    const request = applyNewThreadDefaultsToDraft(draftId, desktop);
    store.setPrompt(draftId, "fix the flaky test");

    useSavedEnvironmentRuntimeStore.getState().patch(desktop, {
      serverConfig: computerConfig(desktop, { newThreadModelSelection: astra }),
    });
    await request;

    const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
    expect(draft?.activeProvider).toBe(CLAUDE);
    expect(draft?.modelSelectionByProvider[CLAUDE]).toEqual(opus);
  });

  it("drops un-picked Full access when moving to a connecting computer and applies late defaults even after typing", async () => {
    const store = useComposerDraftStore.getState();
    useSavedEnvironmentRuntimeStore.getState().patch(desktop, {
      serverConfig: computerConfig(desktop, {
        newThreadRuntimeMode: "full-access",
        newThreadInteractionMode: "plan",
      }),
    });
    store.setProjectDraftThreadId(scopeProjectRef(desktop, projectId), draftId, {
      threadId: ThreadId.make("thread-connecting"),
    });
    await applyNewThreadDefaultsToDraft(draftId, desktop);
    const session = () => useComposerDraftStore.getState().getDraftSession(draftId);
    expect(session()).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });

    // Move to studio before studio's config arrives: Full access must not carry over.
    store.setDraftThreadContext(draftId, { projectRef: scopeProjectRef(studio, projectId) });
    const moveRequest = applyMovedDraftDefaults(draftId, studio);
    expect(session()).toMatchObject({ runtimeMode: "auto", interactionMode: "default" });

    // Typing before studio's config lands must not block studio's Access/Mode defaults.
    store.setPrompt(draftId, "check tests");
    useSavedEnvironmentRuntimeStore.getState().patch(studio, {
      serverConfig: computerConfig(studio, {
        newThreadRuntimeMode: "approval-required",
        newThreadInteractionMode: "plan",
      }),
    });
    await moveRequest;
    expect(session()).toMatchObject({
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  });
});
