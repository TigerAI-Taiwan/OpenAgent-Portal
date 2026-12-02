// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import { NextResponse } from "next/server";
import type { Message } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { createAgentSessionFromServices, createAgentSessionServices, getAgentDir, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { AgentSessionWrapper } from "../../lib/rpc-manager";
import { CHAT_ONLY_RESOURCE_LOADER_OPTIONS } from "../../lib/chat-only";
import { getDb, inTransaction } from "../db/store";
import { personalExtensionsFor } from "../provider/personal-runtime";
import { registerOwner } from "../rooms/ownership";
import { mask } from "../knowledge/extract/mask";
import { safeBrainAssistant } from "./reply";
import { brainAuthorizationGeneration, brainLoginCurrent } from "./authorization";
import { reserveModelSlot } from "./model";
import { createBrainExtension } from "./extension";
import { BRAIN_TOOL, GENIE_ROLE_ID } from "./genie-role";
import { getBrainRpcSession, registerBrainRpcSession } from "./rpc-registry";
import { BRAIN_SESSION_KIND, brainTurnActive, brainTurnOwner, canReadBrainSession, forgetBrainEvidence, markLiveBrainSession, newBrainSessionId, revokeLiveBrainSession, runAsBrainSpeaker, trackBrainTurn } from "./session";

const headers = { "Cache-Control": "no-store" };
const missing = () => NextResponse.json({ error: "Not found" }, { status: 404, headers });
const commands = new Set(["abort", "get_state", "get_tools", "get_commands", "get_session_stats", "set_session_name"]);

function isPrompt(command?: Record<string, unknown>): boolean {
  return command?.type === "prompt" && typeof command.message === "string" &&
    !/^[!/]/.test(command.message.trimStart()) && command.streamingBehavior === undefined && command.images === undefined;
}

function maskModelMessage(message: Message): Message {
  const text = <T extends { type: string }>(block: T): T =>
    block.type === "text" && "text" in block && typeof block.text === "string" ? { ...block, text: mask(block.text) } : block;
  switch (message.role) {
    case "system":
      return {
        ...message,
        content: typeof message.content === "string" ? mask(message.content) : message.content.map(text),
        sections: message.sections && Object.fromEntries(Object.entries(message.sections).map(([name, value]) =>
          [name, value === null ? null : mask(value)])),
      };
    case "user":
      return { ...message, content: typeof message.content === "string" ? mask(message.content) : message.content.map(text) };
    case "toolResult":
      // query_brain serializes excerpts that were masked before truncation.
      return message;
    case "assistant":
      return { ...message, content: message.content.map((block) => {
        if (block.type === "thinking") return { ...block, thinking: mask(block.thinking) };
        if (block.type === "toolCall") {
          const question: unknown = block.arguments.question;
          return { ...block, arguments: { question: typeof question === "string" ? mask(question) : "" } };
        }
        return text(block);
      }) };
  }
}

async function sendPrompt(wrapper: AgentSessionWrapper, owner: string, command: Record<string, unknown>, tokenVersion: number, expiresAt: number) {
  const id = wrapper.sessionId;
  const untrack = trackBrainTurn(id, expiresAt);
  if (!untrack) throw new Error("Conversation unavailable");
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    untrack();
    clearInterval(watch);
    clearTimeout(expiry);
    unsubscribe();
  };
  const check = () => {
    if (brainLoginCurrent(owner, tokenVersion, expiresAt) && canReadBrainSession(id, owner)) return;
    revokeLiveBrainSession(id);
    finish();
    void wrapper.send({ type: "abort" }).catch(() => {});
  };
  const watch = setInterval(check, 250);
  watch.unref();
  const expiry = setTimeout(check, Math.min(2 ** 31 - 1, Math.max(0, expiresAt - Date.now())));
  expiry.unref();
  let unsubscribe = () => {};
  unsubscribe = wrapper.onEvent(({ type }) => {
    if (type === "prompt_done" || type === "session_shutdown" || type === "session_ended") finish();
  });
  if (finished) {
    unsubscribe();
    throw new Error("Conversation unavailable");
  }
  try {
    return await runAsBrainSpeaker(id, owner, () => wrapper.send(command), tokenVersion, expiresAt);
  } catch (error) {
    finish();
    throw error;
  }
}

export async function sendBrainCommand(id: string, owner: string, command: Record<string, unknown>, tokenVersion: number, expiresAt: number): Promise<Response> {
  const wrapper = getBrainRpcSession(id);
  const authorized = () => brainLoginCurrent(owner, tokenVersion, expiresAt) && canReadBrainSession(id, owner);
  if (!wrapper || !authorized()) return missing();
  const prompt = isPrompt(command);
  if (!prompt && !commands.has(String(command.type))) return missing();
  if (prompt && brainTurnActive(id)) return NextResponse.json({ error: "Conversation already running" }, { status: 409, headers });
  const data = await (prompt ? sendPrompt(wrapper, owner, command, tokenVersion, expiresAt) : wrapper.send(command));
  return authorized() ? NextResponse.json({ success: true, data }, { headers }) : missing();
}

