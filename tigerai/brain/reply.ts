// SPDX-License-Identifier: LicenseRef-TigerAI-SUL-Draft
import type { AssistantMessage } from "@earendil-works/pi-ai";

/** Disable Markdown images (including reference images) and raw HTML at the syntax level. */
export function safeBrainReply(text: string): string {
  return text
    .replace(/!\[/g, "&#33;[")
    .replace(/</g, "&lt;")
    .replace(/(`{3,}|~{3,})([ \t]*)([^\s`~]+)/g, (fence, marker: string, space: string, language: string) =>
      /^(?:mermaid|svg)$/i.test(language) || /[&\\]/.test(language) ? marker + space + "text" : fence);
}

export function safeBrainAssistant(message: AssistantMessage, partial = false): AssistantMessage {
  return {
    ...message,
    content: message.content.map((block) => {
      if (block.type === "text") return { type: "text", text: partial ? "" : safeBrainReply(block.text) };
      if (block.type === "thinking") return { ...block, thinking: partial ? "" : safeBrainReply(block.thinking) };
      return block;
    }),
  };
}
