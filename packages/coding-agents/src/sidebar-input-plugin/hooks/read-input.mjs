import { readFileSync } from "node:fs";

async function readInput() {
  const url = process.env.CLERO_SIDEBAR_INPUT_URL;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]{36}$/.test(url)) return {};
  const event = JSON.parse(readFileSync(0, "utf8"));
  const conversation = event.conversationId || event.conversation_id;
  if (!conversation || event.parent_tool_use_id || event.subagent_id) return {};
  const response = await fetch(url, {
    headers: { "x-clero-conversation": conversation },
    redirect: "error",
    signal: AbortSignal.timeout(1500)
  });
  if (!response.ok) return {};
  const messages = await response.json();
  if (!Array.isArray(messages) || !messages.length) return {};
  if (event.hookEventName === "PreInvocation") {
    return { injectSteps: messages.map(userMessage => ({ userMessage })) };
  }
  return { additional_context: "Messages from the user in the Clero sidebar:\n" + messages.join("\n\n") };
}

process.stdout.write(JSON.stringify(await readInput().catch(() => ({}))));