type StartOptions = {
  owner: string;
  tokenVersion: number;
  expiresAt: number;
  cwd: string;
  command?: Record<string, unknown>;
  tempKey: string;
  rolePrompt: string;
  model?: { provider: string; modelId: string };
  thinkingLevel?: ThinkingLevel;
};

export async function startBrainConversation(options: StartOptions): Promise<Response> {
  const { owner, tokenVersion, expiresAt, cwd, tempKey, rolePrompt, command, model, thinkingLevel } = options;
  if (!brainLoginCurrent(owner, tokenVersion, expiresAt)) return missing();
  if (!command || (command.type !== "ensure_session" && !isPrompt(command))) return missing();
  const generation = brainAuthorizationGeneration();
  const extension = createBrainExtension({ owner, cwd }, rolePrompt);
  if (!extension) return missing();

  const agentDir = getAgentDir();
  const globalSettings = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getGlobalSettings();
  const settingsManager = SettingsManager.inMemory({
    ...globalSettings,
    cacheWarming: "off",
    compaction: { ...globalSettings.compaction, enabled: false },
  }, { projectTrusted: false });
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      ...CHAT_ONLY_RESOURCE_LOADER_OPTIONS,
      noContextFiles: true,
      extensionFactories: [...personalExtensionsFor(tempKey, cwd), extension],
    },
  });
  const initial = model && services.modelRuntime.getModel(model.provider, model.modelId);
  const id = newBrainSessionId();
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(cwd, { id }),
    tools: [BRAIN_TOOL],
    model: initial,
    thinkingLevel,
  });
  const wrapper = new AgentSessionWrapper(session, { suppressCompletionNotifications: true });
  let started = false;
  try {
    inTransaction(() => {
      registerOwner(id, owner, cwd, BRAIN_SESSION_KIND);
      getDb().prepare("INSERT INTO session_roles (session_id,agent_id,user_id,created_at) VALUES (?,?,?,?)")
        .run(id, GENIE_ROLE_ID, owner, Date.now());
    });
    markLiveBrainSession(id, tokenVersion, generation);
    if (!brainLoginCurrent(owner, tokenVersion, expiresAt) || !canReadBrainSession(id, owner)) return missing();

    wrapper.start();
    wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();
    if (model && !initial) {
      const deferred = session.modelRuntime.getModel(model.provider, model.modelId);
      if (!deferred) throw new Error("The selected model is unavailable");
      await session.setModel(deferred);
      if (thinkingLevel) await wrapper.send({ type: "set_thinking_level", level: thinkingLevel });
    }
    const streamModel = session.agent.streamFunction;
    session.agent.streamFunction = async (model, context, options) => {
      const controller = new AbortController();
      const authorize = () => {
        if (brainTurnOwner(id, owner)) return;
        revokeLiveBrainSession(id);
        controller.abort();
        throw new Error("Conversation unavailable");
      };
      authorize();
      const release = reserveModelSlot(owner);
      if (!release) throw new Error("Brain model busy");
      const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      const watch = setInterval(() => {
        if (!brainTurnOwner(id, owner)) controller.abort();
      }, 250);
      watch.unref();
      const finish = () => { clearInterval(watch); release(); };
      try {
        const modelContext = { ...context, messages: context.messages.map(maskModelMessage) };
        const source = await streamModel(model, modelContext, {
          ...options, signal, maxRetries: 0,
          onPayload: async (...args) => {
            const payload = await options?.onPayload?.(...args);
            authorize();
            signal.throwIfAborted();
            return payload;
          },
        });
        void source.result().then(finish, finish);
        return new Proxy(source, {
          get(target, property) {
            if (property === Symbol.asyncIterator) return async function* () {
              for await (const event of target) {
                authorize();
                // Hold text and reasoning until the complete Markdown can be published safely.
                if (event.type.startsWith("text_") || event.type.startsWith("thinking_")) continue;
                yield "partial" in event ? { ...event, partial: safeBrainAssistant(event.partial, true) } : event;
              }
              authorize();
            };
            if (property === "result") return async () => {
              const result = await target.result();
              authorize();
              return safeBrainAssistant(result);
            };
            return Reflect.get(target, property, target);
          },
        });
      } catch (error) {
        finish();
        throw error;
      }
    };
    registerBrainRpcSession(owner, wrapper);

    const data = command.type === "ensure_session" ? null : await sendPrompt(wrapper, owner, command, tokenVersion, expiresAt);
    if (!brainLoginCurrent(owner, tokenVersion, expiresAt) || !canReadBrainSession(id, owner)) return missing();
    started = true;
    return NextResponse.json({
      success: true,
      sessionId: id,
      data,
      model: session.model ? { provider: session.model.provider, modelId: session.model.id } : null,
      thinkingLevel: session.thinkingLevel,
    }, { headers });
  } finally {
    if (!started) {
      forgetBrainEvidence(id);
      await wrapper.shutdown();
    }
  }
}
